BEGIN;

CREATE TABLE IF NOT EXISTS tenant.task_erp_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL,
  record_type VARCHAR(30) NOT NULL,
  record_id UUID NOT NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by UUID,
  CONSTRAINT task_erp_links_task_id_fkey
    FOREIGN KEY (task_id) REFERENCES tenant.tasks(id) ON DELETE CASCADE,
  CONSTRAINT task_erp_links_record_type_check
    CHECK (record_type IN ('SALES_ORDER', 'SALES_INVOICE', 'PAYMENT', 'CHECK')),
  CONSTRAINT task_erp_links_task_id_record_type_record_id_key
    UNIQUE (task_id, record_type, record_id)
);

CREATE INDEX IF NOT EXISTS task_erp_links_record_type_record_id_idx
  ON tenant.task_erp_links (record_type, record_id);

COMMIT;
