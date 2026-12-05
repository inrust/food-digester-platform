BEGIN;

-- Run only after the new API and workers are live and previous writers have drained.
-- Reconcile records written between the expand migration and service replacement.
UPDATE onboarding_requests AS r SET device_id = d.id
FROM devices AS d
WHERE r.device_id IS NULL AND r.superseded_at IS NULL
  AND r.status IN ('APPROVED', 'TIMED_OUT') AND r.serial_number = d.serial_number
  AND NOT EXISTS (
    SELECT 1 FROM onboarding_provisioning_jobs AS j
    JOIN device_certificates AS c ON c.id = j.issued_certificate_id
    WHERE j.request_id = r.id AND c.device_id <> d.id
  );

UPDATE device_certificates AS c SET onboarding_request_id = r.id
FROM onboarding_requests AS r
WHERE c.onboarding_request_id IS NULL AND c.device_id = r.device_id AND c.rotated_from_id IS NULL
  AND r.superseded_at IS NULL
  AND (
    c.public_key_fingerprint = r.public_key_fingerprint
    OR EXISTS (
      SELECT 1 FROM onboarding_provisioning_jobs AS j
      WHERE j.request_id = r.id AND j.issued_certificate_id = c.id
    )
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM onboarding_requests
    WHERE status IN ('APPROVED', 'TIMED_OUT') AND superseded_at IS NULL AND device_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Resolve unbound approved/timed-out onboarding requests before enabling board reuse';
  END IF;
  IF EXISTS (
    SELECT 1 FROM device_certificates c JOIN devices d ON d.id = c.device_id
    WHERE c.status = 'PENDING_CLAIM' AND d.lifecycle_status = 'OnboardingApproved'
      AND c.onboarding_request_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Resolve unbound pending onboarding certificates before enabling board reuse';
  END IF;
END $$;

DROP TRIGGER board_reuse_bind_legacy_certificate ON device_certificates;
DROP FUNCTION board_reuse_bind_legacy_certificate();
DROP TRIGGER board_reuse_bind_legacy_request ON onboarding_requests;
DROP FUNCTION board_reuse_bind_legacy_request();
DROP INDEX devices_serial_number_key;

COMMIT;
