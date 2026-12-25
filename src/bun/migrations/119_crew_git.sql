-- What the agents of a v2 project may do on a Git host
-- (docs/architecture/crew-lead.md#acting-in-git). Additive only.

-- JSON, a level for each switch. NULL, or a switch that is not in it: the default.
ALTER TABLE crews ADD COLUMN git_permissions TEXT;
-- JSON: the accounts whose texts count as trusted here, [{key, name}].
ALTER TABLE crews ADD COLUMN trusted_authors TEXT NOT NULL DEFAULT '[]';
-- JSON, the same shape: who wrote a text and can't write to its repository.
ALTER TABLE crew_outside ADD COLUMN authors TEXT NOT NULL DEFAULT '[]';

-- An act in Git doesn't take the place of another one that waits.
DROP INDEX idx_crew_actions_open;
CREATE UNIQUE INDEX idx_crew_actions_open ON crew_actions(task_id, kind) WHERE closed_at IS NULL AND kind <> 'git';
