-- Agent host (docs/plans/agent-host-claude-sdk.md, section 3.7).
--
--   runs.host_id          the host process that serves the run (NULL: a run no
--                         host owns, every run that started before this
--                         migration). Written only by `runs.setHostId`.
--   runs.awaiting_trust   1 while the run waits for the user's answer to a
--                         Claude folder-trust card (section 7.3), so a core
--                         restart shows the same card again. Written only by
--                         `runs.setAwaitingTrust`.
--
-- Both are additive, so an older Agetor still opens the database.
--
-- Cursor usage is no longer polled: the meter is gone, so the saved snapshots
-- of every Cursor harness (the built-in row and any extra account, keyed by
-- harness id) go with it. A harness row that was deleted leaves no kind to
-- join, so the built-in id is matched by name as well.
ALTER TABLE runs ADD COLUMN host_id TEXT;
ALTER TABLE runs ADD COLUMN awaiting_trust INTEGER NOT NULL DEFAULT 0;

DELETE FROM harness_usage
WHERE harness_id = 'cursor'
   OR harness_id IN (SELECT id FROM harnesses WHERE kind = 'cursor');
