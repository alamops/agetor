-- How far the orchestrator of a v2 project goes by itself
-- (docs/architecture/crew-lead.md#starting-tasks). Additive only.

-- 'propose': the user starts what it prepares. That is what a project made
-- before this had, so it stays so there; a new one is made with 'run'.
ALTER TABLE crews ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'propose' CHECK (autonomy IN ('propose', 'run'));
-- Limits. NULL: none.
ALTER TABLE crews ADD COLUMN max_starts INTEGER;
ALTER TABLE crews ADD COLUMN quota_reserve INTEGER;
-- Tasks it started since the user last wrote to it.
ALTER TABLE crews ADD COLUMN lead_starts INTEGER NOT NULL DEFAULT 0;
-- Stop all: it does nothing until the user writes to it.
ALTER TABLE crews ADD COLUMN paused_at INTEGER;

-- Texts it read that people wrote on a Git host, or that a task wrote which
-- worked on one. While one is not trusted, what it starts waits for the user.
-- `digest` is of the text itself: the same text is asked about once.
CREATE TABLE crew_outside (
  id         TEXT PRIMARY KEY,
  crew_id    TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  digest     TEXT NOT NULL,
  label      TEXT NOT NULL,
  url        TEXT,
  task_id    TEXT,
  read_at    INTEGER NOT NULL,
  trusted_at INTEGER,
  UNIQUE (crew_id, digest)
);
CREATE INDEX idx_crew_outside_open ON crew_outside(crew_id) WHERE trusted_at IS NULL;

-- Server-managed. Why a task the orchestrator made was not started by itself
-- ('outside', 'starts' or 'quota'), and whether what the task writes counts as
-- text from outside: 1 yes, 0 no, NULL when nobody decided.
ALTER TABLE tasks ADD COLUMN crew_held TEXT;
ALTER TABLE tasks ADD COLUMN crew_outside INTEGER;
