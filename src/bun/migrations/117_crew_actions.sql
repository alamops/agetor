-- The orchestrator of a v2 project manages its tasks
-- (docs/architecture/crew-lead.md#managing-tasks). Additive only.

-- 1: it may accept and return the human steps of this pipeline's tasks here.
ALTER TABLE crew_pipelines ADD COLUMN lead_reviews INTEGER NOT NULL DEFAULT 0;
-- How often it may try one task again before the user writes. NULL: no limit.
ALTER TABLE crews ADD COLUMN max_retries INTEGER;
-- How often it did since then. Server-managed.
ALTER TABLE tasks ADD COLUMN crew_retries INTEGER NOT NULL DEFAULT 0;

-- What it wants to do with a task and may not without the user. `args` is what
-- the tool was called with, `held` why it waits.
CREATE TABLE crew_actions (
  id         TEXT PRIMARY KEY,
  crew_id    TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  args       TEXT NOT NULL,
  held       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);
-- One of a kind for each task: a newer one takes the place of the one that waits.
CREATE UNIQUE INDEX idx_crew_actions_open ON crew_actions(task_id, kind) WHERE closed_at IS NULL;
CREATE INDEX idx_crew_actions_crew ON crew_actions(crew_id) WHERE closed_at IS NULL;
