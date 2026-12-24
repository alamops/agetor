-- Tasks inside a v2 project, and its queue (docs/architecture/crews.md).
-- Additive only.

-- How many of the project's tasks may run at once. NULL: no limit.
ALTER TABLE crews ADD COLUMN max_parallel INTEGER CHECK (max_parallel IS NULL OR max_parallel >= 1);

-- Server-managed, written by their own statements (`crew.*` ops) and at insert.
-- No foreign key: deleting a project clears `crew_id` in the same op.
ALTER TABLE tasks ADD COLUMN crew_id TEXT;
-- Set while a start waits for a free place. The queue is these rows, by this
-- column and then by id.
ALTER TABLE tasks ADD COLUMN crew_queued_at INTEGER;
-- Why the last start that came out of the queue failed. Cleared by the next one.
ALTER TABLE tasks ADD COLUMN crew_start_error TEXT;

CREATE INDEX idx_tasks_crew ON tasks(crew_id) WHERE crew_id IS NOT NULL;
