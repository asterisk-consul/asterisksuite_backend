BEGIN;

ALTER TABLE tenant.tasks
  ADD COLUMN IF NOT EXISTS parent_task_id UUID;

DO $$ BEGIN
  ALTER TABLE tenant.tasks
    ADD CONSTRAINT tasks_parent_task_id_fkey
    FOREIGN KEY (parent_task_id) REFERENCES tenant.tasks(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS tasks_parent_task_id_deleted_at_idx
  ON tenant.tasks(parent_task_id, deleted_at);

CREATE TABLE IF NOT EXISTS tenant.task_relations (
  source_task_id UUID NOT NULL REFERENCES tenant.tasks(id) ON DELETE CASCADE,
  target_task_id UUID NOT NULL REFERENCES tenant.tasks(id) ON DELETE CASCADE,
  relation_type VARCHAR(20) NOT NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by UUID,
  CONSTRAINT task_relations_pkey PRIMARY KEY (source_task_id, target_task_id),
  CONSTRAINT task_relations_no_self_reference CHECK (source_task_id <> target_task_id),
  CONSTRAINT task_relations_type_check CHECK (relation_type IN ('BLOCKS', 'RELATES_TO', 'COMPLEMENTS'))
);

CREATE INDEX IF NOT EXISTS task_relations_target_source_idx
  ON tenant.task_relations(target_task_id, source_task_id);

COMMIT;