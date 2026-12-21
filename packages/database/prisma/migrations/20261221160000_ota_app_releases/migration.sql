BEGIN;
ALTER TABLE firmware_packages
  ADD COLUMN application_id TEXT,
  ADD COLUMN version_code INTEGER,
  ADD COLUMN release_id TEXT,
  ADD COLUMN signing_key_id TEXT,
  ADD COLUMN policy_version TEXT,
  ADD COLUMN object_version TEXT;

CREATE TABLE ota_app_releases (
  id TEXT PRIMARY KEY, environment TEXT NOT NULL, model TEXT NOT NULL, version TEXT NOT NULL,
  version_code INTEGER NOT NULL, application_id TEXT NOT NULL, certificate_sha256 TEXT NOT NULL,
  sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL, key_id TEXT NOT NULL, signature TEXT NOT NULL,
  revoked_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ota_app_releases_environment_sha256_key ON ota_app_releases(environment, sha256);

-- Default runtime and migration identity must not register releases.
-- A separately provisioned fdp_ota_registrar login receives column grants outside migrations.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ota_app_releases FROM PUBLIC, CURRENT_USER;
ALTER TABLE ota_app_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE ota_app_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY ota_release_read ON ota_app_releases FOR SELECT USING (true);
CREATE POLICY ota_release_register ON ota_app_releases FOR INSERT
  WITH CHECK (current_user = 'fdp_ota_registrar' AND revoked_at IS NULL);
CREATE POLICY ota_release_revoke ON ota_app_releases FOR UPDATE
  USING (current_user = 'fdp_ota_registrar' AND revoked_at IS NULL)
  WITH CHECK (current_user = 'fdp_ota_registrar' AND revoked_at IS NOT NULL);

-- Audit registry changes atomically without granting the registrar writes to other tables.
CREATE FUNCTION audit_ota_app_release() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.audit_logs(id, actor_id, actor_role, object_type, object_id, action, result, after_value)
  VALUES (gen_random_uuid()::text, session_user, 'ota_registrar', 'ota_app_release', NEW.id,
          CASE WHEN TG_OP = 'INSERT' THEN 'ota.release.register' ELSE 'ota.release.revoke' END,
          'SUCCESS', jsonb_build_object('environment', NEW.environment, 'model', NEW.model, 'version', NEW.version,
                                      'sha256', NEW.sha256, 'keyId', NEW.key_id));
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION audit_ota_app_release() FROM PUBLIC;
CREATE TRIGGER ota_app_release_audit AFTER INSERT OR UPDATE OF revoked_at ON ota_app_releases
  FOR EACH ROW EXECUTE FUNCTION audit_ota_app_release();

CREATE TABLE ota_app_uploads (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, actor_id TEXT NOT NULL, actor_role TEXT NOT NULL,
  release_id TEXT NOT NULL, model TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  s3_key TEXT NOT NULL, object_version TEXT, status TEXT NOT NULL, failure TEXT,
  lease_token TEXT, lease_until TIMESTAMPTZ, package_id TEXT, expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ota_app_uploads_s3_key_key ON ota_app_uploads(s3_key);
CREATE UNIQUE INDEX ota_app_uploads_actor_id_request_id_key ON ota_app_uploads(actor_id, request_id);
CREATE INDEX ota_app_uploads_status_lease_until_created_at_idx ON ota_app_uploads(status, lease_until, created_at);
COMMIT;
