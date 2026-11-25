BEGIN;

ALTER TABLE tenant.task_boards
  ADD COLUMN IF NOT EXISTS task_key_prefix VARCHAR(8),
  ADD COLUMN IF NOT EXISTS task_number_counter INTEGER NOT NULL DEFAULT 0;

ALTER TABLE tenant.tasks
  ADD COLUMN IF NOT EXISTS task_number INTEGER;

WITH cleaned AS (
  SELECT b.id,
         regexp_replace(translate(upper(b.name), 'ÁÉÍÓÚÜÑ', 'AEIOUUN'), '[^A-Z0-9]+', ' ', 'g') AS clean_name
  FROM tenant.task_boards b
  WHERE b.task_key_prefix IS NULL OR b.task_key_prefix = ''
), initials AS (
  SELECT c.id,
         string_agg(left(word, 1), '' ORDER BY ordinal) FILTER (WHERE word NOT IN ('Y', 'DE', 'DEL', 'LA', 'EL', 'EN', 'PARA', 'POR')) AS prefix,
         (array_agg(word ORDER BY ordinal))[1] AS first_word,
         count(*) AS word_count
  FROM cleaned c
  CROSS JOIN LATERAL regexp_split_to_table(c.clean_name, '\s+') WITH ORDINALITY AS words(word, ordinal)
  WHERE word <> ''
  GROUP BY c.id
)
UPDATE tenant.task_boards b
SET task_key_prefix = COALESCE(
  NULLIF(CASE WHEN i.word_count > 1 THEN left(i.prefix, 4) ELSE left(i.first_word, 3) END, ''),
  NULLIF(left(i.first_word, 3), ''),
  'TK'
)
FROM initials i
WHERE b.id = i.id;

UPDATE tenant.task_boards
SET task_key_prefix = 'TK'
WHERE task_key_prefix IS NULL OR task_key_prefix = '';

WITH ranked AS (
  SELECT id, row_number() OVER (PARTITION BY board_id ORDER BY created_at ASC, id ASC)::INTEGER AS task_number
  FROM tenant.tasks
)
UPDATE tenant.tasks t
SET task_number = ranked.task_number
FROM ranked
WHERE t.id = ranked.id AND t.task_number IS NULL;

UPDATE tenant.task_boards b
SET task_number_counter = GREATEST(
  b.task_number_counter,
  COALESCE((SELECT max(t.task_number) FROM tenant.tasks t WHERE t.board_id = b.id), 0)
);

ALTER TABLE tenant.task_boards
  ALTER COLUMN task_key_prefix SET NOT NULL,
  ALTER COLUMN task_key_prefix SET DEFAULT 'TK';

ALTER TABLE tenant.tasks
  ALTER COLUMN task_number SET NOT NULL;

DO $$ BEGIN
  ALTER TABLE tenant.task_boards
    ADD CONSTRAINT task_boards_task_key_prefix_check
    CHECK (task_key_prefix ~ '^[A-Z0-9]{1,8}$');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE tenant.task_boards
    ADD CONSTRAINT task_boards_task_number_counter_check
    CHECK (task_number_counter >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE tenant.tasks
    ADD CONSTRAINT tasks_task_number_positive_check
    CHECK (task_number > 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS tasks_board_id_task_number_key
  ON tenant.tasks(board_id, task_number);

COMMIT;
