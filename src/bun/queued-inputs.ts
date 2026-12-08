// The core's queue of user messages (docs/plans/agent-host-claude-sdk.md, 3.3 row 6,
// 3.7, 7.1, P10, P19, P20; docs/architecture/messages-backlog.md for the tray).
//
// Every user message has a `queued_inputs` row before anything is launched, the
// first prompt included. This module is the ONLY way production code changes
// that state: the states are written by `db-core/ops/queued-inputs.ts` (one
// transition table, run whole in the database worker), and every call here goes
// through the task's own async lock, so one owner changes a task's queue at a
// time (CLAUDE.md, "Read-modify-write needs one of three patterns": a lock
// whose holder is the sole writer, over single-op compare-and-set writes).
//
// States and the moves this module makes:
//
//   queued ──claimForRun / startRunForMessage──▶ sending ──markDelivered──▶ delivered
//   sending ──markUncertain (never Claude, P10)──▶ uncertain
//   sending / uncertain ──requeue──▶ queued       uncertain ──sendAgain──▶ queued
//   uncertain ──dismiss──▶ removed                 queued / sending ──moveToTray──▶ the backlog tray
//
// Where each in-memory queue of `orchestrator.ts` lands (T61 replaces the maps
// with these calls; the `source` column says which old structure a row stands
// for, and the table's order, `pos`, is the order the maps kept):
//
//   map in orchestrator.ts                              source          notes
//   --------------------------------------------------  --------------  -----------------------------------------
//   codexTurnQueue, cursorTurnQueue, geminiTurnQueue,   turn            FIFO behind the active turn, appended at
//   opencodeTurnQueue, copilotTurnQueue                                 the end; the done handler claims the next
//                                                                       one for the new turn (claimForRun).
//                                                                       codex and copilot keep `raw` (what the
//                                                                       tray gets) apart from `expanded` (what
//                                                                       the turn runs): the same two columns.
//   antigravityTurnQueue, fxTurnQueue (QueuedSteerLine) turn            Queued behind the turn when steering is
//                                                                       not possible. A steer that was dropped
//                                                                       keeps its original `pos`, so `requeue`
//                                                                       puts it back where it was SENT, not
//                                                                       behind messages queued after it (the
//                                                                       `seq` order of insertBySendOrder). Its
//                                                                       echo already happened: `echoedRunId`.
//   pendingSteers, midTurnFollowUps (a message sent     steer           `sending` with `echoedRunId` = the run it
//   into a running turn: Claude fold, fx/antigravity/                   joined. The agent taking it is
//   opencode steer)                                                     `markDelivered`; a run that ends first
//                                                                       hands it back (`requeue`, with
//                                                                       `front` when the successor must get it
//                                                                       before newer messages, or `moveToTray`).
//   swapFollowUps (typed while a start or a swap        swap-hold       Held, then handed to the successor in
//   holds the task's claim)                                             the order typed. The hidden clean-retry
//                                                                       remainder goes first: `at: "front"`.
//   heldAfterQueueTaskIds (held during a turn-end       behind-queue    Newer than everything the turn had
//   account move)                                                       queued: always `at: "end"`.
//   the first prompt of a run (spawnAgent's `prompt`)   launch          Saved before the launch (P20);
//                                                                       `startRunForMessage` inserts the run and
//                                                                       moves it to `sending` in one op.
//
// Stop, archive and a failed start put what is waiting in the tray instead of
// dropping it (plan 8, notes 4 and 8): `moveToTray`. While a host may still
// read the queue (Stop on a host-backed run, before the host is confirmed
// stopped) it moves only the `queued` and `uncertain` rows, by explicit id; the
// `sending` ones follow once nothing can deliver them (`hostMayRead: false`).
// Delete removes the rows (`clearQueue`).
//
// After a crash, `bootSweep` is the one place `sending` becomes `uncertain`,
// and only for a message whose run 3.3 row 6 does NOT start again, that no live
// host serves, and that is not Claude's (P10: for Claude the transcript decides,
// and the same id is safe to send again).

import { queuedInputs } from "./db-async.ts";
import type {
  EnqueueInput,
  QueuedInput,
  QueuedInputSource,
  QueuedInputState,
  StartWithMessageResult,
} from "./db-core/ops/queued-inputs.ts";
import type { RunStartWrite } from "./db-core/ops/orchestrator-ops.ts";

export type { EnqueueInput, QueuedInput, QueuedInputSource, QueuedInputState, StartWithMessageResult };

/** The agent kind whose messages are never marked `uncertain` (P10). */
export const CLAUDE_AGENT_KIND = "claude-code";

// ---------------------------------------------------------------------------
// The per-task lock
// ---------------------------------------------------------------------------

const locks = new Map<string, Promise<void>>();

/**
 * Run `fn` when no other holder of `taskId`'s queue lock is running. The lock
 * is not re-entrant: inside `fn`, use the `QueueOps` it is given, never the
 * top-level functions of this module (they would wait for the lock `fn`
 * holds). A failure of `fn` releases the lock and reaches the caller.
 */
export function withTaskQueue<T>(taskId: string, fn: (ops: QueueOps) => Promise<T>): Promise<T> {
  const prev = locks.get(taskId) ?? Promise.resolve();
  const result = prev.then(() => fn(queueOps(taskId)));
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  locks.set(taskId, tail);
  void tail.then(() => {
    // Only the latest holder clears the entry, so the map is empty when idle.
    if (locks.get(taskId) === tail) locks.delete(taskId);
  });
  return result;
}

// ---------------------------------------------------------------------------
// The operations (unlocked: they are what runs inside the lock)
// ---------------------------------------------------------------------------

export interface ClaimOptions {
  /** Only a message from one of these sources is claimed (the first of them in
   *  queue order). Default: any. */
  sources?: readonly QueuedInputSource[];
}

export interface MoveToTrayOptions {
  /** True while a host or a live run may still read the queue: only the
   *  `queued` and `uncertain` messages move, by explicit id, and a `sending`
   *  one stays. False once nothing can deliver them (the host is stopped, the
   *  run is over): everything not delivered moves, in queue order. */
  hostMayRead: boolean;
}

export interface QueueOps {
  /** Save a message as `queued`. Null when the task is gone. `at: "front"` is
   *  for a swap hold only (the hidden clean-retry remainder); every other
   *  message goes behind the ones waiting. An id that was already saved for the
   *  task returns the stored row. */
  enqueue(input: EnqueueInput): Promise<QueuedInput | null>;
  /** The next `queued` message in queue order (of `opts.sources`), moved to
   *  `sending` for `runId`. Null when none is waiting. */
  claimForRun(runId: string | null, opts?: ClaimOptions): Promise<QueuedInput | null>;
  /** Insert a run for a message and move it to `sending`, in one op (P20). */
  startRunForMessage(messageId: string, write: RunStartWrite): Promise<StartWithMessageResult>;
  /** sending or uncertain to `delivered`. Null when the message is not this task's or the move is not allowed. */
  markDelivered(id: string, runId?: string | null): Promise<QueuedInput | null>;
  /** sending to `uncertain`. Throws for a Claude message (P10): its `agentKind` is required for that check. */
  markUncertain(id: string, agentKind: string | null): Promise<QueuedInput | null>;
  /** sending or uncertain back to `queued`, keeping its place (or ahead of every waiting message with `front`). */
  requeue(id: string, opts?: { front?: boolean }): Promise<QueuedInput | null>;
  /** The "May not have been delivered" row's Send again: uncertain to `queued`, in its place. Null for any other state. */
  sendAgain(id: string): Promise<QueuedInput | null>;
  /** The row's Dismiss: an `uncertain` message is removed. False for any other state. */
  dismiss(id: string): Promise<boolean>;
  /** Take back a `queued` message (the user removed it from the queue). False for any other state. */
  removeQueued(id: string): Promise<boolean>;
  /** Put what is waiting in the backlog tray (Stop, archive, a failed start). Returns the ids moved. */
  moveToTray(opts: MoveToTrayOptions): Promise<string[]>;
  /** Delete the task's rows (a delete): all of them, or those in `states`. Returns the count. */
  clearQueue(opts?: { states?: QueuedInputState[] }): Promise<number>;
  /** The task's messages, delivered ones left out, in queue order. */
  list(): Promise<QueuedInput[]>;
  /** Put the `queued` messages named in `ids` in that order, in the slots they hold. */
  reorder(ids: string[]): Promise<QueuedInput[]>;
}

/** The row, when it exists and belongs to `taskId`. One owner per task: an id of another task's message is not this queue's. */
async function ownRow(taskId: string, id: string): Promise<QueuedInput | null> {
  const row = await queuedInputs.get(id);
  return row && row.taskId === taskId ? row : null;
}

function queueOps(taskId: string): QueueOps {
  return {
    async enqueue(input) {
      if (input.taskId !== taskId) throw new Error("queuedInputs.enqueue: the message belongs to another task's queue");
      if (input.at === "front" && input.source !== "swap-hold") {
        throw new Error(`queuedInputs.enqueue: only a swap hold goes ahead of the queue, not ${input.source}`);
      }
      return queuedInputs.enqueue(input);
    },

    async claimForRun(runId, opts) {
      const sources = opts?.sources;
      if (!sources) return queuedInputs.claimNext(taskId, runId);
      const next = (await queuedInputs.list(taskId)).find((r) => r.state === "queued" && sources.includes(r.source));
      if (!next) return null;
      return queuedInputs.markSending(next.id, runId);
    },

    async startRunForMessage(messageId, write) {
      if (write.taskId !== taskId) return { started: false, reason: "wrong-task" };
      return queuedInputs.startRunWithMessage({ messageId, write });
    },

    async markDelivered(id, runId) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.markDelivered(id, runId);
    },

    async markUncertain(id, agentKind) {
      // P10: for Claude the transcript decides, and the same id is safe to send again.
      if (agentKind === CLAUDE_AGENT_KIND) throw new Error("a Claude message is never marked uncertain (P10)");
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.markUncertain(id);
    },

    async requeue(id, opts) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.requeue(id, opts);
    },

    async sendAgain(id) {
      const row = await ownRow(taskId, id);
      if (!row || row.state !== "uncertain") return null;
      return queuedInputs.requeue(id);
    },

    async dismiss(id) {
      const row = await ownRow(taskId, id);
      if (!row || row.state !== "uncertain") return false;
      return queuedInputs.remove(id);
    },

    async removeQueued(id) {
      const row = await ownRow(taskId, id);
      if (!row || row.state !== "queued") return false;
      return queuedInputs.remove(id);
    },

    async moveToTray(opts) {
      if (!opts.hostMayRead) return (await queuedInputs.moveToBacklog(taskId)).moved;
      const ids = (await queuedInputs.list(taskId)).filter((r) => r.state === "queued" || r.state === "uncertain").map((r) => r.id);
      if (ids.length === 0) return [];
      return (await queuedInputs.moveToBacklog(taskId, ids)).moved;
    },

    clearQueue(opts) {
      return queuedInputs.deleteForTask(taskId, opts);
    },

    list() {
      return queuedInputs.list(taskId);
    },

    reorder(ids) {
      return queuedInputs.reorder(taskId, ids);
    },
  };
}

// ---------------------------------------------------------------------------
// The calls the rest of the core makes (each takes the task's lock)
// ---------------------------------------------------------------------------

/** Save a user message. Null when the task is gone. */
export function enqueueMessage(input: EnqueueInput): Promise<QueuedInput | null> {
  return withTaskQueue(input.taskId, (q) => q.enqueue(input));
}

/** Move the next waiting message of `taskId` to `sending` for `runId`. */
export function claimForRun(taskId: string, runId: string | null, opts?: ClaimOptions): Promise<QueuedInput | null> {
  return withTaskQueue(taskId, (q) => q.claimForRun(runId, opts));
}

/** Start a run for a message: the run row and the message's move to `sending` are one write. */
export function startRunForMessage(messageId: string, write: RunStartWrite): Promise<StartWithMessageResult> {
  return withTaskQueue(write.taskId, (q) => q.startRunForMessage(messageId, write));
}

async function byMessage<T>(id: string, none: T, fn: (q: QueueOps, row: QueuedInput) => Promise<T>): Promise<T> {
  const row = await queuedInputs.get(id);
  if (!row) return none;
  // The row's task never changes, so the lock taken from this read is the right one.
  return withTaskQueue(row.taskId, (q) => fn(q, row));
}

/** The agent has the message. */
export function markDelivered(id: string, runId?: string | null): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.markDelivered(id, runId));
}

/** The agent may or may not have the message. Throws for a Claude one (P10). */
export function markUncertain(id: string, agentKind: string | null): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.markUncertain(id, agentKind));
}

/** Back to `queued` (the run that held it ended, or the launch failed before it was read). */
export function requeue(id: string, opts?: { front?: boolean }): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.requeue(id, opts));
}

/** Send again, from the "May not have been delivered" row. The caller then drains the queue. */
export function sendAgain(id: string): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.sendAgain(id));
}

/** Dismiss, from the "May not have been delivered" row. */
export function dismiss(id: string): Promise<boolean> {
  return byMessage<boolean>(id, false, (q) => q.dismiss(id));
}

/** Remove a message that is still waiting. */
export function removeQueued(id: string): Promise<boolean> {
  return byMessage<boolean>(id, false, (q) => q.removeQueued(id));
}

/** Stop, archive, a failed start: put what is waiting in the task's tray. Returns the ids moved. */
export function moveToTray(taskId: string, opts: MoveToTrayOptions): Promise<string[]> {
  return withTaskQueue(taskId, (q) => q.moveToTray(opts));
}

/** A delete: remove the task's rows. */
export function clearQueue(taskId: string, opts?: { states?: QueuedInputState[] }): Promise<number> {
  return withTaskQueue(taskId, (q) => q.clearQueue(opts));
}

/** The task's messages in queue order (delivered ones left out). */
export function listForTask(taskId: string): Promise<QueuedInput[]> {
  return withTaskQueue(taskId, (q) => q.list());
}

/** Reorder the waiting messages. */
export function reorderQueue(taskId: string, ids: string[]): Promise<QueuedInput[]> {
  return withTaskQueue(taskId, (q) => q.reorder(ids));
}

// ---------------------------------------------------------------------------
// After a crash
// ---------------------------------------------------------------------------

/** What boot knows about one `sending` message. */
export interface BootSweepFacts {
  /** The agent kind of the message's harness, or null when it can't be told. */
  agentKind: string | null;
  /** 3.3 row 6 starts this message's run again (host dead, nothing logged for it). */
  startsAgain: boolean;
  /** A host that is alive or unknown still serves the run (rows 4 and 5): replay decides. */
  hostServes: boolean;
}

export interface BootSweepPolicy {
  /** The facts for one `sending` message. A throw leaves that message `sending`. */
  facts(row: QueuedInput): BootSweepFacts | Promise<BootSweepFacts>;
}

/**
 * The rule, pure: `uncertain` only where the message may have been lost and
 * nothing will settle it. Never for Claude (P10), never while a live or unknown
 * host serves the run, never where row 6 starts the run again, and never when
 * the kind can't be told (a Claude message must not be guessed at).
 */
export function decideBootSweep(facts: BootSweepFacts): "keep" | "uncertain" {
  if (facts.agentKind === null || facts.agentKind === CLAUDE_AGENT_KIND) return "keep";
  if (facts.hostServes || facts.startsAgain) return "keep";
  return "uncertain";
}

export interface BootSweepResult {
  /** Messages that became `uncertain`. */
  uncertain: string[];
  /** `sending` messages left as they were. */
  kept: string[];
  /** Messages whose facts could not be read; left `sending`. */
  failed: Array<{ id: string; error: string }>;
}

/**
 * After a crash: every `sending` message becomes `uncertain` or stays, by
 * `decideBootSweep` over the facts `policy` gives. Runs through each task's
 * lock, so a message a launch is moving at the same moment is not overwritten
 * (the op is a compare-and-set on `sending` as well).
 */
export async function bootSweep(policy: BootSweepPolicy): Promise<BootSweepResult> {
  const result: BootSweepResult = { uncertain: [], kept: [], failed: [] };
  const sending = await queuedInputs.listByState(["sending"]);
  const byTask = new Map<string, QueuedInput[]>();
  for (const row of sending) {
    const list = byTask.get(row.taskId) ?? [];
    list.push(row);
    byTask.set(row.taskId, list);
  }
  for (const [taskId, rows] of byTask) {
    await withTaskQueue(taskId, async () => {
      const mark: string[] = [];
      for (const row of rows) {
        try {
          const verdict = decideBootSweep(await policy.facts(row));
          if (verdict === "uncertain") mark.push(row.id);
          else result.kept.push(row.id);
        } catch (err) {
          result.failed.push({ id: row.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (mark.length === 0) return;
      const swept = await queuedInputs.sweepAfterCrash({ markUncertain: mark });
      for (const id of mark) (swept.uncertain.includes(id) ? result.uncertain : result.kept).push(id);
    });
  }
  return result;
}
