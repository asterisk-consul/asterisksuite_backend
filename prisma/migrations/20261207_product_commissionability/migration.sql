-- Marca de comisión del catálogo y snapshots inmutables por renglón de venta.
ALTER TABLE "tenant"."products"
  ADD COLUMN IF NOT EXISTS "is_commissionable" BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE "tenant"."document_items"
  ADD COLUMN IF NOT EXISTS "commissionable_snapshot" BOOLEAN;

ALTER TABLE "tenant"."document_items"
  ADD COLUMN IF NOT EXISTS "commission_base_amount" DECIMAL(15, 2);
