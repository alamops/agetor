-- Antigravity over ACP, within Google's consumer-login line
-- (docs/specs/antigravity-acp-compliance.md, docs/architecture/harness-antigravity.md).
--
-- One-way. The driver now runs `agy acp`, where a person answers every
-- permission and a Google-account harness runs Gemini models only. So:
--   1. a stored non-Gemini model on an Antigravity-kind task is cleared (model
--      and effort go back to the class default); a profile, whose model is NOT
--      NULL, takes the curated default `gemini-4-neon`;
--   2. a stored mode `auto` becomes `ask` (Accept edits): `auto` now means
--      agy's sandboxed auto mode, offered only on an API-key or Enterprise
--      harness, and the old meaning (skip every permission) is gone;
--   3. the remembered pickers (`lastModel` / `lastEffort` / `lastMode`) lose
--      the same values;
--   4. the flat `gemini-4-neon-<effort>` ids, now a curated base + effort row,
--      fold into `model = gemini-4-neon, effort = <effort>` (the 094 contract);
--   5. a NEW install (no Antigravity task, run or additional account) gets the
--      built-in row switched off; an existing install keeps its setting and
--      sees a one-time notice (preference `antigravityAcpNotice = 'pending'`).
--
-- Kind-joined on `harnesses.kind = 'antigravity'` so no other harness is
-- touched (a Cursor task with `model = 'claude-x'` and `mode = 'auto'` stays as
-- it is). Explicit IN lists for the neon ids, never LIKE. Frozen
-- `tasks.agent_profile` / `tasks.pipeline_run` JSON snapshots are NOT
-- rewritten, and no `tasks.updated_at` is bumped (a bump would change the row's
-- JSON on every poll; the revision log picks the writes up through its own
-- triggers). Idempotent: after the first pass no row matches any predicate, and
-- the notice insert is `OR IGNORE`.

-- 1. Non-Gemini models on antigravity-kind rows.
UPDATE tasks
SET model = NULL, effort = NULL
WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND model IS NOT NULL
  AND model NOT LIKE 'gemini-%';

-- `agent_profiles.model` is NOT NULL, so a profile falls back to the new
-- curated default (`DEFAULT_MODEL.antigravity`) instead of NULL.
UPDATE agent_profiles
SET model = 'gemini-4-neon', effort = NULL
WHERE harness_id IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND model IS NOT NULL
  AND model NOT LIKE 'gemini-%';

-- 2. `auto` (skip every permission) is retired.
UPDATE tasks
SET mode = 'ask'
WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND mode = 'auto';

UPDATE agent_profiles
SET mode = 'ask'
WHERE harness_id IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND mode = 'auto';

-- 3. Remembered picker seed. The effort goes first: it is keyed off the model.
DELETE FROM preferences
WHERE key = 'lastEffort:antigravity'
  AND EXISTS (
    SELECT 1 FROM preferences p
    WHERE p.key = 'lastModel:antigravity' AND p.value NOT LIKE 'gemini-%'
  );

DELETE FROM preferences
WHERE key = 'lastModel:antigravity' AND value NOT LIKE 'gemini-%';

DELETE FROM preferences
WHERE key = 'lastMode:antigravity' AND value = 'auto';

-- 4. Flat gemini-4-neon-<effort> ids → base + effort.
UPDATE tasks
SET effort = CASE
      WHEN model = 'gemini-4-neon-xhigh' THEN 'xhigh'
      WHEN model = 'gemini-4-neon-high' THEN 'high'
      WHEN model = 'gemini-4-neon-medium' THEN 'medium'
      WHEN model = 'gemini-4-neon-low' THEN 'low'
      ELSE effort
    END,
    model = 'gemini-4-neon'
WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND model IN ('gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low');

UPDATE agent_profiles
SET effort = CASE
      WHEN model = 'gemini-4-neon-xhigh' THEN 'xhigh'
      WHEN model = 'gemini-4-neon-high' THEN 'high'
      WHEN model = 'gemini-4-neon-medium' THEN 'medium'
      WHEN model = 'gemini-4-neon-low' THEN 'low'
      ELSE effort
    END,
    model = 'gemini-4-neon'
WHERE harness_id IN (SELECT id FROM harnesses WHERE kind = 'antigravity')
  AND model IN ('gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low');

INSERT INTO preferences (key, value, updated_at)
SELECT
  'lastEffort:antigravity',
  CASE value
    WHEN 'gemini-4-neon-xhigh' THEN 'xhigh'
    WHEN 'gemini-4-neon-high' THEN 'high'
    WHEN 'gemini-4-neon-medium' THEN 'medium'
    WHEN 'gemini-4-neon-low' THEN 'low'
  END,
  updated_at
FROM preferences
WHERE key = 'lastModel:antigravity'
  AND value IN ('gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low')
ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;

UPDATE preferences
SET value = 'gemini-4-neon'
WHERE key = 'lastModel:antigravity'
  AND value IN ('gemini-4-neon-xhigh', 'gemini-4-neon-high', 'gemini-4-neon-medium', 'gemini-4-neon-low');

-- 5. New install: the built-in row is off; an existing install keeps it and
--    gets the one-time notice. "Existing" = any task or run on an Antigravity
--    harness, or an additional Antigravity account the user added.
UPDATE harnesses
SET enabled = 0
WHERE id = 'antigravity'
  AND NOT EXISTS (SELECT 1 FROM tasks WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity'))
  AND NOT EXISTS (SELECT 1 FROM runs WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity'))
  AND NOT EXISTS (SELECT 1 FROM harnesses WHERE kind = 'antigravity' AND is_builtin = 0);

INSERT OR IGNORE INTO preferences (key, value, updated_at)
SELECT 'antigravityAcpNotice', 'pending', CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE EXISTS (SELECT 1 FROM tasks WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity'))
   OR EXISTS (SELECT 1 FROM runs WHERE agent IN (SELECT id FROM harnesses WHERE kind = 'antigravity'))
   OR EXISTS (SELECT 1 FROM harnesses WHERE kind = 'antigravity' AND is_builtin = 0);
