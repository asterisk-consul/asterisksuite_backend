CREATE TABLE IF NOT EXISTS tenant.document_balance_adjustments (
  id UUID NOT NULL,
  document_id UUID NOT NULL,
  current_account_entry_id UUID,
  amount DECIMAL(15,2) NOT NULL,
  currency_code VARCHAR(10) NOT NULL,
  date TIMESTAMP(3) NOT NULL,
  reason VARCHAR(255) NOT NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by UUID,
  deleted_at TIMESTAMP(3),
  deleted_by UUID,
  CONSTRAINT document_balance_adjustments_pkey PRIMARY KEY (id),
  CONSTRAINT document_balance_adjustments_amount_check CHECK (amount > 0),
  CONSTRAINT document_balance_adjustments_document_id_fkey
    FOREIGN KEY (document_id) REFERENCES tenant.documents(id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT document_balance_adjustments_current_account_entry_id_fkey
    FOREIGN KEY (current_account_entry_id) REFERENCES tenant.current_account_entries(id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS document_balance_adjustments_document_id_deleted_at_idx
  ON tenant.document_balance_adjustments(document_id, deleted_at);
CREATE UNIQUE INDEX IF NOT EXISTS document_balance_adjustments_entry_document_key
  ON tenant.document_balance_adjustments(current_account_entry_id, document_id);
CREATE INDEX IF NOT EXISTS current_account_entries_reference_type_reference_id_idx
  ON tenant.current_account_entries(reference_type, reference_id);
