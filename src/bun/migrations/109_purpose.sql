-- "What it's for": when to use a pipeline or an Agent, and when not to
-- (docs/architecture/crews.md). A project shows it, and the orchestrator reads
-- it to choose. Empty means nobody wrote one. Additive only.
ALTER TABLE pipelines ADD COLUMN purpose TEXT NOT NULL DEFAULT '';
ALTER TABLE agent_profiles ADD COLUMN purpose TEXT NOT NULL DEFAULT '';
