-- CP-11: existing and new assignment windows are unclassified unless explicitly set.
CREATE TYPE "CustomerType" AS ENUM ('Purchased', 'Leased');
ALTER TABLE "device_assignments" ADD COLUMN "customer_type" "CustomerType";
