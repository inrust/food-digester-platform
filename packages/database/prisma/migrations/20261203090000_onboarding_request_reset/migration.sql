BEGIN;

ALTER TABLE "onboarding_requests" ADD COLUMN "reset_public_key_fingerprint" TEXT;
ALTER TABLE "onboarding_requests"
  ADD CONSTRAINT "onboarding_requests_reset_key_check"
  CHECK ("reset_public_key_fingerprint" IS NULL OR (
    "status" = 'RESET'
    AND "reset_public_key_fingerprint" ~ '^[0-9a-f]{64}$'
    AND "reset_public_key_fingerprint" <> "public_key_fingerprint"
  ));

-- A RESET row still reserves the serial for its verified CSR until a reapplication consumes it.
CREATE UNIQUE INDEX "onboarding_requests_current_serial_key"
  ON "onboarding_requests" ("serial_number")
  WHERE "status" <> 'RESET' OR "reset_public_key_fingerprint" IS NOT NULL;

DROP INDEX "onboarding_requests_serial_number_key";

COMMIT;
