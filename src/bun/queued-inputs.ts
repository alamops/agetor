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
//                                                                       codex, copilot, cursor and rovo keep
//                                                                       `raw` (what the tray gets) apart from
//                                                                       `expanded` (what the turn runs).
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
//   heldAfterQueueTaskIds (held during a turn-end       swap-hold       The messages are held (and saved) as
//   account move)                                                       `swap-hold`: whether they must wait behind
//                                                                       the turn's own queue is decided later, by
//                                                                       `finishSwitchNow(behindQueue)`, and no op
//                                                                       changes `source` afterwards. So T61 does
//                                                                       not write `behind-queue` for them: at the
//                                                                       turn end it first drains the turn's queue
//                                                                       (`claimForRun(..., {sources: ["turn",
//                                                                       "steer"]})`), then the held ones
//                                                                       (`{sources: ["swap-hold"]}`). They are
//                                                                       saved after everything the turn had
//                                                                       queued (no message of the task is
//                                                                       queued during the hold), so position order
//                                                                       alone also keeps them last. `behind-queue`
//                                                                       stays in the column's value set for a
//                                                                       caller that knows at save time.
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

import { AsyncLocalStorage } from "node:async_hooks";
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

/** The task ids whose lock the running code holds (per async call chain), to refuse a re-entrant call instead of deadlocking. */
const held = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Run `fn` when no other holder of `taskId`'s queue lock is running. The lock
 * is not re-entrant: inside `fn`, use the `QueueOps` it is given, never the
 * top-level functions of this module. A call for the same task from inside
 * `fn` (or anything it awaits) THROWS, because waiting for the lock `fn`
 * holds would never end. A failure of `fn` releases the lock and reaches the
 * caller.
 */
export function withTaskQueue<T>(taskId: string, fn: (ops: QueueOps) => Promise<T>): Promise<T> {
  const already = held.getStore();
  if (already?.has(taskId)) {
    return Promise.reject(new Error(`queuedInputs: re-entrant use of task ${taskId}'s queue lock; use the ops the lock holder was given`));
  }
  const mine: ReadonlySet<string> = new Set([...(already ?? []), taskId]);
  const prev = locks.get(taskId) ?? Promise.resolve();
  const result = prev.then(() => held.run(mine, () => fn(queueOps(taskId))));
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

/** How many times `claimForRun` re-reads the queue when a row it picked was moved by someone else first. */
const CLAIM_TRIES = 8;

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
  /** Only these messages may move (with `hostMayRead`'s rule for their
   *  state): for a caller that settles one run's messages while the task may
   *  already have newer ones that are not its to move. */
  only?: readonly string[];
}

export interface QueueOps {
  /** Save a message as `queued`. Null when the task is gone. `at: "front"` is
   *  for a swap hold (the hidden clean-retry remainder) and a steer handed back
   *  unread by a Stop; every other message goes behind the ones waiting. An id that was already saved for the
   *  task returns the stored row. */
  enqueue(input: EnqueueInput): Promise<QueuedInput | null>;
  /** The next `queued` message in queue order (of `opts.sources`), moved to
   *  `sending` for `runId`. Null when none is waiting. */
  claimForRun(runId: string | null, opts?: ClaimOptions): Promise<QueuedInput | null>;
  /** Insert a run for a message and move it to `sending`, in one op (P20). */
  startRunForMessage(messageId: string, write: RunStartWrite): Promise<StartWithMessageResult>;
  /** sending or uncertain to `delivered`. Null when the message is not this task's or the move is not allowed. */
  markDelivered(id: string, runId?: string | null): Promise<QueuedInput | null>;
  /** The message goes to `sending` for `runId` (a run starts again with it: the launch count goes up). Null when it is not this task's. */
  markSending(id: string, runId: string): Promise<QueuedInput | null>;
  /**
   * Save a message and hand it to `runId` as `sending` in ONE hold of the lock, from `queued` only: a steer is saved before it is sent
   * (P20), and no pump may take the row between the two writes (it would start the same message as a turn of its own while the
   * agent also gets it as a steer). Null when the task is gone or the message was not moved.
   */
  enqueueSending(input: EnqueueInput, runId: string): Promise<QueuedInput | null>;
  /** A waiting message's `user` bubble is on `runId`: the turn that starts from it writes none (S42). Null unless it is still `queued`. */
  noteEcho(id: string, runId: string): Promise<QueuedInput | null>;
  /** sending to `uncertain`. Throws unless `agentKind` is a KNOWN agent kind other than Claude (P10): a Claude message, or one whose kind can't be told, is never marked. */
  markUncertain(id: string, agentKind: string | null): Promise<QueuedInput | null>;
  /** sending or uncertain back to `queued`, keeping its place (or ahead of every waiting message with `front`). `keepEcho`: the
   *  bubble it already has on the run it steered stays its echo (a steer the turn did not take). */
  requeue(id: string, opts?: { front?: boolean; keepEcho?: boolean }): Promise<QueuedInput | null>;
  /** The "May not have been delivered" row's Send again: uncertain to `queued`, in its place. Null for any other state. */
  sendAgain(id: string): Promise<QueuedInput | null>;
  /** The row's Dismiss: an `uncertain` message is removed. False for any other state. */
  dismiss(id: string): Promise<boolean>;
  /** A Stop ended run `runId` before the agent could read the message its launch delivered: back to `queued`. Null unless it was delivered by that run. */
  revokeDelivery(id: string, runId: string): Promise<QueuedInput | null>;
  /** Take back a `queued` message (the user removed it from the queue). False for any other state. */
  removeQueued(id: string): Promise<boolean>;
  /** Put what is waiting in the backlog tray (Stop, archive, a failed start). Returns the ids moved. */
  moveToTray(opts: MoveToTrayOptions): Promise<string[]>;
  /** Put the messages named in `ids` in the tray whatever their state (not delivered ones): for a caller that holds the lock across a requeue and this move, so no pump claims the message between the two. Returns the ids moved. */
  moveIdsToTray(ids: string[]): Promise<string[]>;
  /** Put the `queued` messages from `sources` (default: every source) in the tray and return them, in queue order. Nothing else moves. */
  moveWaitingToTray(sources?: readonly QueuedInputSource[]): Promise<QueuedInput[]>;
  /** A window that held messages closed: the task's `swap-hold` messages become ordinary `turn` messages. Returns the ids released. */
  releaseHold(): Promise<string[]>;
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
      if (input.at === "front" && input.source !== "swap-hold" && input.source !== "steer") {
        throw new Error(`queuedInputs.enqueue: only a swap hold or a steer handed back goes ahead of the queue, not ${input.source}`);
      }
      return queuedInputs.enqueue(input);
    },

    async claimForRun(runId, opts) {
      const sources = opts?.sources;
      if (!sources) return queuedInputs.claimNext(taskId, runId);
      // Compare-and-set: the move is made only from `queued`, in the one op, so a row that something else moved between
      // the list and this write (a direct `requeue`/`markSending` outside the lock) is not claimed twice, its launch
      // count is not bumped by a `sending` -> `sending` retry, and the next waiting one is tried instead.
      for (let tries = 0; tries < CLAIM_TRIES; tries++) {
        const next = (await queuedInputs.list(taskId)).find((r) => r.state === "queued" && sources.includes(r.source));
        if (!next) return null;
        const claimed = await queuedInputs.setState(next.id, "sending", { runId, from: ["queued"] });
        if (claimed) return claimed;
      }
      return null;
    },

    async startRunForMessage(messageId, write) {
      if (write.taskId !== taskId) return { started: false, reason: "wrong-task" };
      return queuedInputs.startRunWithMessage({ messageId, write });
    },

    async markDelivered(id, runId) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.markDelivered(id, runId);
    },

    async markSending(id, runId) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.markSending(id, runId);
    },

    async enqueueSending(input, runId) {
      if (input.taskId !== taskId) throw new Error("queuedInputs.enqueueSending: the message belongs to another task's queue");
      const row = await queuedInputs.enqueue(input);
      if (!row) return null;
      // Compare-and-set from `queued`: a row that is already `sending` was taken by someone else and is not ours to send.
      return queuedInputs.setState(row.id, "sending", { runId, from: ["queued"] });
    },

    async noteEcho(id, runId) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.noteEcho(id, runId);
    },

    async markUncertain(id, agentKind) {
      // P10: for Claude the transcript decides, and the same id is safe to send again.
      if (agentKind === null || agentKind === "") throw new Error("a message whose agent kind is unknown is never marked uncertain (P10)");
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

    async revokeDelivery(id, runId) {
      if (!(await ownRow(taskId, id))) return null;
      return queuedInputs.revokeDelivery(id, runId);
    },

    async removeQueued(id) {
      const row = await ownRow(taskId, id);
      if (!row || row.state !== "queued") return false;
      return queuedInputs.remove(id);
    },

    async moveToTray(opts) {
      const only = opts.only ? new Set(opts.only) : null;
      if (!opts.hostMayRead && !only) return (await queuedInputs.moveToBacklog(taskId)).moved;
      const ids = (await queuedInputs.list(taskId))
        .filter((r) => (!only || only.has(r.id)) && (!opts.hostMayRead || r.state === "queued" || r.state === "uncertain"))
        .map((r) => r.id);
      if (ids.length === 0) return [];
      return (await queuedInputs.moveToBacklog(taskId, ids)).moved;
    },

    async moveIdsToTray(ids) {
      if (ids.length === 0) return [];
      return (await queuedInputs.moveToBacklog(taskId, ids)).moved;
    },

    async moveWaitingToTray(sources) {
      const rows = (await queuedInputs.list(taskId)).filter((r) => r.state === "queued" && (!sources || sources.includes(r.source)));
      if (rows.length === 0) return [];
      const moved = new Set((await queuedInputs.moveToBacklog(taskId, rows.map((r) => r.id))).moved);
      return rows.filter((r) => moved.has(r.id));
    },

    releaseHold() {
      return queuedInputs.releaseHold(taskId);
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

/** A run starts (again) with the message: it is `sending` for `runId`. Null when there is no such message. */
export function markSending(id: string, runId: string): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.markSending(id, runId));
}

/** Save a message that joins a live turn as a steer and hand it to `runId` as `sending`, as one step of the task's lock (see `QueueOps.enqueueSending`). */
export function enqueueSending(input: EnqueueInput, runId: string): Promise<QueuedInput | null> {
  return withTaskQueue(input.taskId, (q) => q.enqueueSending(input, runId));
}

/**
 * Save a follow-up typed behind a running turn together with the run its `user` bubble goes on, as one step of the task's lock:
 * a pump that took the row between the two writes would start the turn from it with no echo recorded, and the turn would write
 * the bubble again (S42).
 */
export function enqueueEchoed(input: EnqueueInput, runId: string): Promise<QueuedInput | null> {
  return withTaskQueue(input.taskId, async (q) => {
    const row = await q.enqueue(input);
    if (!row) return null;
    return (await q.noteEcho(row.id, runId)) ?? row;
  });
}

/** The `user` bubble of a waiting message was written on `runId`: its turn writes no second one. */
export function noteEcho(id: string, runId: string): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.noteEcho(id, runId));
}

/** The agent may or may not have the message. Throws for a Claude one and for an unknown kind (P10). */
export function markUncertain(id: string, agentKind: string | null): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.markUncertain(id, agentKind));
}

/** Back to `queued` (the run that held it ended, or the launch failed before it was read). */
export function requeue(id: string, opts?: { front?: boolean; keepEcho?: boolean }): Promise<QueuedInput | null> {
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

/** The agent of run `runId` was stopped before it could read its launch message (a Stop that landed in the spawn window): the message waits again. */
export function revokeDelivery(id: string, runId: string): Promise<QueuedInput | null> {
  return byMessage<QueuedInput | null>(id, null, (q) => q.revokeDelivery(id, runId));
}

/** Remove a message that is still waiting. */
export function removeQueued(id: string): Promise<boolean> {
  return byMessage<boolean>(id, false, (q) => q.removeQueued(id));
}

/** Stop, archive, a failed start: put what is waiting in the task's tray. Returns the ids moved. */
export function moveToTray(taskId: string, opts: MoveToTrayOptions): Promise<string[]> {
  return withTaskQueue(taskId, (q) => q.moveToTray(opts));
}

/** The `queued` messages of `taskId` from `sources` go to its tray (a Stop that discards the queue, an archive, a failed start). Returns the messages moved, in queue order. */
export function moveWaitingToTray(taskId: string, sources?: readonly QueuedInputSource[]): Promise<QueuedInput[]> {
  return withTaskQueue(taskId, (q) => q.moveWaitingToTray(sources));
}

/** The window that held messages for `taskId` closed with a live successor: they are ordinary queued messages now. Returns the ids released. */
export function releaseHold(taskId: string): Promise<string[]> {
  return withTaskQueue(taskId, (q) => q.releaseHold());
}

/** A delete: remove the task's rows. */
export function clearQueue(taskId: string, opts?: { states?: QueuedInputState[] }): Promise<number> {
  return withTaskQueue(taskId, (q) => q.clearQueue(opts));
}

/** The messages waiting for the task's next turn: `queued`, from a turn or a steer handed back, in queue order. A swap hold waits for its window to close, a launch message for its run. */
export async function waitingTurns(taskId: string): Promise<QueuedInput[]> {
  return (await queuedInputs.list(taskId)).filter((r) => r.state === "queued" && (r.source === "turn" || r.source === "steer"));
}

/** Whether something the task was sent still has a turn coming: a message that waits for it, or one that was meant to join a turn and may be handed back. */
export async function hasTurnToCome(taskId: string): Promise<boolean> {
  return (await queuedInputs.list(taskId)).some((r) => (r.state === "queued" && (r.source === "turn" || r.source === "steer")) || (r.state === "sending" && r.source === "steer"));
}

/** The task's messages in queue order (delivered ones left out). */
export function listForTask(taskId: string): Promise<QueuedInput[]> {
  return withTaskQueue(taskId, (q) => q.list());
}

/**
 * Every message the task ever queued, delivered ones included: the ids of the messages that are ours. A plain read, so
 * it takes no queue turn (`listForTask` leaves the delivered rows out, and those are the ones a transcript re-read finds).
 */
export function listAllForTask(taskId: string): Promise<QueuedInput[]> {
  return queuedInputs.list(taskId, { includeDelivered: true });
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
  /** A host that is alive or unknown still serves the run (rows 4 and 5): replay decides. For Claude: the echoed run is still `running` or registered. */
  hostServes: boolean;
}

export interface BootSweepPolicy {
  /** The facts for one `sending` message. A throw leaves that message `sending`. */
  facts(row: QueuedInput): BootSweepFacts | Promise<BootSweepFacts>;
}

/**
 * The rule, pure, for a message found `sending` after a crash:
 *  - `keep`: one a live or unknown host still serves (for Claude: its echoed run is still running or registered),
 *    one §3.3 row 6 starts again.
 *  - `orphan`: the kind can't be told (its harness row is gone), or it is Claude's and no run serves it any more
 *    (P10 keeps it from `uncertain`, so only the tray can settle it), so nothing can settle it and nothing may
 *    guess: it goes to the tray, where the user sees it.
 *  - `uncertain`: a known non-Claude agent, nothing serving it, not started again.
 */
export function decideBootSweep(facts: BootSweepFacts): "keep" | "uncertain" | "orphan" {
  // Claude's message is never `uncertain` (P10), but one no run serves any more (the run was orphaned: its task or
  // harness is gone, the restart was refused, the host did not boot) would stay `sending` for ever, a spinning row
  // with no action: it goes to the tray, where the user sees it (P19, P20).
  if (facts.agentKind === CLAUDE_AGENT_KIND) return facts.hostServes || facts.startsAgain ? "keep" : "orphan";
  if (facts.hostServes || facts.startsAgain) return "keep";
  if (facts.agentKind === null) return "orphan";
  return "uncertain";
}

export interface BootSweepResult {
  /** Messages that became `uncertain`. */
  uncertain: string[];
  /** Messages nothing can settle (an unknown kind; a Claude one no run serves any more), moved to the tray. */
  orphaned: string[];
  /** `sending` messages left as they were. */
  kept: string[];
  /** Messages whose facts could not be read; left `sending`. */
  failed: Array<{ id: string; error: string }>;
}

/**
 * After a crash: every `sending` message becomes `uncertain`, goes to the tray
 * or stays, by `decideBootSweep` over the facts `policy` gives. The facts are
 * read first, with no lock held (a host lookup can be slow); then each task's
 * changes are applied under its lock, and only to a message that is still
 * `sending` there, so one a launch moved in between is not overwritten.
 */
export async function bootSweep(policy: BootSweepPolicy): Promise<BootSweepResult> {
  const result: BootSweepResult = { uncertain: [], orphaned: [], kept: [], failed: [] };
  const verdicts = new Map<string, { row: QueuedInput; verdict: "keep" | "uncertain" | "orphan" }>();
  for (const row of await queuedInputs.listByState(["sending"])) {
    try {
      verdicts.set(row.id, { row, verdict: decideBootSweep(await policy.facts(row)) });
    } catch (err) {
      result.failed.push({ id: row.id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const byTask = new Map<string, Array<{ row: QueuedInput; verdict: "keep" | "uncertain" | "orphan" }>>();
  for (const v of verdicts.values()) {
    const list = byTask.get(v.row.taskId) ?? [];
    list.push(v);
    byTask.set(v.row.taskId, list);
  }
  for (const [taskId, entries] of byTask) {
    await withTaskQueue(taskId, async () => {
      const uncertain: string[] = [];
      const orphan: string[] = [];
      for (const { row, verdict } of entries) {
        // Still `sending` now? Anything else moved it while the facts were read.
        if ((await queuedInputs.get(row.id))?.state !== "sending") continue;
        if (verdict === "uncertain") uncertain.push(row.id);
        else if (verdict === "orphan") orphan.push(row.id);
        else result.kept.push(row.id);
      }
      if (uncertain.length > 0) result.uncertain.push(...(await queuedInputs.sweepAfterCrash({ markUncertain: uncertain })).uncertain);
      // Explicit ids: nothing can deliver these (their harness is gone).
      if (orphan.length > 0) result.orphaned.push(...(await queuedInputs.moveToBacklog(taskId, orphan)).moved);
    });
  }
  return result;
}
