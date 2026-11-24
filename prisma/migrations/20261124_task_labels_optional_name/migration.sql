-- Permite etiquetas visuales que consisten únicamente en un color.
BEGIN;

ALTER TABLE IF EXISTS tenant.task_labels
  ALTER COLUMN name DROP NOT NULL;

COMMIT;
