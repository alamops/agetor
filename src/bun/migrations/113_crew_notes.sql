-- The notes of a v2 project (docs/architecture/crew-lead.md#notes): what its
-- orchestrator and the user want remembered. Additive only.
CREATE TABLE crew_notes (
  crew_id    TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  text       TEXT NOT NULL,
  by_lead    INTEGER NOT NULL DEFAULT 0, -- 1: the orchestrator wrote it last
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (crew_id, id)
);
