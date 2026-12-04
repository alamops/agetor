-- Pipeline helper tasks (docs/architecture/persistence.md, "Migration 099").
-- A helper is a hidden task a pipeline step asked for: it carries
-- `pipeline_parent_id` like a step (so the same hide and cascade paths apply),
-- no `pipeline_step_id`, and these three columns:
--   helper_of_task_id  the step task it serves
--   helper_round       the delegation round it was launched in
--   helper_profile_id  the persona (snapshot profile id) it runs as
-- All three are server-managed: written only by `tasks.insert`, skipped by the
-- generic update. Additive, no backfill (no helper existed before), and no new
-- revision trigger: 093's `tasks` triggers already fire on any column.
ALTER TABLE tasks ADD COLUMN helper_of_task_id TEXT;
ALTER TABLE tasks ADD COLUMN helper_round INTEGER;
ALTER TABLE tasks ADD COLUMN helper_profile_id TEXT;
CREATE INDEX idx_tasks_helper_of ON tasks(helper_of_task_id) WHERE helper_of_task_id IS NOT NULL;
