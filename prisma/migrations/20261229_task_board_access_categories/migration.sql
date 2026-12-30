BEGIN;

CREATE TABLE IF NOT EXISTS tenant.task_board_members (
  board_id UUID NOT NULL,
  user_id UUID NOT NULL,
  role VARCHAR(20) NOT NULL DEFAULT 'MEMBER',
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by UUID,
  CONSTRAINT task_board_members_pkey PRIMARY KEY (board_id, user_id),
  CONSTRAINT task_board_members_role_check CHECK (role IN ('MANAGER', 'MEMBER')),
  CONSTRAINT task_board_members_board_id_fkey FOREIGN KEY (board_id)
    REFERENCES tenant.task_boards(id) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS task_board_members_user_id_board_id_idx
  ON tenant.task_board_members(user_id, board_id);

ALTER TABLE tenant.task_categories
  ADD COLUMN IF NOT EXISTS board_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'task_categories_board_id_fkey'
      AND conrelid = 'tenant.task_categories'::regclass
  ) THEN
    ALTER TABLE tenant.task_categories
      ADD CONSTRAINT task_categories_board_id_fkey
      FOREIGN KEY (board_id) REFERENCES tenant.task_boards(id)
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

DROP INDEX IF EXISTS tenant.task_categories_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS task_categories_board_id_name_key
  ON tenant.task_categories(board_id, name);
CREATE TEMP TABLE task_category_board_map (
  old_id UUID NOT NULL,
  board_id UUID NOT NULL,
  new_id UUID NOT NULL,
  PRIMARY KEY (old_id, board_id)
) ON COMMIT DROP;

INSERT INTO task_category_board_map(old_id, board_id, new_id)
SELECT category.id, board.id, gen_random_uuid()
FROM tenant.task_categories category
CROSS JOIN tenant.task_boards board
WHERE category.board_id IS NULL;

INSERT INTO tenant.task_categories(id, board_id, name, color, active, created_at, updated_at, created_by)
SELECT mapping.new_id, mapping.board_id, category.name, category.color, category.active,
       category.created_at, category.updated_at, category.created_by
FROM task_category_board_map mapping
JOIN tenant.task_categories category ON category.id = mapping.old_id
ON CONFLICT (board_id, name) DO NOTHING;

UPDATE task_category_board_map mapping
SET new_id = scoped.id
FROM tenant.task_categories original, tenant.task_categories scoped
WHERE original.id = mapping.old_id
  AND scoped.board_id = mapping.board_id
  AND scoped.name = original.name;

UPDATE tenant.tasks task
SET category_id = mapping.new_id
FROM task_category_board_map mapping
WHERE task.category_id = mapping.old_id
  AND task.board_id = mapping.board_id;

DO $$
BEGIN
  IF to_regclass('tenant.task_recurrence_series') IS NOT NULL THEN
    UPDATE tenant.task_recurrence_series series
    SET category_id = mapping.new_id
    FROM task_category_board_map mapping
    WHERE series.category_id = mapping.old_id
      AND series.board_id = mapping.board_id;
  END IF;
END $$;

DELETE FROM tenant.task_categories category
WHERE category.board_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM tenant.tasks task WHERE task.category_id = category.id);

ALTER TABLE tenant.task_categories
  ALTER COLUMN board_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS task_categories_board_id_active_name_idx
  ON tenant.task_categories(board_id, active, name);

COMMIT;
