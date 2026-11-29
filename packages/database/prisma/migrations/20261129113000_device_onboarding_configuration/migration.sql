-- Existing devices may lack an onboarding snapshot. The editor labels the frozen V1 fallback separately.
ALTER TABLE devices ADD COLUMN onboarding_configuration jsonb;
