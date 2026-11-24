CREATE TYPE "tenant"."CheckFormat" AS ENUM ('PAPER', 'ECHEQ');

ALTER TABLE "tenant"."checks"
ADD COLUMN "check_format" "tenant"."CheckFormat" NOT NULL DEFAULT 'PAPER',
ADD COLUMN "bank_concept_id" UUID,
ADD COLUMN "bank_concept_external_id" UUID;

CREATE INDEX "checks_check_format_status_due_date_idx"
ON "tenant"."checks"("check_format", "status", "due_date");

CREATE INDEX "checks_bank_concept_id_idx"
ON "tenant"."checks"("bank_concept_id");

ALTER TABLE "tenant"."checks"
ADD CONSTRAINT "checks_bank_concept_id_fkey"
FOREIGN KEY ("bank_concept_id") REFERENCES "tenant"."bank_concepts"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
