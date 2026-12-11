-- Ejecutar en cada base tenant después de task_timer_limits y antes de desplegar el backend.
BEGIN;

ALTER TABLE tenant.task_active_timers
  ADD COLUMN timer_key UUID NOT NULL DEFAULT gen_random_uuid(),
  DROP CONSTRAINT task_active_timers_pkey,
  ADD CONSTRAINT task_active_timers_pkey PRIMARY KEY (user_id, task_id);

-- El alta por Prisma usaba el nombre por defecto; la migración original usaba task_idx.
DO $$ BEGIN
  IF to_regclass('tenant.task_active_timers_task_idx') IS NULL THEN
    ALTER INDEX IF EXISTS tenant.task_active_timers_task_id_idx RENAME TO task_active_timers_task_idx;
  END IF;
END $$;

COMMIT;
