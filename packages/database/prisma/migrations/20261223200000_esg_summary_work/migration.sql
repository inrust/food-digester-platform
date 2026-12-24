-- Only new reports enqueue. No backfill or changes to existing daily rows.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TABLE "esg_summary_work" (
    "report_id" TEXT NOT NULL,
    "queued_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "retry_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,
    "run_id" TEXT,
    "finished_at" TIMESTAMPTZ,
    "digest" TEXT,

    CONSTRAINT "esg_summary_work_pkey" PRIMARY KEY ("report_id")
);

CREATE TABLE "esg_summary_changes" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "customer_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "summary_date" DATE NOT NULL,
    "source_digest" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "esg_summary_changes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "esg_summary_work_status_retry_at_queued_at_report_id_idx" ON "esg_summary_work"("status", "retry_at", "queued_at", "report_id");

CREATE INDEX "esg_summary_changes_run_id_idx" ON "esg_summary_changes"("run_id");

ALTER TABLE "esg_summary_work" ADD CONSTRAINT "esg_summary_work_report_id_fkey" FOREIGN KEY ("report_id") REFERENCES "esg_reports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE esg_summary_work ADD CONSTRAINT esg_summary_work_state CHECK (
  status IN ('PENDING','RETRY','REVIEW','DONE') AND attempts >= 0
  AND (status = 'DONE') = (finished_at IS NOT NULL)
);

CREATE FUNCTION public.enqueue_esg_summary() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.esg_summary_work(report_id, queued_at) VALUES (NEW.id, NEW.created_at);
  RETURN NEW;
END;
$$;

CREATE TRIGGER esg_report_enqueue AFTER INSERT ON esg_reports
FOR EACH ROW EXECUTE FUNCTION public.enqueue_esg_summary();
COMMIT;
