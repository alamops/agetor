-- Queued inputs (docs/plans/agent-host-claude-sdk.md, P10, P20, section 3.7).
--
-- Every user message has a row here before anything is launched, the first
-- prompt included, so a crash at any point leaves either a delivered message or
-- one that is started again. The row id is also the id the message travels
-- under (for Claude, the SDK `uuid`), so after a host crash the core can look
-- for that id in the transcript.
--
--   state   queued     waiting for a turn
--           sending    handed to a run; delivery not confirmed
--           delivered  the agent got it
--           uncertain  the agent may or may not have got it
--   source  where it came from: launch (the first prompt), turn (a follow-up
--           that starts a turn), swap-hold (typed while a start or swap held
--           the task), behind-queue (queued behind a running turn), steer
--           (sent into a running turn)
--   raw / expanded   what the user typed / what is sent (`@` references
--           expanded); `hidden` marks a machine-sent continuation no
--           renderer shows
--   attempts         launches tried, stored before each launch
--   echoed_run_id    the run whose transcript echoes the message
--   delivered_run_id the run that confirmed it
--
-- `pos` orders a task's queue. It is not unique: a reorder rewrites several
-- rows, and readers break ties by (created_at, id). The only writer of `state`
-- is db-core/ops/queued-inputs.ts.
CREATE TABLE queued_inputs (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  harness_id       TEXT,
  pos              INTEGER NOT NULL,
  state            TEXT NOT NULL DEFAULT 'queued'
                   CHECK (state IN ('queued', 'sending', 'delivered', 'uncertain')),
  source           TEXT NOT NULL
                   CHECK (source IN ('launch', 'turn', 'swap-hold', 'behind-queue', 'steer')),
  raw              TEXT NOT NULL,
  expanded         TEXT NOT NULL,
  hidden           INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  echoed_run_id    TEXT,
  delivered_run_id TEXT,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_queued_inputs_task_pos ON queued_inputs(task_id, pos);
CREATE INDEX idx_queued_inputs_state ON queued_inputs(state);
