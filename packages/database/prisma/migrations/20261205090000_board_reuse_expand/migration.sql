BEGIN;

ALTER TABLE devices ADD COLUMN board_released_at TIMESTAMPTZ;
ALTER TABLE devices ADD CONSTRAINT devices_board_release_retired_check
  CHECK (board_released_at IS NULL OR lifecycle_status = 'Retired');
CREATE INDEX devices_serial_number_idx ON devices (serial_number);
CREATE UNIQUE INDEX devices_current_board_key ON devices (serial_number) WHERE board_released_at IS NULL;

CREATE TABLE board_reuse_releases (
  source_device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  serial_number TEXT NOT NULL,
  production_record TEXT NOT NULL,
  public_key_fingerprint TEXT NOT NULL CHECK (public_key_fingerprint ~ '^[0-9a-f]{64}$'),
  reason TEXT NOT NULL,
  released_by TEXT NOT NULL,
  released_at TIMESTAMPTZ NOT NULL,
  claimed_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX board_reuse_releases_unclaimed_serial_key ON board_reuse_releases (serial_number)
  WHERE claimed_at IS NULL;

ALTER TABLE onboarding_requests
  ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN superseded_at TIMESTAMPTZ,
  ADD COLUMN board_reuse_release_id TEXT REFERENCES board_reuse_releases(source_device_id) ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX onboarding_requests_device_id_idx ON onboarding_requests (device_id);
CREATE INDEX onboarding_requests_board_reuse_release_id_idx ON onboarding_requests (board_reuse_release_id);
CREATE UNIQUE INDEX onboarding_requests_unsuperseded_serial_key ON onboarding_requests (serial_number)
  WHERE superseded_at IS NULL AND (status <> 'RESET' OR reset_public_key_fingerprint IS NOT NULL);
DROP INDEX onboarding_requests_current_serial_key;

ALTER TABLE device_certificates
  ADD COLUMN onboarding_request_id TEXT REFERENCES onboarding_requests(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX device_certificates_onboarding_request_id_idx ON device_certificates (onboarding_request_id);

-- At this stage the serial is still unique. Certificate evidence must agree with the ledger.
UPDATE onboarding_requests AS r SET device_id = d.id
FROM devices AS d
WHERE r.serial_number = d.serial_number AND r.status IN ('APPROVED', 'TIMED_OUT')
  AND NOT EXISTS (
    SELECT 1 FROM onboarding_provisioning_jobs AS j
    JOIN device_certificates AS c ON c.id = j.issued_certificate_id
    WHERE j.request_id = r.id AND c.device_id <> d.id
  );

UPDATE device_certificates AS c SET onboarding_request_id = r.id
FROM onboarding_requests AS r
WHERE c.device_id = r.device_id AND c.rotated_from_id IS NULL
  AND (
    c.public_key_fingerprint = r.public_key_fingerprint
    OR EXISTS (
      SELECT 1 FROM onboarding_provisioning_jobs AS j
      WHERE j.request_id = r.id AND j.issued_certificate_id = c.id
    )
  );

-- Legacy approval updates the request before inserting the ledger, inside the same transaction.
-- Keep the association populated during the rolling replacement of old writers.
CREATE FUNCTION board_reuse_bind_legacy_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE onboarding_requests r SET device_id = d.id
  FROM devices d WHERE r.id = NEW.id AND r.device_id IS NULL
    AND r.status IN ('APPROVED', 'TIMED_OUT') AND d.serial_number = r.serial_number;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER board_reuse_bind_legacy_request
AFTER INSERT OR UPDATE ON onboarding_requests DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.device_id IS NULL AND NEW.status IN ('APPROVED', 'TIMED_OUT'))
EXECUTE FUNCTION board_reuse_bind_legacy_request();

CREATE FUNCTION board_reuse_bind_legacy_certificate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT r.id INTO NEW.onboarding_request_id
  FROM onboarding_requests r JOIN devices d ON d.id = r.device_id
  WHERE r.device_id = NEW.device_id AND r.status = 'APPROVED' AND r.superseded_at IS NULL
    AND d.lifecycle_status = 'OnboardingApproved'
    AND r.public_key_fingerprint = NEW.public_key_fingerprint;
  RETURN NEW;
END $$;

CREATE TRIGGER board_reuse_bind_legacy_certificate
BEFORE INSERT ON device_certificates FOR EACH ROW
WHEN (NEW.onboarding_request_id IS NULL AND NEW.rotated_from_id IS NULL AND NEW.status = 'PENDING_CLAIM')
EXECUTE FUNCTION board_reuse_bind_legacy_certificate();

COMMIT;
