-- Projects of Agetor v2 (docs/architecture/crews.md). In code a project is a
-- "crew": `projects` (005) is the table of saved folders.
--
-- A crew is a saved selection. `name_key` is `lower(trim(name))`, UNIQUE like
-- `pipelines.name_key`. The four child tables keep the user's order in `pos`:
--   crew_folders    a saved folder's path. `base` NULL means the repository's
--                   default branch. No foreign key to `projects`: taking a
--                   folder off the saved list must not change a project.
--   crew_skills     bare skill names, as in `agent_profiles.skills`
--   crew_pipelines  `purpose` NULL means "use the pipeline's own text"
--   crew_agents     the same, for an Agent (`agent_profiles`)
-- Deleting a pipeline or an Agent is never blocked. It also takes it off every
-- project, because an attachment to nothing can't be used or shown.
--
-- Additive only.
CREATE TABLE crews (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  name_key     TEXT NOT NULL UNIQUE,
  instructions TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  archived_at  INTEGER
);
CREATE TABLE crew_folders (
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  path    TEXT NOT NULL,
  base    TEXT,
  pos     INTEGER NOT NULL,
  PRIMARY KEY (crew_id, path)
);
CREATE TABLE crew_skills (
  crew_id TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  name    TEXT NOT NULL,
  pos     INTEGER NOT NULL,
  PRIMARY KEY (crew_id, name)
);
CREATE TABLE crew_pipelines (
  crew_id     TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  purpose     TEXT,
  pos         INTEGER NOT NULL,
  PRIMARY KEY (crew_id, pipeline_id)
);
CREATE TABLE crew_agents (
  crew_id    TEXT NOT NULL REFERENCES crews(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES agent_profiles(id) ON DELETE CASCADE,
  purpose    TEXT,
  pos        INTEGER NOT NULL,
  PRIMARY KEY (crew_id, profile_id)
);
-- SQLite looks these up on every delete of a pipeline or an Agent.
CREATE INDEX idx_crew_pipelines_pipeline ON crew_pipelines(pipeline_id);
CREATE INDEX idx_crew_agents_profile ON crew_agents(profile_id);
