-- CP-10. Keep empty overrides versioned after clear to reject stale edits.
CREATE TABLE "service_hotlines" (
    "scope" TEXT PRIMARY KEY,
    "customer_id" TEXT UNIQUE REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "phone" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0 CHECK ("version" >= 0),
    "updated_by" TEXT,
    "updated_at" TIMESTAMPTZ NOT NULL,
    CHECK (("customer_id" IS NULL AND "scope" = 'GLOBAL') OR
           ("customer_id" IS NOT NULL AND "scope" = 'CUSTOMER:' || "customer_id")),
    CHECK ("phone" IS NULL OR "phone" ~ '^[+][1-9][0-9]{1,14}$')
);

INSERT INTO "service_hotlines" ("scope", "updated_at") VALUES ('GLOBAL', CURRENT_TIMESTAMP);
