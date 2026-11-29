ALTER TABLE contracts ADD COLUMN site_scoped boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX contracts_id_customer_id_key ON contracts(id, customer_id);
CREATE UNIQUE INDEX contracts_one_scoped_master_per_customer ON contracts(customer_id) WHERE site_scoped;

ALTER TABLE sites ADD COLUMN contract_id text;
CREATE UNIQUE INDEX sites_id_contract_id_key ON sites(id, contract_id);
CREATE INDEX sites_contract_id_idx ON sites(contract_id);
ALTER TABLE sites ADD CONSTRAINT sites_contract_id_customer_id_fkey
  FOREIGN KEY (contract_id, customer_id) REFERENCES contracts(id, customer_id) ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE contract_terms (
  id text PRIMARY KEY,
  contract_id text NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT',
  customer_name text,
  contact text,
  sites_snapshot jsonb,
  terminated_at timestamptz,
  termination_reason text,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT contract_terms_valid_window CHECK (start_at < end_at),
  CONSTRAINT contract_terms_valid_status CHECK (
    (status IN ('DRAFT', 'SIGNED') AND terminated_at IS NULL AND termination_reason IS NULL)
    OR (status = 'TERMINATED' AND terminated_at IS NOT NULL AND termination_reason IS NOT NULL AND length(termination_reason) > 0)
  ),
  CONSTRAINT contract_terms_no_overlap EXCLUDE USING gist (
    contract_id WITH =,
    tstzrange(start_at, greatest(start_at, least(end_at, coalesce(terminated_at, end_at))), '[)') WITH &&
  )
);
CREATE UNIQUE INDEX contract_terms_id_contract_id_key ON contract_terms(id, contract_id);
CREATE INDEX contract_terms_contract_id_start_at_idx ON contract_terms(contract_id, start_at);

ALTER TABLE contract_devices ADD COLUMN site_id text, ADD COLUMN term_id text;
CREATE INDEX contract_devices_contract_id_term_id_idx ON contract_devices(contract_id, term_id);
ALTER TABLE contract_devices ADD CONSTRAINT contract_devices_scope_pair CHECK ((site_id IS NULL) = (term_id IS NULL));
ALTER TABLE contract_devices ADD CONSTRAINT contract_devices_site_id_contract_id_fkey
  FOREIGN KEY (site_id, contract_id) REFERENCES sites(id, contract_id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE contract_devices ADD CONSTRAINT contract_devices_term_id_contract_id_fkey
  FOREIGN KEY (term_id, contract_id) REFERENCES contract_terms(id, contract_id) ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE contract_scope_migrations (
  id text PRIMARY KEY,
  contract_id text NOT NULL,
  signature text NOT NULL,
  legacy_links jsonb,
  rolled_back_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Also serializes against legacy clients that do not take the application's customer lock.
CREATE FUNCTION guard_scoped_contract_customer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM customers WHERE id = NEW.customer_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM contracts c WHERE c.customer_id = NEW.customer_id AND c.id <> NEW.id
      AND (c.site_scoped OR NEW.site_scoped)
  ) THEN
    RAISE EXCEPTION 'Customer already has a contract master or requires legacy review' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contracts_scoped_customer BEFORE INSERT OR UPDATE OF customer_id, site_scoped ON contracts
  FOR EACH ROW EXECUTE FUNCTION guard_scoped_contract_customer();

-- Exact changes to affected rows (including new rows) invalidate automatic compensation.
CREATE FUNCTION contract_scope_signature(master_id text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(jsonb_build_array(
    (SELECT to_jsonb(c) FROM contracts c WHERE c.id = master_id),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM contract_terms t WHERE t.contract_id = master_id),
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM sites s WHERE s.contract_id = master_id),
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM contract_devices d WHERE d.contract_id = master_id),
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM devices d
      WHERE d.site_id IN (SELECT id FROM sites WHERE contract_id = master_id))
  )::text);
$$;

-- Run for an explicitly reviewed cohort. Any error rolls back the entire selected master.
CREATE FUNCTION migrate_contract_site_scope(master_id text, batch_id text, reviewed_site_ids text[] DEFAULT '{}') RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  master contracts%ROWTYPE;
  link contract_devices%ROWTYPE;
  resolved_site text;
  matching_sites bigint;
  migrated_term text := gen_random_uuid()::text;
  termination_time timestamptz;
  termination_reason text;
  effective_end timestamptz;
  close_legacy_link boolean;
  legacy_links jsonb := '[]'::jsonb;
  migration_time timestamptz := transaction_timestamp();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('contract:site-scope:' || master_id, 0));
  PERFORM 1 FROM devices WHERE id IN (SELECT device_id FROM contract_devices WHERE contract_id = master_id)
    ORDER BY id FOR UPDATE;
  SELECT * INTO STRICT master FROM contracts WHERE id = master_id;
  PERFORM 1 FROM customers WHERE id = master.customer_id FOR UPDATE;
  SELECT * INTO STRICT master FROM contracts WHERE id = master_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM contract_scope_migrations WHERE id = batch_id AND contract_id = master_id AND rolled_back_at IS NULL) THEN
    RETURN;
  END IF;
  IF master.site_scoped
     OR EXISTS (SELECT 1 FROM contracts WHERE customer_id = master.customer_id AND id <> master_id) THEN
    RAISE EXCEPTION 'Contract requires manual review';
  END IF;
  PERFORM 1 FROM sites WHERE customer_id = master.customer_id ORDER BY id FOR UPDATE;
  UPDATE contracts SET site_scoped = true, version = version + 1 WHERE id = master_id;
  IF master.status = 'TERMINATED' THEN
    SELECT created_at, reason INTO STRICT termination_time, termination_reason FROM audit_logs
      WHERE object_type = 'contract' AND object_id = master_id AND action = 'contract.terminate'
        AND result = 'SUCCESS' AND length(trim(reason)) > 0;
  END IF;
  INSERT INTO contract_terms(id, contract_id, start_at, end_at, status, terminated_at, termination_reason)
    VALUES(migrated_term, master_id, master.start_at, master.end_at,
           CASE master.status WHEN 'DRAFT' THEN 'DRAFT' WHEN 'TERMINATED' THEN 'TERMINATED' ELSE 'SIGNED' END,
           termination_time, termination_reason);
  IF EXISTS (
    SELECT 1 FROM unnest(reviewed_site_ids) AS reviewed(id)
    WHERE NOT EXISTS (SELECT 1 FROM sites s WHERE s.id = reviewed.id AND s.customer_id = master.customer_id
      AND s.deleted_at IS NULL AND s.contract_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'A reviewed site does not belong to the customer or is already claimed';
  END IF;
  UPDATE sites SET contract_id = master_id WHERE id = ANY(reviewed_site_ids);
  FOR link IN SELECT * FROM contract_devices WHERE contract_id = master_id ORDER BY id FOR UPDATE LOOP
    -- One assignment must cover the entire elapsed portion. Legacy intervals outside the
    -- known commercial window and planned transfers require explicit review.
    IF link.valid_to IS NULL OR link.valid_from < master.start_at OR link.valid_to > master.end_at THEN
      RAISE EXCEPTION 'Association % requires manual window review', link.id;
    END IF;
    close_legacy_link := termination_time IS NOT NULL AND link.status = 'ACTIVE' AND link.valid_to > termination_time;
    effective_end := CASE WHEN close_legacy_link THEN greatest(link.valid_from, termination_time) ELSE link.valid_to END;
    SELECT min(a.site_id), count(*) INTO resolved_site, matching_sites
      FROM device_assignments a JOIN sites s ON s.id = a.site_id AND s.customer_id = master.customer_id
      WHERE a.device_id = link.device_id AND a.customer_id = master.customer_id
        AND a.assigned_at <= least(link.valid_from, termination_time, migration_time)
        AND (a.ended_at IS NULL OR a.ended_at >= least(effective_end, termination_time, migration_time))
        AND (s.contract_id IS NULL OR s.contract_id = master_id);
    IF matching_sites <> 1 OR NOT EXISTS (
      SELECT 1 FROM devices d
      WHERE d.id = link.device_id AND (
        link.status = 'ENDED' OR close_legacy_link OR link.valid_to <= migration_time
        OR (d.site_id = resolved_site AND d.customer_id = master.customer_id)
      )
    ) THEN
      RAISE EXCEPTION 'Association % requires manual site review', link.id;
    END IF;
    UPDATE sites SET contract_id = master_id WHERE id = resolved_site;
    IF close_legacy_link THEN
      legacy_links := legacy_links || jsonb_build_array(jsonb_build_object(
        'id', link.id, 'valid_to', link.valid_to, 'ended_at', link.ended_at, 'status', link.status
      ));
      UPDATE contract_devices SET term_id = migrated_term, site_id = resolved_site, status = 'ENDED',
        valid_to = effective_end, ended_at = termination_time WHERE id = link.id;
    ELSE
      UPDATE contract_devices SET term_id = migrated_term, site_id = resolved_site WHERE id = link.id;
    END IF;
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM sites WHERE customer_id = master.customer_id AND contract_id IS NULL AND deleted_at IS NULL
  ) OR NOT EXISTS (SELECT 1 FROM sites WHERE contract_id = master_id) THEN
    RAISE EXCEPTION 'Customer has sites that require manual ownership review or lacks site evidence';
  END IF;
  INSERT INTO contract_scope_migrations(id, contract_id, signature, legacy_links)
    VALUES(batch_id, master_id, contract_scope_signature(master_id), legacy_links);
END;
$$;

CREATE FUNCTION rollback_contract_site_scope(master_id text, batch_id text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  batch contract_scope_migrations%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('contract:site-scope:' || master_id, 0));
  PERFORM 1 FROM devices WHERE site_id IN (SELECT id FROM sites WHERE contract_id = master_id)
    ORDER BY id FOR UPDATE;
  SELECT * INTO STRICT batch FROM contract_scope_migrations
    WHERE id = batch_id AND contract_id = master_id FOR UPDATE;
  IF batch.rolled_back_at IS NOT NULL THEN RETURN; END IF;
  PERFORM 1 FROM customers WHERE id = (SELECT customer_id FROM contracts WHERE id = master_id) FOR UPDATE;
  PERFORM 1 FROM contracts WHERE id = master_id FOR UPDATE;
  PERFORM 1 FROM sites WHERE contract_id = master_id ORDER BY id FOR UPDATE;
  IF batch.signature IS DISTINCT FROM contract_scope_signature(master_id) THEN
    RAISE EXCEPTION 'Contract changed after migration; preserve customer writes and review manually';
  END IF;
  UPDATE contracts SET site_scoped = false, version = version + 1 WHERE id = master_id;
  UPDATE contract_devices SET site_id = NULL, term_id = NULL WHERE contract_id = master_id;
  UPDATE contract_devices AS cd SET valid_to = saved.valid_to, ended_at = saved.ended_at, status = saved.status
    FROM jsonb_to_recordset(coalesce(batch.legacy_links, '[]'::jsonb))
      AS saved(id text, valid_to timestamptz, ended_at timestamptz, status text)
    WHERE cd.id = saved.id AND cd.contract_id = master_id;
  DELETE FROM contract_terms WHERE contract_id = master_id;
  UPDATE sites SET contract_id = NULL WHERE contract_id = master_id;
  UPDATE contract_scope_migrations SET rolled_back_at = transaction_timestamp() WHERE id = batch_id;
END;
$$;


CREATE FUNCTION guard_contract_device_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  scoped boolean;
  period contract_terms%ROWTYPE;
BEGIN
  SELECT site_scoped INTO scoped FROM contracts WHERE id = NEW.contract_id;
  IF scoped IS DISTINCT FROM (NEW.term_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Contract association scope does not match its master' USING ERRCODE = '23514';
  END IF;
  IF scoped THEN
    SELECT * INTO STRICT period FROM contract_terms WHERE id = NEW.term_id AND contract_id = NEW.contract_id;
    IF NEW.valid_to IS NULL OR NEW.valid_from < period.start_at OR NEW.valid_to > period.end_at THEN
      RAISE EXCEPTION 'Association is outside its contract term' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER contract_devices_scoped_term BEFORE INSERT
  OR UPDATE OF contract_id, term_id, site_id, valid_from, valid_to ON contract_devices
  FOR EACH ROW EXECUTE FUNCTION guard_contract_device_scope();
