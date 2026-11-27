ALTER TABLE tenant.tasks
  ADD COLUMN IF NOT EXISTS remaining_minutes INTEGER;
