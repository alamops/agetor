// The queued-inputs ops (docs/plans/agent-host-claude-sdk.md, P10, P20, 3.7).
//
// Every user message has a `queued_inputs` row (migration 101) before anything
// is launched, the first prompt included. THIS FILE IS THE ONLY WRITER OF
// `queued_inputs.state`: every change goes through `transition` below, which
// checks the transition table, so a message cannot skip a state or move twice
// by two code paths (plan 7.1, "A queued message changes state in one place").
//
//   queued ──markSending/claimNext/startWithMessage──▶ sending
//   sending ──markDelivered──▶ delivered      sending ──markUncertain──▶ uncertain
//   sending ──requeue──▶ queued               sending ──markSending──▶ sending (a retry)
//   uncertain ──markDelivered──▶ delivered    uncertain ──requeue──▶ queued
//   uncertain ──markSending──▶ sending
//   delivered: final (the row is pruned, newest DELIVERED_KEPT per task stay,
//   and those whose delivering run is still running), but for `revokeDelivery`
//
// The states mean: `queued` waiting for a turn; `sending` handed to a run with
// delivery not confirmed; `delivered` the agent got it; `uncertain` it may or
// may not have. `raw` is what the user typed (for a hidden continuation, the
// text without its wrapper), `expanded` is what is sent (`@` references
// expanded); the tray (`moveToBacklog`) takes `raw`.
//
// Every op runs whole inside the database worker in BEGIN IMMEDIATE. Args and
// results are plain data. `makeQueuedInputsApi` is the typed facade both
// `db.ts` (synchronous) and `db-async.ts` (Promises) expose.

import { randomUUID } from "node:crypto";
import type { ColumnId } from "../../../shared/types.ts";
import { defineOp, type OpCtx, type OpDef } from "./define.ts";
import { orchestratorOps, type RunStartWrite } from "./orchestrator-ops.ts";

export const QUEUED_INPUT_STATES = ["queued", "sending", "delivered", "uncertain"] as const;
export type QueuedInputState = (typeof QUEUED_INPUT_STATES)[number];

export const QUEUED_INPUT_SOURCES = ["launch", "turn", "swap-hold", "behind-queue", "steer"] as const;
export type QueuedInputSource = (typeof QUEUED_INPUT_SOURCES)[number];

/** How many `delivered` rows of one task are kept after a delivery. They only
 *  map a message to the run that echoed it; nothing reads older ones. */
export const DELIVERED_KEPT = 20;

export interface QueuedInput {
  id: string;
  taskId: string;
  /** The harness the message was queued for (null: not recorded). */
  harnessId: string | null;
  pos: number;
  state: QueuedInputState;
  source: QueuedInputSource;
  raw: string;
  expanded: string;
  hidden: boolean;
  /** Typed by the person in the desktop app or on the phone (migration 104). Only such a message is sent to Claude as
   *  the person's own (`origin: {kind: "human"}`); everything else is unattributed. */
  typed: boolean;
  /** Launches tried, stored before each launch. */
  attempts: number;
  /** The run whose transcript echoes the message. */
  echoedRunId: string | null;
  /** The run that confirmed delivery. */
  deliveredRunId: string | null;
  createdAt: number;
}

export interface EnqueueInput {
  /** The message id. For Claude it is also the SDK `uuid` (P10), so the caller
   *  may choose it; omitted, one is generated. Enqueuing an id that already
   *  exists for the same task returns the stored row unchanged. */
  id?: string;
  taskId: string;
  harnessId: string | null;
  source: QueuedInputSource;
  raw: string;
  /** Defaults to `raw`. */
  expanded?: string;
  hidden?: boolean;
  /** The person typed it in the app or on the phone (see `QueuedInput.typed`). Never set with `hidden`. */
  typed?: boolean;
  /** `end` (default): behind everything of the task. `front`: ahead of every
   *  message still waiting, for one handed back unread. */
  at?: "end" | "front";
}

type QueuedInputRow = {
  id: string;
  task_id: string;
  harness_id: string | null;
  pos: number;
  state: string;
  source: string;
  raw: string;
  expanded: string;
  hidden: number;
  typed: number;
  attempts: number;
  echoed_run_id: string | null;
  delivered_run_id: string | null;
  created_at: number;
};

const toQueuedInput = (r: QueuedInputRow): QueuedInput => ({
  id: r.id,
  taskId: r.task_id,
  harnessId: r.harness_id,
  pos: r.pos,
  state: r.state as QueuedInputState,
  source: r.source as QueuedInputSource,
  raw: r.raw,
  expanded: r.expanded,
  hidden: r.hidden === 1,
  typed: r.typed === 1,
  attempts: r.attempts,
  echoedRunId: r.echoed_run_id,
  deliveredRunId: r.delivered_run_id,
  createdAt: r.created_at,
});

/** The states a message may move to, by its current state. `sending` to
 *  `sending` is a retry (the attempt count goes up); every other same-state
 *  request is a no-op that returns the row. */
const TRANSITIONS: Record<QueuedInputState, readonly QueuedInputState[]> = {
  queued: ["sending"],
  sending: ["queued", "sending", "delivered", "uncertain"],
  uncertain: ["queued", "sending", "delivered"],
  delivered: [],
};

const ORDER = `ORDER BY pos, created_at, id`;

function readRow(ctx: OpCtx, id: string): QueuedInput | null {
  const row = ctx.conn.query<QueuedInputRow, [string]>(`SELECT * FROM queued_inputs WHERE id = ?`).get(id);
  return row ? toQueuedInput(row) : null;
}

function taskRows(ctx: OpCtx, taskId: string, includeDelivered: boolean): QueuedInput[] {
  const sql = includeDelivered
    ? `SELECT * FROM queued_inputs WHERE task_id = ? ${ORDER}`
    : `SELECT * FROM queued_inputs WHERE task_id = ? AND state != 'delivered' ${ORDER}`;
  return ctx.conn.query<QueuedInputRow, [string]>(sql).all(taskId).map(toQueuedInput);
}

/**
 * Keep the newest `DELIVERED_KEPT` delivered rows of a task, and every one whose delivering run is still `running`: a Claude
 * message is delivered as soon as its transcript line shows it read, and the Stop of that run may still hand it back
 * (`revokeDelivery`), which needs the row.
 */
function pruneDelivered(ctx: OpCtx, taskId: string): void {
  ctx.conn.run(
    `DELETE FROM queued_inputs
      WHERE task_id = ?1 AND state = 'delivered'
        AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.id = queued_inputs.delivered_run_id AND runs.status = 'running')
        AND id NOT IN (
          SELECT id FROM queued_inputs WHERE task_id = ?1 AND state = 'delivered'
           ORDER BY created_at DESC, id DESC LIMIT ?2)`,
    [taskId, DELIVERED_KEPT],
  );
}

interface TransitionOptions {
  /** Compare-and-set: the row must be in one of these states. */
  from?: readonly QueuedInputState[];
  /** `sending`: the run that echoes the message (undefined keeps it, null
   *  clears it). `delivered`: the run that confirmed it (default: the echoing
   *  run). */
  runId?: string | null;
  /** `queued`: put the row ahead of every message still waiting. */
  front?: boolean;
  /** `queued`: keep `echoedRunId`. A steer the turn did not take is handed back to the queue with its bubble already
   *  written on the run it steered, so the turn that sends it must not write a second one. */
  keepEcho?: boolean;
}

/**
 * THE state change. Returns the row after the change, the row itself when it
 * is already in `to` (a repeat), or null when there is no such row, `from`
 * does not hold, or the table does not allow the move.
 */
function transition(ctx: OpCtx, id: string, to: QueuedInputState, opts: TransitionOptions = {}): QueuedInput | null {
  const row = readRow(ctx, id);
  if (!row) return null;
  if (opts.from && !opts.from.includes(row.state)) return null;
  if (row.state === to && to !== "sending") return row;
  if (!TRANSITIONS[row.state].includes(to)) return null;
  switch (to) {
    case "sending":
      // The count is stored before the launch (3.3 row 6). A new send has no
      // delivering run yet.
      ctx.conn.run(
        `UPDATE queued_inputs SET state = 'sending', attempts = attempts + 1, delivered_run_id = NULL,
                echoed_run_id = CASE WHEN ?2 = 1 THEN ?3 ELSE echoed_run_id END
          WHERE id = ?1`,
        [id, opts.runId !== undefined ? 1 : 0, opts.runId ?? null],
      );
      break;
    case "delivered":
      ctx.conn.run(
        `UPDATE queued_inputs SET state = 'delivered', delivered_run_id = ?2 WHERE id = ?1`,
        [id, opts.runId ?? row.echoedRunId],
      );
      break;
    case "uncertain":
      ctx.conn.run(`UPDATE queued_inputs SET state = 'uncertain' WHERE id = ?1`, [id]);
      break;
    case "queued": {
      const pos = opts.front
        ? ctx.conn.query<{ p: number | null }, [string]>(
            `SELECT MIN(pos) - 1 AS p FROM queued_inputs WHERE task_id = ? AND state != 'delivered'`,
          ).get(row.taskId)?.p ?? row.pos
        : row.pos;
      ctx.conn.run(
        `UPDATE queued_inputs SET state = 'queued', echoed_run_id = CASE WHEN ?3 = 1 THEN echoed_run_id ELSE NULL END,
                delivered_run_id = NULL, pos = ?2
          WHERE id = ?1`,
        [id, pos, opts.keepEcho ? 1 : 0],
      );
      break;
    }
  }
  // Read before the prune: it keeps the newest DELIVERED_KEPT rows by creation
  // time, so a message created long ago and delivered just now can be pruned
  // at once, and the caller still gets the row that was delivered.
  const after = readRow(ctx, id);
  if (to === "delivered") pruneDelivered(ctx, row.taskId);
  return after;
}

function assertStates(states: readonly string[]): QueuedInputState[] {
  for (const s of states) {
    if (!(QUEUED_INPUT_STATES as readonly string[]).includes(s)) throw new Error(`queuedInputs: unknown state ${JSON.stringify(s)}`);
  }
  return [...states] as QueuedInputState[];
}

/** What `runs.startWithMessage` answers. */
export type StartWithMessageResult =
  | { started: true; /** The column the task had before. */ prev: ColumnId | null; /** The message's launch count, stored. */ attempts: number }
  | { started: false; reason: "no-message" | "wrong-task" | "not-startable" };

export const queuedInputOps = {
  /**
   * Save a message as `queued`. Returns null when the task is gone, the stored
   * row when this id was already enqueued for the task, and throws when the id
   * belongs to another task.
   */
  "queuedInputs.enqueue": defineOp({
    tx: true,
    run: (ctx, input: EnqueueInput): QueuedInput | null => {
      if (!(QUEUED_INPUT_SOURCES as readonly string[]).includes(input.source)) {
        throw new Error(`queuedInputs.enqueue: unknown source ${JSON.stringify(input.source)}`);
      }
      const id = input.id ?? randomUUID();
      const existing = readRow(ctx, id);
      if (existing) {
        if (existing.taskId !== input.taskId) throw new Error(`queuedInputs.enqueue: id ${id} belongs to another task`);
        return existing;
      }
      const task = ctx.conn.query<{ n: number }, [string]>(`SELECT 1 AS n FROM tasks WHERE id = ?`).get(input.taskId);
      if (!task) return null;
      const pos = input.at === "front"
        ? ctx.conn.query<{ p: number | null }, [string]>(
            `SELECT MIN(pos) - 1 AS p FROM queued_inputs WHERE task_id = ? AND state != 'delivered'`,
          ).get(input.taskId)?.p ?? 0
        : (ctx.conn.query<{ p: number | null }, [string]>(
            `SELECT MAX(pos) + 1 AS p FROM queued_inputs WHERE task_id = ?`,
          ).get(input.taskId)?.p ?? 0);
      ctx.conn.run(
        `INSERT INTO queued_inputs (id, task_id, harness_id, pos, state, source, raw, expanded, hidden, typed, attempts, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, 0, ?)`,
        [id, input.taskId, input.harnessId, pos, input.source, input.raw, input.expanded ?? input.raw, input.hidden ? 1 : 0, input.typed && !input.hidden ? 1 : 0, Date.now()],
      );
      return readRow(ctx, id);
    },
  }),

  /** One message, or null. */
  "queuedInputs.get": defineOp({
    tx: false,
    run: (ctx, id: string): QueuedInput | null => readRow(ctx, id),
  }),

  /** A task's messages in queue order. `delivered` rows are left out unless
   *  `includeDelivered` is set. */
  "queuedInputs.list": defineOp({
    tx: false,
    run: (ctx, taskId: string, opts?: { includeDelivered?: boolean }): QueuedInput[] =>
      taskRows(ctx, taskId, opts?.includeDelivered === true),
  }),

  /** Every message in one of `states`, across tasks, oldest first: what boot
   *  walks for `sending` and `uncertain` rows. */
  "queuedInputs.listByState": defineOp({
    tx: false,
    run: (ctx, states: QueuedInputState[]): QueuedInput[] => {
      const wanted = assertStates(states);
      if (wanted.length === 0) return [];
      return ctx.conn
        .query<QueuedInputRow, string[]>(
          `SELECT * FROM queued_inputs WHERE state IN (${wanted.map(() => "?").join(", ")}) ORDER BY created_at, id`,
        )
        .all(...wanted)
        .map(toQueuedInput);
    },
  }),

  /**
   * Move a message to `to` if the transition table allows it (see the file
   * header). `opts.from` makes it a compare-and-set. Returns the row after the
   * change, or null: no such row, `from` did not hold, or the move is not
   * allowed. The named moves below are this with the options fixed.
   */
  "queuedInputs.setState": defineOp({
    tx: true,
    run: (ctx, id: string, to: QueuedInputState, opts?: TransitionOptions): QueuedInput | null =>
      transition(ctx, id, assertStates([to])[0]!, opts),
  }),

  /** queued, uncertain or sending to `sending`: attempts + 1, `echoedRunId`
   *  set when given, `deliveredRunId` cleared. */
  "queuedInputs.markSending": defineOp({
    tx: true,
    run: (ctx, id: string, runId?: string | null): QueuedInput | null => transition(ctx, id, "sending", { runId }),
  }),

  /** The first `queued` message of a task, in queue order, moved to `sending`
   *  as `markSending` does. Null when none is waiting. */
  "queuedInputs.claimNext": defineOp({
    tx: true,
    run: (ctx, taskId: string, runId?: string | null): QueuedInput | null => {
      const next = ctx.conn
        .query<{ id: string }, [string]>(`SELECT id FROM queued_inputs WHERE task_id = ? AND state = 'queued' ${ORDER} LIMIT 1`)
        .get(taskId);
      return next ? transition(ctx, next.id, "sending", { runId, from: ["queued"] }) : null;
    },
  }),

  /**
   * A `queued` message whose `user` bubble was written on `runId` (a follow-up typed behind a running turn) records that
   * run as its echo, without leaving `queued`, so the turn that later starts from it writes no second bubble (S42).
   * Null unless the message is still `queued`.
   */
  "queuedInputs.noteEcho": defineOp({
    tx: true,
    run: (ctx, id: string, runId: string): QueuedInput | null => {
      const row = readRow(ctx, id);
      if (!row || row.state !== "queued") return null;
      ctx.conn.run(`UPDATE queued_inputs SET echoed_run_id = ?2 WHERE id = ?1`, [id, runId]);
      return readRow(ctx, id);
    },
  }),

  /** sending or uncertain to `delivered`; `runId` (default: the echoing run)
   *  is recorded as the run that confirmed it. */
  "queuedInputs.markDelivered": defineOp({
    tx: true,
    run: (ctx, id: string, runId?: string | null): QueuedInput | null => transition(ctx, id, "delivered", { runId }),
  }),

  /** sending to `uncertain`: the agent may or may not have the message. */
  "queuedInputs.markUncertain": defineOp({
    tx: true,
    run: (ctx, id: string): QueuedInput | null => transition(ctx, id, "uncertain"),
  }),

  /** sending or uncertain back to `queued`, run ids cleared, the launch count
   *  kept. `front` puts it ahead of every message still waiting. */
  "queuedInputs.requeue": defineOp({
    tx: true,
    run: (ctx, id: string, opts?: { front?: boolean; keepEcho?: boolean }): QueuedInput | null =>
      transition(ctx, id, "queued", { front: opts?.front === true, keepEcho: opts?.keepEcho === true }),
  }),

  /**
   * After a crash: the `sending` rows named in `markUncertain` become
   * `uncertain`. Nothing else is touched: a `sending` row that is not named
   * (Claude's, which are never marked, P10; a row whose run 3.3 row 6 starts
   * again; one a live host still serves) keeps its state, so a caller that
   * forgets a row cannot corrupt an in-flight message. The policy belongs to
   * the caller; this op only applies it. A named id that is not `sending`
   * (missing, or already moved) is skipped. Returns the ids it changed.
   */
  "queuedInputs.sweepAfterCrash": defineOp({
    tx: true,
    run: (ctx, opts: { markUncertain: string[] }): { uncertain: string[] } => {
      const uncertain: string[] = [];
      for (const id of new Set(opts.markUncertain)) {
        if (transition(ctx, id, "uncertain", { from: ["sending"] })) uncertain.push(id);
      }
      return { uncertain };
    },
  }),

  /**
   * A Stop ended the run `runId` before it registered, and the agent was stopped before it could read the message it was
   * launched with: that message, already `delivered` by the launch of `runId`, waits in the queue again. Only a message
   * `delivered` BY that run moves; any other state or run returns null. This is the one way out of `delivered`.
   */
  "queuedInputs.revokeDelivery": defineOp({
    tx: true,
    run: (ctx, id: string, runId: string): QueuedInput | null => {
      const row = readRow(ctx, id);
      if (!row || row.state !== "delivered" || row.deliveredRunId !== runId) return null;
      ctx.conn.run(
        `UPDATE queued_inputs SET state = 'queued', echoed_run_id = NULL, delivered_run_id = NULL WHERE id = ?1`,
        [id],
      );
      return readRow(ctx, id);
    },
  }),

  /**
   * Put a task's waiting messages in its backlog tray and take them out of the
   * queue, in one transaction. `ids` limits it to those messages (ones that
   * are not the task's, or already delivered, are ignored); omitted, every
   * message of the task that is not delivered goes. The tray gets `raw`, the
   * first message first, as `backlog.stashTexts` does, and a text the tray
   * held before this call is not added twice (its row still leaves the queue)
   * when it is the same message: a plain text with no references on either
   * side (a row whose `expanded` differs from `raw`, or a tray item with
   * references, is added); two identical messages of the batch are both kept.
   * A hidden row with no text (a continuation Agetor sent) leaves the queue
   * without becoming a draft.
   * Returns the ids taken out of the queue.
   *
   * Without `ids` this also takes `sending` messages (the unread ones a Stop
   * hands back, P19). That is only safe once nothing can still deliver them:
   * call it after the host is stopped. While a host may be reading, pass the
   * ids of the queued or uncertain messages explicitly.
   */
  "queuedInputs.moveToBacklog": defineOp({
    tx: true,
    run: (ctx, taskId: string, ids?: string[]): { moved: string[] } => {
      const want = ids ? new Set(ids) : null;
      const rows = taskRows(ctx, taskId, false).filter((r) => !want || want.has(r.id));
      if (rows.length === 0) return { moved: [] };
      const task = ctx.modules.tasks.get(taskId);
      if (!task) return { moved: [] };
      // Only a text the tray held BEFORE this batch is skipped: two identical sends of one batch are two messages. And
      // only when it is the same message: a tray item that carries references is a different draft, and a row whose
      // `expanded` differs from its `raw` was sent with something inlined (references, attachments, a pasted block), so
      // matching text alone is no proof that the tray has it. Such a message is added, never dropped.
      const plainBefore = new Set(task.backlog.filter((item) => item.references.length === 0).map((item) => item.text));
      for (const row of [...rows].reverse()) {
        // A hidden message with no text of its own (a continuation Agetor sent, never typed by the user) is not a draft.
        if (row.hidden && row.raw.trim() === "") continue;
        if (row.expanded === row.raw && plainBefore.has(row.raw)) continue;
        ctx.modules.backlog.add(taskId, { text: row.raw });
      }
      for (const row of rows) ctx.conn.run(`DELETE FROM queued_inputs WHERE id = ?`, [row.id]);
      return { moved: rows.map((r) => r.id) };
    },
  }),

  /**
   * A swap or start window closed and the messages held in it may go: every `queued` `swap-hold` message of the task
   * becomes an ordinary `turn` message, keeping its place, so the task's pump sends them in the order they were typed.
   * `source` is not state, and this is the one place it changes. Returns the ids released, in queue order.
   */
  "queuedInputs.releaseHold": defineOp({
    tx: true,
    run: (ctx, taskId: string): string[] => {
      const ids = taskRows(ctx, taskId, false).filter((r) => r.state === "queued" && r.source === "swap-hold").map((r) => r.id);
      for (const id of ids) ctx.conn.run(`UPDATE queued_inputs SET source = 'turn' WHERE id = ?`, [id]);
      return ids;
    },
  }),

  /** Delete one message the user took back. Only a `queued` or `uncertain` one
   *  goes; a `sending` message is in flight and a `delivered` one is history.
   *  Returns whether a row was deleted. */
  "queuedInputs.remove": defineOp({
    tx: true,
    run: (ctx, id: string): boolean =>
      ctx.conn.run(`DELETE FROM queued_inputs WHERE id = ? AND state IN ('queued', 'uncertain')`, [id]).changes > 0,
  }),

  /** Delete a task's messages (all of them, or those in `states`): a switch of
   *  harness, a delete or an archive that clears the queue. Returns the count. */
  "queuedInputs.deleteForTask": defineOp({
    tx: true,
    run: (ctx, taskId: string, opts?: { states?: QueuedInputState[] }): number => {
      if (!opts?.states) return ctx.conn.run(`DELETE FROM queued_inputs WHERE task_id = ?`, [taskId]).changes;
      const states = assertStates(opts.states);
      if (states.length === 0) return 0;
      return ctx.conn.run(
        `DELETE FROM queued_inputs WHERE task_id = ? AND state IN (${states.map(() => "?").join(", ")})`,
        [taskId, ...states],
      ).changes;
    },
  }),

  /**
   * Put the `queued` messages named in `ids` in that order, in the slots they
   * hold now: the other messages of the task keep their places. Ids that are
   * not queued messages of this task are ignored. Every live message is then
   * renumbered, so positions are strictly increasing. Returns the task's live
   * messages in their new order.
   */
  "queuedInputs.reorder": defineOp({
    tx: true,
    run: (ctx, taskId: string, ids: string[]): QueuedInput[] => {
      const live = taskRows(ctx, taskId, false);
      const queued = new Set(live.filter((r) => r.state === "queued").map((r) => r.id));
      const order: string[] = [];
      for (const id of ids) if (queued.has(id) && !order.includes(id)) order.push(id);
      let next = 0;
      const arranged = live.map((r) => (order.includes(r.id) ? order[next++]! : r.id));
      arranged.forEach((id, i) => ctx.conn.run(`UPDATE queued_inputs SET pos = ? WHERE id = ?`, [i, id]));
      return taskRows(ctx, taskId, false);
    },
  }),

  /**
   * Start a run for a message: insert the runs row (and write the task's
   * column, branch and checkouts, exactly as `orchestrator.persistRunStart`
   * does) and move the message to `sending` with `echoedRunId` = the new run,
   * `deliveredRunId` null and `attempts` + 1, in ONE transaction (P20). Either
   * everything is written or nothing is: a failure of the run insert or of the
   * message update rolls the other back. The message must be `queued` (or
   * `uncertain`, handed back to be sent again) and belong to `write.taskId`;
   * otherwise nothing is written and the reason is returned.
   */
  "runs.startWithMessage": defineOp({
    tx: true,
    run: (ctx, input: { messageId: string; write: RunStartWrite }): StartWithMessageResult => {
      const message = readRow(ctx, input.messageId);
      if (!message) return { started: false, reason: "no-message" };
      if (message.taskId !== input.write.taskId || input.write.run.taskId !== message.taskId) return { started: false, reason: "wrong-task" };
      if (message.state !== "queued" && message.state !== "uncertain") return { started: false, reason: "not-startable" };
      const prev = orchestratorOps["orchestrator.persistRunStart"].run(ctx, input.write);
      const sent = transition(ctx, input.messageId, "sending", { runId: input.write.run.id });
      if (!sent) throw new Error(`runs.startWithMessage: message ${input.messageId} could not move to sending`);
      return { started: true, prev, attempts: sent.attempts };
    },
  }),
};

type Ops = typeof queuedInputOps;
type OpName = keyof Ops;
type OpArgs<K extends OpName> = Ops[K] extends OpDef<infer A, unknown> ? A : never;
type OpResult<K extends OpName> = Ops[K] extends OpDef<never[], infer R> ? R : never;

/** `sync`: the value itself (db.ts). `async`: a Promise of it (db-async.ts). */
export type Wrapped<M extends "sync" | "async", R> = M extends "async" ? Promise<R> : R;

/** How a facade runs one op of `queuedInputOps`. */
export type QueuedInputsCall<M extends "sync" | "async"> = <K extends OpName>(name: K, args: OpArgs<K>) => Wrapped<M, OpResult<K>>;

/**
 * The typed surface callers use: `queuedInputs.enqueue(...)`, `runs`-side
 * `startWithMessage`. `db.ts` passes a call that runs the op on its connection
 * and `db-async.ts` one that posts it to the worker, so both expose the same
 * methods, with the same arguments, and every one is a single op.
 */
export function makeQueuedInputsApi<M extends "sync" | "async">(call: QueuedInputsCall<M>) {
  return {
    enqueue: (input: EnqueueInput) => call("queuedInputs.enqueue", [input]),
    get: (id: string) => call("queuedInputs.get", [id]),
    list: (taskId: string, opts?: { includeDelivered?: boolean }) => call("queuedInputs.list", [taskId, opts]),
    listByState: (states: QueuedInputState[]) => call("queuedInputs.listByState", [states]),
    setState: (id: string, to: QueuedInputState, opts?: TransitionOptions) => call("queuedInputs.setState", [id, to, opts]),
    markSending: (id: string, runId?: string | null) => call("queuedInputs.markSending", [id, runId]),
    claimNext: (taskId: string, runId?: string | null) => call("queuedInputs.claimNext", [taskId, runId]),
    noteEcho: (id: string, runId: string) => call("queuedInputs.noteEcho", [id, runId]),
    markDelivered: (id: string, runId?: string | null) => call("queuedInputs.markDelivered", [id, runId]),
    markUncertain: (id: string) => call("queuedInputs.markUncertain", [id]),
    requeue: (id: string, opts?: { front?: boolean; keepEcho?: boolean }) => call("queuedInputs.requeue", [id, opts]),
    sweepAfterCrash: (opts: { markUncertain: string[] }) => call("queuedInputs.sweepAfterCrash", [opts]),
    moveToBacklog: (taskId: string, ids?: string[]) => call("queuedInputs.moveToBacklog", [taskId, ids]),
    releaseHold: (taskId: string) => call("queuedInputs.releaseHold", [taskId]),
    revokeDelivery: (id: string, runId: string) => call("queuedInputs.revokeDelivery", [id, runId]),
    remove: (id: string) => call("queuedInputs.remove", [id]),
    deleteForTask: (taskId: string, opts?: { states?: QueuedInputState[] }) => call("queuedInputs.deleteForTask", [taskId, opts]),
    reorder: (taskId: string, ids: string[]) => call("queuedInputs.reorder", [taskId, ids]),
    startRunWithMessage: (input: { messageId: string; write: RunStartWrite }) => call("runs.startWithMessage", [input]),
  };
}

export type QueuedInputsApi<M extends "sync" | "async"> = ReturnType<typeof makeQueuedInputsApi<M>>;
