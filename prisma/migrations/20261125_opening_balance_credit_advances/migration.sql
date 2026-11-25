ALTER TYPE tenant."PaymentMethod"
  ADD VALUE IF NOT EXISTS 'ACCOUNT_CREDIT';

ALTER TABLE tenant.payments
  ADD COLUMN IF NOT EXISTS source_document_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS payments_source_document_id_key
  ON tenant.payments(source_document_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'payments_source_document_id_fkey'
      AND conrelid = 'tenant.payments'::regclass
  ) THEN
    ALTER TABLE tenant.payments
      ADD CONSTRAINT payments_source_document_id_fkey
      FOREIGN KEY (source_document_id)
      REFERENCES tenant.documents(id)
      ON DELETE SET NULL
      ON UPDATE CASCADE;
  END IF;
END $$;
