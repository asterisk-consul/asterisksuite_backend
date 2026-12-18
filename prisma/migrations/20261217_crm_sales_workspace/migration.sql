BEGIN;

DO $$
BEGIN
  CREATE TYPE tenant."TaskSalesStage" AS ENUM ('NEW', 'CONTACT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE tenant.tasks
  ADD COLUMN IF NOT EXISTS sales_stage tenant."TaskSalesStage";

CREATE INDEX IF NOT EXISTS tasks_sales_stage_deleted_at_due_at_idx
  ON tenant.tasks (sales_stage, deleted_at, due_at);

COMMIT;
