-- CP-03: page by immutable request time and ID, with or without a tenant filter.
CREATE INDEX "consumable_requests_customer_id_requested_at_id_idx"
    ON "consumable_requests" ("customer_id", "requested_at", "id");
CREATE INDEX "consumable_requests_requested_at_id_idx"
    ON "consumable_requests" ("requested_at", "id");
