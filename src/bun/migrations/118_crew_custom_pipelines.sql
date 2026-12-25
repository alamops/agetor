-- The orchestrator of a v2 project puts pipelines of its own together from the
-- project's Agents (docs/architecture/crew-lead.md#steps-of-its-own). Additive only.

-- 'ask': a task with such steps waits for the user's Run.
ALTER TABLE crews ADD COLUMN custom_pipelines TEXT NOT NULL DEFAULT 'allowed' CHECK (custom_pipelines IN ('allowed', 'ask', 'off'));
-- How many Agents one task may use. NULL: no limit.
ALTER TABLE crews ADD COLUMN max_agents INTEGER;
