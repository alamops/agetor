-- What agents may do with the profiles of Agetor's own browser
-- (docs/architecture/browser.md#agents). Additive only.

-- 'ask' (once for each task), 'always' or 'never'.
ALTER TABLE browser_profiles ADD COLUMN agents TEXT NOT NULL DEFAULT 'ask';

-- The user said yes for this task, and for the steps of its pipeline.
CREATE TABLE browser_grants (
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES browser_profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, profile_id)
) WITHOUT ROWID;
