ALTER TABLE "tenant"."international_operation_settings"
  ADD COLUMN IF NOT EXISTS "container_description_prefix" VARCHAR(100) NOT NULL DEFAULT 'Contenedor N°',
  ADD COLUMN IF NOT EXISTS "container_description_next_number" INTEGER NOT NULL DEFAULT 1;

INSERT INTO "tenant"."international_operation_settings" (
  "settings_key",
  "container_description_prefix",
  "container_description_next_number"
)
SELECT
  'default',
  'Contenedor N°',
  COALESCE(MAX((regexp_match(
    "description",
    '^Contenedor[[:space:]]+N[°º][[:space:]]*([0-9]+)'
  ))[1]::INTEGER), 0) + 1
FROM "tenant"."international_containers"
ON CONFLICT ("settings_key") DO UPDATE SET
  "container_description_next_number" = GREATEST(
    "tenant"."international_operation_settings"."container_description_next_number",
    EXCLUDED."container_description_next_number"
  );
