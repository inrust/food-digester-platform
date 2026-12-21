-- Keep existing release evidence and fingerprint restrictions. New releases
-- only authorize a serial number, with the CSR recorded on the application.
ALTER TABLE board_reuse_releases
  ALTER COLUMN production_record DROP NOT NULL,
  ALTER COLUMN public_key_fingerprint DROP NOT NULL,
  ALTER COLUMN reason DROP NOT NULL;
