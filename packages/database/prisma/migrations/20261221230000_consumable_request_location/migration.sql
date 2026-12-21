-- Existing requests may predate a site change or reassignment. Leave their location unknown.
ALTER TABLE "consumable_requests"
    ADD COLUMN "site_id" TEXT,
    ADD COLUMN "site_name" TEXT,
    ADD COLUMN "region" TEXT,
    ADD COLUMN "subregion" TEXT;
