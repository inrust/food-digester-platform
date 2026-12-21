-- CP-08. No automatic conversion or password copying for devices in the field.
ALTER TABLE devices ADD COLUMN device_user_state TEXT NOT NULL DEFAULT 'LEGACY'
  CHECK (device_user_state IN ('LEGACY', 'NOT_READY', 'READY', 'REVOKED'));
ALTER TABLE device_users
  ALTER COLUMN customer_id DROP NOT NULL,
  ADD COLUMN fixed_device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT,
  ADD COLUMN binding_version INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT device_users_fixed_identity CHECK (
    (fixed_device_id IS NULL AND customer_id IS NOT NULL)
    OR (fixed_device_id IS NOT NULL AND username IN ('admin', 'operator')
        AND (customer_id IS NOT NULL OR password_hash IS NULL))
  );
CREATE UNIQUE INDEX device_users_legacy_username ON device_users(customer_id, username)
  WHERE fixed_device_id IS NULL;
DROP INDEX device_users_customer_id_username_key;
CREATE UNIQUE INDEX device_users_fixed_device_id_username_key ON device_users(fixed_device_id, username);

-- The heartbeat, assignment, transfer, migration and retirement paths all lock/update
-- the device. Bind here so that a partial operation cannot commit in another writer.
CREATE FUNCTION fdp_mark_device_user_revocation() RETURNS trigger AS $$
BEGIN
  IF OLD.device_user_state <> 'LEGACY' THEN
    IF NEW.device_user_state = 'LEGACY' THEN
      RAISE EXCEPTION 'fixed device cannot revert to legacy' USING ERRCODE = '23514';
    END IF;
    IF NEW.lifecycle_status = 'Retired' OR
       (OLD.customer_id IS NOT NULL AND OLD.customer_id IS DISTINCT FROM NEW.customer_id) THEN
      NEW.device_user_state := 'REVOKED';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER device_user_revocation BEFORE UPDATE OF device_user_state, customer_id, lifecycle_status
  ON devices FOR EACH ROW EXECUTE FUNCTION fdp_mark_device_user_revocation();

-- Bind AFTER changing the owner so the device/customer consistency trigger sees the new customer.
CREATE FUNCTION fdp_bind_device_users() RETURNS trigger AS $$
DECLARE
  activating BOOLEAN := OLD.device_user_state = 'LEGACY' AND NEW.device_user_state = 'NOT_READY';
  retiring BOOLEAN := NEW.lifecycle_status = 'Retired';
BEGIN
  IF NEW.device_user_state = 'LEGACY' THEN
    -- End only this device's old grants. A shared legacy account may still serve another device.
    IF retiring OR (OLD.customer_id IS NOT NULL AND OLD.customer_id IS DISTINCT FROM NEW.customer_id) THEN
      UPDATE device_user_assignments SET status = 'REVOKED', revoked_at = CURRENT_TIMESTAMP
        WHERE device_id = NEW.id AND status = 'ACTIVE';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT activating AND OLD.customer_id IS NOT DISTINCT FROM NEW.customer_id
     AND NOT (retiring AND OLD.lifecycle_status <> 'Retired') THEN RETURN NEW; END IF;

  UPDATE device_user_assignments SET status = 'REVOKED', revoked_at = CURRENT_TIMESTAMP
    WHERE device_id = NEW.id AND status = 'ACTIVE';
  IF activating THEN
    IF retiring THEN RAISE EXCEPTION 'retired device' USING ERRCODE = '23514'; END IF;
    INSERT INTO device_users (id, fixed_device_id, username, customer_id, updated_at)
      SELECT gen_random_uuid()::text, NEW.id, role_name, NEW.customer_id, CURRENT_TIMESTAMP
      FROM (VALUES ('admin'), ('operator')) AS roles(role_name);
  ELSIF retiring OR OLD.customer_id IS NOT NULL THEN
    -- Retain identity and history, never retain secrets or delivery evidence across owners.
    UPDATE device_users SET customer_id = NEW.customer_id, password_hash = NULL,
      status = CASE WHEN retiring THEN 'DISABLED' ELSE 'ACTIVE' END,
      binding_version = version + 1, version = version + 1, updated_at = CURRENT_TIMESTAMP
      WHERE fixed_device_id = NEW.id;
  ELSE
    UPDATE device_users SET customer_id = NEW.customer_id, updated_at = CURRENT_TIMESTAMP
      WHERE fixed_device_id = NEW.id;
  END IF;
  IF NOT retiring AND NEW.customer_id IS NOT NULL THEN
    INSERT INTO device_user_assignments (id, device_id, device_user_id, customer_id, status)
      SELECT gen_random_uuid()::text, NEW.id, id, NEW.customer_id, 'ACTIVE'
      FROM device_users WHERE fixed_device_id = NEW.id;
    IF NOT FOUND OR (SELECT count(*) FROM device_users WHERE fixed_device_id = NEW.id) <> 2 THEN
      RAISE EXCEPTION 'incomplete fixed account pair' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER device_user_binding AFTER UPDATE OF device_user_state, customer_id, lifecycle_status
  ON devices FOR EACH ROW EXECUTE FUNCTION fdp_bind_device_users();

CREATE FUNCTION fdp_check_fixed_user_assignment() RETURNS trigger AS $$
DECLARE
  bound_device TEXT;
BEGIN
  IF NEW.status = 'ACTIVE' THEN
    SELECT fixed_device_id INTO bound_device FROM device_users WHERE id = NEW.device_user_id;
    IF (bound_device IS NOT NULL AND bound_device <> NEW.device_id)
       OR (bound_device IS NULL AND EXISTS (
         SELECT 1 FROM devices WHERE id = NEW.device_id AND device_user_state <> 'LEGACY'
       )) THEN
      RAISE EXCEPTION 'invalid device user binding' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER device_user_fixed_assignment BEFORE INSERT OR UPDATE ON device_user_assignments
  FOR EACH ROW EXECUTE FUNCTION fdp_check_fixed_user_assignment();

-- An identity cannot be renamed, reassigned or deleted independently of the device.
-- The deferred check also permits atomic teardown of a whole isolated test fixture.
CREATE FUNCTION fdp_keep_fixed_identity() RETURNS trigger AS $$
BEGIN
  IF OLD.fixed_device_id IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM devices WHERE id = OLD.fixed_device_id) THEN
      RAISE EXCEPTION 'fixed device account cannot be deleted' USING ERRCODE = '23514';
    END IF;
  ELSIF OLD.fixed_device_id IS DISTINCT FROM NEW.fixed_device_id
        OR OLD.username IS DISTINCT FROM NEW.username OR OLD.id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'fixed device identity is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER device_user_fixed_identity AFTER UPDATE OF id, fixed_device_id, username
  ON device_users FOR EACH ROW EXECUTE FUNCTION fdp_keep_fixed_identity();
CREATE CONSTRAINT TRIGGER device_user_fixed_removal AFTER DELETE ON device_users
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fdp_keep_fixed_identity();
