CREATE TABLE "tenant"."cash_flow_document_commitments" (
  "document_id" UUID NOT NULL,
  "commitment_date" DATE,
  "remind" BOOLEAN NOT NULL DEFAULT TRUE,
  "updated_at" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_by" UUID NOT NULL,
  CONSTRAINT "cash_flow_document_commitments_pkey" PRIMARY KEY ("document_id"),
  CONSTRAINT "cash_flow_document_commitments_document_id_fkey"
    FOREIGN KEY ("document_id") REFERENCES "tenant"."documents"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "cash_flow_document_commitments_commitment_date_idx"
  ON "tenant"."cash_flow_document_commitments"("commitment_date");

CREATE INDEX IF NOT EXISTS "documents_parent_document_id_idx"
  ON "tenant"."documents"("parent_document_id");
