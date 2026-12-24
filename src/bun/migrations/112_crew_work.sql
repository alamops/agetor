-- What the orchestrator of a v2 project does with tasks (docs/architecture/crew-lead.md).
-- Additive only.

-- Server-managed, written only at insert. A task with a reason was made by the
-- orchestrator. The key is the orchestrator's own name for that piece of work:
-- the same one never makes a second task.
ALTER TABLE tasks ADD COLUMN crew_reason TEXT;
ALTER TABLE tasks ADD COLUMN crew_start_key TEXT;
CREATE UNIQUE INDEX idx_tasks_crew_start_key ON tasks(crew_id, crew_start_key)
  WHERE crew_id IS NOT NULL AND crew_start_key IS NOT NULL;

-- What happened in a project and its orchestrator has to be told. `key` names
-- the event itself, so noticing it twice saves it once. `batch` is the message
-- it was put in, and `delivered_at` is set once that message has arrived.
CREATE TABLE crew_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  crew_id      TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  key          TEXT NOT NULL UNIQUE,
  kind         TEXT NOT NULL,
  task_id      TEXT,
  payload      TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  batch        TEXT,
  delivered_at INTEGER
);
CREATE INDEX idx_crew_events_owed ON crew_events(crew_id) WHERE delivered_at IS NULL;

-- The orchestrator's questions to the user. They outlive the turn that asked.
CREATE TABLE crew_asks (
  id         TEXT PRIMARY KEY,
  crew_id    TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  run_id     TEXT NOT NULL,
  questions  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);
CREATE INDEX idx_crew_asks_open ON crew_asks(crew_id) WHERE closed_at IS NULL;
