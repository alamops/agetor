-- Trusted repositories: a session imported from outside Agetor is not "Agetor ran
-- here" (docs/plans/agent-host-claude-sdk.md, section 8 note 8: imported sessions
-- ask for trust once, because Claude ran there outside Agetor).
--
-- Migration 102 trusted the `workdir` and `repositories[].path` of every task with
-- a run on a Claude harness. An imported task has such a run: the seed run the
-- import writes (`runs.origin = 'imported'`), which proves nothing about Agetor
-- having launched Claude there. This removes the rows 102 filled that only an
-- imported seed run vouches for. A row stays when a task has a run that is not a
-- seed run (Agetor launched Claude there), and every row the user's answer wrote
-- (`source = 'card'`) or a later run recorded (`'ran-here'`) is left alone.
--
-- Only rows with `source = 'migration'` are touched. A database that never ran 102
-- with an imported task changes nothing; the DELETE is idempotent.
DELETE FROM trusted_repositories
WHERE source = 'migration'
  AND path NOT IN (
    SELECT p.path
    FROM (
      SELECT t.workdir AS path
      FROM tasks t
      WHERE EXISTS (
        SELECT 1 FROM runs r
        WHERE r.task_id = t.id
          AND (r.origin IS NULL OR r.origin != 'imported')
          AND (r.agent = 'claude-code' OR r.agent IN (SELECT id FROM harnesses WHERE kind = 'claude-code'))
      )
      UNION
      SELECT json_extract(j.value, '$.path') AS path
      FROM tasks t, json_each(CASE WHEN json_valid(t.repositories) AND json_type(t.repositories) = 'array' THEN t.repositories ELSE '[]' END) AS j
      WHERE EXISTS (
        SELECT 1 FROM runs r
        WHERE r.task_id = t.id
          AND (r.origin IS NULL OR r.origin != 'imported')
          AND (r.agent = 'claude-code' OR r.agent IN (SELECT id FROM harnesses WHERE kind = 'claude-code'))
      )
    ) AS p
    WHERE p.path IS NOT NULL
  );
