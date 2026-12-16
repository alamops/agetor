-- Trusted repositories (docs/plans/agent-host-claude-sdk.md, section 7.3).
--
-- Claude asks the user once per repository before its first run there. A
-- repository where Claude already ran an Agetor task needs no card, so the
-- list starts with the `workdir` and every `repositories[].path` (migration
-- 091, JSON) of each task that has a run on a Claude harness: a harness of
-- kind claude-code, or the built-in id `claude-code` when its row is missing.
-- A task that only ran other agents adds nothing. Paths are stored exactly as
-- the task holds them; the real-path normalisation happens at read time
-- (claude-trust.ts), which adds the normalised path when it finds a match.
--
-- `source` records how a path got here: 'migration' (this backfill) or the
-- value the writer of `trust.add` passes ('card' for the user's answer).
--
-- Idempotent on an empty database (no task, no row) and on a rerun
-- (`INSERT OR IGNORE` on the primary key). A `repositories` value that is not
-- a JSON array contributes nothing instead of failing the migration.
CREATE TABLE trusted_repositories (
  path       TEXT PRIMARY KEY,
  source     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO trusted_repositories (path, source, created_at)
SELECT p.path, 'migration', CAST(strftime('%s', 'now') AS INTEGER) * 1000
FROM (
  SELECT t.workdir AS path
  FROM tasks t
  WHERE EXISTS (
    SELECT 1 FROM runs r
    WHERE r.task_id = t.id
      AND (r.agent = 'claude-code' OR r.agent IN (SELECT id FROM harnesses WHERE kind = 'claude-code'))
  )
  UNION
  SELECT json_extract(j.value, '$.path') AS path
  FROM tasks t, json_each(CASE WHEN json_valid(t.repositories) AND json_type(t.repositories) = 'array' THEN t.repositories ELSE '[]' END) AS j
  WHERE EXISTS (
    SELECT 1 FROM runs r
    WHERE r.task_id = t.id
      AND (r.agent = 'claude-code' OR r.agent IN (SELECT id FROM harnesses WHERE kind = 'claude-code'))
  )
) AS p
WHERE p.path IS NOT NULL AND typeof(p.path) = 'text' AND p.path != '';
