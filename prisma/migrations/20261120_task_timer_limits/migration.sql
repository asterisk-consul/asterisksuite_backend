-- Límite obligatorio de duración activa del temporizador por tablero.
BEGIN;

ALTER TABLE tenant.task_boards
  ADD COLUMN IF NOT EXISTS task_timer_max_hours INTEGER NOT NULL DEFAULT 8;

ALTER TABLE tenant.task_active_timers
  ADD COLUMN IF NOT EXISTS continuation_confirmed_at TIMESTAMP(6);

DO $$ BEGIN
  ALTER TABLE tenant.task_boards
    ADD CONSTRAINT task_boards_timer_max_hours_check CHECK (task_timer_max_hours BETWEEN 1 AND 8);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS task_active_timers_started_at_idx
  ON tenant.task_active_timers(started_at);

COMMIT;
