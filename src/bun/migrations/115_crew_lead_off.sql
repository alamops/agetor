-- 1: this v2 project has no orchestrator at work, and its tasks are on a board
-- (docs/architecture/crews.md). Additive only.
ALTER TABLE crews ADD COLUMN lead_off INTEGER NOT NULL DEFAULT 0;
