ALTER TABLE "tenant"."international_containers"
  ADD COLUMN IF NOT EXISTS "description" VARCHAR(255);
