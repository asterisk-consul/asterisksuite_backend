BEGIN;

CREATE TABLE IF NOT EXISTS tenant.task_recurrence_series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id uuid NOT NULL REFERENCES tenant.task_boards(id) ON DELETE CASCADE,
  source_task_id uuid REFERENCES tenant.tasks(id) ON DELETE SET NULL,
  destination_column_id uuid NOT NULL REFERENCES tenant.task_board_columns(id) ON DELETE RESTRICT,
  created_by uuid NOT NULL,
  title varchar(200) NOT NULL,
  description text,
  party_id uuid,
  category_id uuid,
  assigned_to uuid,
  priority tenant."TaskPriority" NOT NULL DEFAULT 'NORMAL',
  remaining_minutes integer,
  label_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  members jsonb NOT NULL DEFAULT '[]'::jsonb,
  frequency varchar(12) NOT NULL CHECK (frequency IN ('DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY')),
  interval integer NOT NULL DEFAULT 1 CHECK (interval > 0 AND interval <= 365),
  weekdays jsonb NOT NULL DEFAULT '[]'::jsonb,
  monthly_mode varchar(20) NOT NULL DEFAULT 'DAY_OF_MONTH' CHECK (monthly_mode IN ('DAY_OF_MONTH', 'LAST_DAY', 'LAST_WEEKDAY')),
  starts_at timestamp(6) without time zone NOT NULL,
  due_offset_minutes integer CHECK (due_offset_minutes IS NULL OR due_offset_minutes >= 0),
  ends_at timestamp(6) without time zone,
  occurrence_limit integer CHECK (occurrence_limit IS NULL OR occurrence_limit > 0),
  occurrences_created integer NOT NULL DEFAULT 0,
  next_run_at timestamp(6) without time zone NOT NULL,
  status varchar(12) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'FINISHED', 'CANCELLED')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamp(6) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(6) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS task_recurrence_series_status_next_run_idx
  ON tenant.task_recurrence_series(status, next_run_at);
CREATE INDEX IF NOT EXISTS task_recurrence_series_board_status_next_run_idx
  ON tenant.task_recurrence_series(board_id, status, next_run_at);
CREATE UNIQUE INDEX IF NOT EXISTS task_recurrence_series_active_source_idx
  ON tenant.task_recurrence_series(source_task_id)
  WHERE source_task_id IS NOT NULL AND status IN ('ACTIVE', 'PAUSED');

CREATE TABLE IF NOT EXISTS tenant.task_recurrence_occurrences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id uuid NOT NULL REFERENCES tenant.task_recurrence_series(id) ON DELETE CASCADE,
  scheduled_at timestamp(6) without time zone NOT NULL,
  generated_task_id uuid UNIQUE REFERENCES tenant.tasks(id) ON DELETE SET NULL,
  status varchar(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CREATED', 'SKIPPED', 'FAILED')),
  skipped_reason varchar(300),
  created_at timestamp(6) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT task_recurrence_occurrences_series_scheduled_key UNIQUE(series_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS task_recurrence_occurrences_series_status_scheduled_idx
  ON tenant.task_recurrence_occurrences(series_id, status, scheduled_at);

COMMIT;
