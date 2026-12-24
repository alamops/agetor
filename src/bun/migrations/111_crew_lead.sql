-- The orchestrator of a v2 project (docs/architecture/crew-lead.md): a hidden
-- task row that leads one project. Additive only.
--
-- Written at insert, never changed. No foreign key: deleting a project deletes
-- this task first. The index is what keeps it to one per project.
ALTER TABLE tasks ADD COLUMN crew_lead_of TEXT;
CREATE UNIQUE INDEX idx_tasks_crew_lead ON tasks(crew_lead_of) WHERE crew_lead_of IS NOT NULL;
