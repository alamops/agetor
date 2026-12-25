-- Agetor's own browser (docs/architecture/browser.md). Additive only.

-- The tabs a task or a project has open, so that they are there after a
-- restart. Both owners NULL: the tasks without a project.
CREATE TABLE browser_tabs (
  id         TEXT PRIMARY KEY,
  task_id    TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  crew_id    TEXT REFERENCES crews(id) ON DELETE CASCADE,
  url        TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  -- Its place among the tabs of its owner.
  pos        INTEGER NOT NULL
);
CREATE INDEX idx_browser_tabs_task ON browser_tabs(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX idx_browser_tabs_crew ON browser_tabs(crew_id) WHERE task_id IS NULL;
