/**
 * The queued-inputs ops and the run-host columns (migrations 100 and 101,
 * docs/plans/agent-host-claude-sdk.md 3.7, P10, P20) over the real in-process
 * db.ts singleton, through both exposures: `db.ts` (synchronous) and
 * `db-async.ts` (Promises). The same ops through a real worker thread are in
 * queued-inputs-worker.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { RunStartWrite } from "./orchestrator-ops.ts";
import { DELIVERED_KEPT } from "./queued-inputs.ts";
import { makeRun, makeTask } from "../../db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "../../test-data-dir.ts";

// Top level, before any import that opens the database.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-queued-inputs-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR ??= DATA_DIR;

const dbm = await import("../../db.ts");
// The rows this file adds would be read by later files of the same process (S60).
const dropNewTasks = snapshotTestTasks(dbm.db);
const asyncDb = await import("../../db-async.ts");
const { db, tasks, runs, queuedInputs: q } = dbm;

afterAll(() => {
  dropNewTasks();
  rmTestDataDir(DATA_DIR);
  restoreEnv();
});

function mkTask(overrides: Parameters<typeof makeTask>[0] = {}) {
  const task = makeTask(overrides);
  tasks.insert(task);
  return task;
}

function enqueue(taskId: string, raw: string, extra: Partial<Parameters<typeof q.enqueue>[0]> = {}) {
  const row = q.enqueue({ taskId, harnessId: "claude-code", source: "turn", raw, ...extra });
  if (!row) throw new Error("enqueue returned null");
  return row;
}

const texts = (taskId: string) => q.list(taskId).map((r) => r.raw);

describe("queuedInputs.enqueue and list", () => {
  test("rows come back in queue order with every column, and `front` goes ahead of what waits", () => {
    const { id: taskId } = mkTask();
    const a = enqueue(taskId, "a", { id: "fixed-id", expanded: "a expanded", hidden: true, source: "launch" });
    enqueue(taskId, "b", { source: "behind-queue" });
    enqueue(taskId, "c", { at: "front", source: "swap-hold" });
    expect(texts(taskId)).toEqual(["c", "a", "b"]);
    expect(a).toMatchObject({
      id: "fixed-id", taskId, harnessId: "claude-code", state: "queued", source: "launch", raw: "a",
      expanded: "a expanded", hidden: true, attempts: 0, echoedRunId: null, deliveredRunId: null,
    });
    expect(typeof a.createdAt).toBe("number");
    // expanded defaults to raw, a generated id is a uuid.
    const d = enqueue(taskId, "d");
    expect(d.expanded).toBe("d");
    expect(d.hidden).toBe(false);
    expect(d.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("`typed` is stored only when asked for, and never for a hidden message", () => {
    const { id: taskId } = mkTask();
    expect(enqueue(taskId, "a").typed).toBe(false);
    expect(enqueue(taskId, "b", { typed: true }).typed).toBe(true);
    expect(enqueue(taskId, "c", { typed: true, hidden: true }).typed).toBe(false);
    expect(q.list(taskId).map((r) => r.typed)).toEqual([false, true, false]);
  });

  test("an id already enqueued for the task returns the stored row; for another task, or an unknown source, it throws; a missing task gives null", () => {
    const t1 = mkTask();
    const t2 = mkTask();
    const first = enqueue(t1.id, "one", { id: "same-id" });
    const again = enqueue(t1.id, "changed text", { id: "same-id" });
    expect(again).toEqual(first);
    expect(texts(t1.id)).toEqual(["one"]);
    expect(() => q.enqueue({ id: "same-id", taskId: t2.id, harnessId: null, source: "turn", raw: "x" })).toThrow();
    expect(() => q.enqueue({ taskId: t1.id, harnessId: null, source: "bogus" as never, raw: "x" })).toThrow();
    expect(q.enqueue({ taskId: "no-such-task", harnessId: null, source: "turn", raw: "x" })).toBeNull();
    expect(q.get("no-such-id")).toBeNull();
  });

  test("a message in one task never shows in another", () => {
    const t1 = mkTask();
    const t2 = mkTask();
    enqueue(t1.id, "only t1");
    expect(texts(t2.id)).toEqual([]);
  });
});

describe("state changes (one place, a transition table)", () => {
  test("claimNext takes the first queued message: sending, attempts 1, echoing run set, delivered run null", () => {
    const { id: taskId } = mkTask();
    enqueue(taskId, "first");
    enqueue(taskId, "second");
    const claimed = q.claimNext(taskId, "run-1")!;
    expect(claimed).toMatchObject({ raw: "first", state: "sending", attempts: 1, echoedRunId: "run-1", deliveredRunId: null });
    expect(q.claimNext(taskId, "run-1")!.raw).toBe("second");
    expect(q.claimNext(taskId, "run-1")).toBeNull();
    expect(q.claimNext("no-such-task")).toBeNull();
  });

  test("markDelivered records the confirming run (default: the echoing run) and keeps the row as history", () => {
    const { id: taskId } = mkTask();
    const a = enqueue(taskId, "a");
    const b = enqueue(taskId, "b");
    q.markSending(a.id, "run-a");
    q.markSending(b.id, "run-b");
    expect(q.markDelivered(a.id)).toMatchObject({ state: "delivered", deliveredRunId: "run-a", echoedRunId: "run-a" });
    expect(q.markDelivered(b.id, "run-b2")).toMatchObject({ state: "delivered", deliveredRunId: "run-b2", echoedRunId: "run-b" });
    // Delivered rows leave the live list and stay readable.
    expect(texts(taskId)).toEqual([]);
    expect(q.list(taskId, { includeDelivered: true }).map((r) => r.raw)).toEqual(["a", "b"]);
    // A repeat is a no-op, not an error.
    expect(q.markDelivered(a.id, "other")!.deliveredRunId).toBe("run-a");
  });

  test("moves the table does not allow return null and change nothing", () => {
    const { id: taskId } = mkTask();
    const m = enqueue(taskId, "m");
    expect(q.markDelivered(m.id)).toBeNull(); // queued to delivered
    expect(q.markUncertain(m.id)).toBeNull(); // queued to uncertain
    expect(q.requeue(m.id)!.state).toBe("queued"); // already queued: a no-op
    expect(q.get(m.id)!.state).toBe("queued");
    q.markSending(m.id, "r");
    q.markDelivered(m.id);
    expect(q.requeue(m.id)).toBeNull(); // delivered is final
    expect(q.markSending(m.id, "r2")).toBeNull();
    expect(q.get(m.id)).toMatchObject({ state: "delivered", attempts: 1 });
    expect(q.markSending("no-such-id")).toBeNull();
  });

  test("setState is a compare-and-set with `from`, and rejects an unknown state", () => {
    const { id: taskId } = mkTask();
    const m = enqueue(taskId, "m");
    expect(q.setState(m.id, "sending", { from: ["uncertain"] })).toBeNull();
    expect(q.get(m.id)!.state).toBe("queued");
    expect(q.setState(m.id, "sending", { from: ["queued"], runId: "r" })).toMatchObject({ state: "sending", attempts: 1, echoedRunId: "r" });
    expect(() => q.setState(m.id, "bogus" as never)).toThrow();
  });

  test("a retry of a sending message counts the attempt again; a requeue keeps the count and clears the run ids", () => {
    const { id: taskId } = mkTask();
    const m = enqueue(taskId, "m");
    q.markSending(m.id, "r1");
    expect(q.markSending(m.id, "r1")).toMatchObject({ state: "sending", attempts: 2, echoedRunId: "r1" });
    // `undefined` keeps the echoing run, `null` clears it.
    expect(q.markSending(m.id)!.echoedRunId).toBe("r1");
    expect(q.markSending(m.id, null)).toMatchObject({ attempts: 4, echoedRunId: null });
    q.markSending(m.id, "r5");
    expect(q.requeue(m.id)).toMatchObject({ state: "queued", attempts: 5, echoedRunId: null, deliveredRunId: null });
  });

  test("requeue with `front` puts the message ahead of the waiting ones", () => {
    const { id: taskId } = mkTask();
    const a = enqueue(taskId, "a");
    enqueue(taskId, "b");
    q.markSending(a.id, "r");
    q.requeue(a.id); // back in its own slot
    expect(texts(taskId)).toEqual(["a", "b"]);
    const c = enqueue(taskId, "c");
    q.markSending(c.id, "r");
    q.requeue(c.id, { front: true });
    expect(texts(taskId)).toEqual(["c", "a", "b"]);
  });

  test("uncertain can be delivered, requeued or sent again", () => {
    const { id: taskId } = mkTask();
    const [a, b, c] = ["a", "b", "c"].map((raw) => {
      const m = enqueue(taskId, raw);
      q.markSending(m.id, "r");
      return q.markUncertain(m.id)!;
    });
    expect(a!.state).toBe("uncertain");
    expect(q.markDelivered(a!.id, "r")!.state).toBe("delivered");
    expect(q.requeue(b!.id)!.state).toBe("queued");
    expect(q.markSending(c!.id, "r2")).toMatchObject({ state: "sending", attempts: 2 });
  });

  test("delivered history is bounded per task", () => {
    const { id: taskId } = mkTask();
    for (let i = 0; i < DELIVERED_KEPT + 5; i++) {
      const m = enqueue(taskId, `m${i}`);
      q.markSending(m.id, "r");
      q.markDelivered(m.id);
    }
    const kept = q.list(taskId, { includeDelivered: true });
    expect(kept.length).toBe(DELIVERED_KEPT);
    expect(kept.at(-1)!.raw).toBe(`m${DELIVERED_KEPT + 4}`);
  });

  test("a delivery returns the delivered row even when the prune removes it at once", () => {
    const { id: taskId } = mkTask();
    const old = enqueue(taskId, "old");
    q.markSending(old.id, "r");
    db.run(`UPDATE queued_inputs SET created_at = 1 WHERE id = ?`, [old.id]); // older than every row below
    for (let i = 0; i < DELIVERED_KEPT; i++) {
      const m = enqueue(taskId, `new${i}`);
      q.markSending(m.id, "r");
      q.markDelivered(m.id);
    }
    const delivered = q.markDelivered(old.id, "r-old");
    expect(delivered).toMatchObject({ id: old.id, state: "delivered", deliveredRunId: "r-old" });
    expect(q.get(old.id)).toBeNull(); // pruned: it was the oldest of DELIVERED_KEPT + 1
    expect(q.list(taskId, { includeDelivered: true }).length).toBe(DELIVERED_KEPT);
  });

  test("a row delivered by a run that is still running is not pruned, so its Stop can still hand it back", () => {
    const { id: taskId } = mkTask();
    const run = makeRun(taskId);
    runs.insert(run);
    const old = enqueue(taskId, "read early");
    q.markSending(old.id, run.id);
    db.run(`UPDATE queued_inputs SET created_at = 1 WHERE id = ?`, [old.id]); // older than every row below
    expect(q.markDelivered(old.id, run.id)).toMatchObject({ state: "delivered", deliveredRunId: run.id });
    for (let i = 0; i < DELIVERED_KEPT; i++) {
      const m = enqueue(taskId, `new${i}`);
      q.markSending(m.id, "r");
      q.markDelivered(m.id);
    }
    expect(q.get(old.id)).toMatchObject({ state: "delivered" }); // without the guard: pruned, and the revoke below finds nothing
    expect(q.revokeDelivery(old.id, run.id)).toMatchObject({ state: "queued" });
    // once its run has ended, a delivered row is pruned as any other
    expect(q.markSending(old.id, run.id)).toMatchObject({ state: "sending" });
    q.markDelivered(old.id, run.id);
    runs.update(run.id, { status: "cancelled", endedAt: Date.now() });
    const last = enqueue(taskId, "last");
    q.markSending(last.id, "r");
    q.markDelivered(last.id);
    expect(q.get(old.id)).toBeNull();
  });

  test("listByState reads across tasks", () => {
    const t1 = mkTask();
    const t2 = mkTask();
    const a = enqueue(t1.id, "a");
    const b = enqueue(t2.id, "b");
    q.markSending(a.id, "r");
    q.markSending(b.id, "r");
    q.markUncertain(b.id);
    const sending = q.listByState(["sending"]).map((r) => r.id);
    expect(sending).toContain(a.id);
    expect(sending).not.toContain(b.id);
    expect(q.listByState(["uncertain"]).map((r) => r.id)).toContain(b.id);
    expect(q.listByState([])).toEqual([]);
    expect(() => q.listByState(["bogus" as never])).toThrow();
  });
});

describe("queuedInputs.sweepAfterCrash", () => {
  test("only the sending rows named in markUncertain become uncertain; every other row keeps its state", () => {
    const { id: taskId } = mkTask();
    const named = enqueue(taskId, "named");
    const forgotten = enqueue(taskId, "forgotten"); // e.g. a Claude row the caller did not name
    const waiting = enqueue(taskId, "waiting");
    const done = enqueue(taskId, "done");
    q.markSending(named.id, "r");
    q.markSending(forgotten.id, "r");
    q.markSending(done.id, "r");
    q.markDelivered(done.id);
    // Naming a queued, a delivered and an unknown id too changes none of them.
    const { uncertain } = q.sweepAfterCrash({ markUncertain: [named.id, waiting.id, done.id, "no-such-id", named.id] });
    expect(uncertain).toEqual([named.id]);
    expect(q.get(named.id)!.state).toBe("uncertain");
    expect(q.get(forgotten.id)!.state).toBe("sending");
    expect(q.get(waiting.id)!.state).toBe("queued");
    expect(q.get(done.id)!.state).toBe("delivered");
    // Naming nothing marks nothing, however many rows are sending.
    expect(q.sweepAfterCrash({ markUncertain: [] }).uncertain).toEqual([]);
    expect(q.get(forgotten.id)!.state).toBe("sending");
  });
});

describe("reorder, moveToBacklog, remove, deleteForTask", () => {
  test("reorder rearranges the named queued messages in the slots they hold; others keep their places", () => {
    const { id: taskId } = mkTask();
    const [a, b, c, d] = ["a", "b", "c", "d"].map((raw) => enqueue(taskId, raw));
    q.markSending(b!.id, "r"); // in flight: not movable, keeps its slot
    const after = q.reorder(taskId, [d!.id, a!.id, "unknown-id", c!.id, a!.id]);
    expect(after.map((r) => r.raw)).toEqual(["d", "b", "a", "c"]);
    expect(texts(taskId)).toEqual(["d", "b", "a", "c"]);
    // Positions are distinct, so the order does not rest on a tiebreak.
    expect(new Set(after.map((r) => r.pos)).size).toBe(4);
    // A message enqueued afterwards goes to the end.
    enqueue(taskId, "e");
    expect(texts(taskId).at(-1)).toBe("e");
  });

  test("reorder ignores ids of another task", () => {
    const t1 = mkTask();
    const t2 = mkTask();
    const a = enqueue(t1.id, "a");
    const b = enqueue(t1.id, "b");
    const other = enqueue(t2.id, "other");
    expect(q.reorder(t1.id, [other.id, b.id, a.id]).map((r) => r.raw)).toEqual(["b", "a"]);
    expect(texts(t2.id)).toEqual(["other"]);
  });

  test("moveToBacklog puts raw texts in the tray first-message-first, skips ones the tray holds, and empties the queue rows", () => {
    const { id: taskId } = mkTask();
    tasks.update(taskId, { backlog: [{ id: "old", text: "already", references: [], createdAt: 1 }] });
    const a = enqueue(taskId, "first");
    enqueue(taskId, "already");
    const hidden = enqueue(taskId, "hidden continuation", { hidden: true, expanded: "<wrapped>hidden continuation</wrapped>" });
    q.markSending(a.id, "r"); // an unread message handed back on Stop moves too
    const done = enqueue(taskId, "delivered one");
    q.markSending(done.id, "r");
    q.markDelivered(done.id);
    const { moved } = q.moveToBacklog(taskId);
    expect(moved.length).toBe(3);
    expect(moved).toContain(hidden.id);
    expect(tasks.get(taskId)!.backlog.map((i) => i.text)).toEqual(["first", "hidden continuation", "already"]);
    expect(texts(taskId)).toEqual([]);
    expect(q.get(done.id)!.state).toBe("delivered"); // history stays
  });

  test("moveToBacklog drops a text the tray holds only when it is the same message: one sent with something inlined, or against a tray item with references, still reaches the tray", () => {
    const { id: taskId } = mkTask();
    tasks.update(taskId, {
      backlog: [
        { id: "plain", text: "same words", references: [], createdAt: 1 },
        { id: "with-ref", text: "look at this", references: [{ kind: "file", path: "/tmp/a.txt" } as never], createdAt: 2 },
      ],
    });
    enqueue(taskId, "same words"); // plain duplicate: skipped
    enqueue(taskId, "same words", { expanded: "same words\n\n[attached: /tmp/shot.png]" }); // attachment inlined: kept
    enqueue(taskId, "look at this"); // the tray's item carries references: a different draft, kept
    const { moved } = q.moveToBacklog(taskId);
    expect(moved.length).toBe(3);
    expect(tasks.get(taskId)!.backlog.map((i) => i.text)).toEqual(["same words", "look at this", "same words", "look at this"]);
    expect(texts(taskId)).toEqual([]);
  });

  test("moveToBacklog takes a hidden message with no text of its own (a continuation Agetor sent) out of the queue without making it a draft", () => {
    const { id: taskId } = mkTask();
    const typed = enqueue(taskId, "typed by the user");
    const continuation = enqueue(taskId, "", { hidden: true, expanded: "<agetor-continuation>machine prompt</agetor-continuation>" });
    const { moved } = q.moveToBacklog(taskId);
    expect(moved.sort()).toEqual([typed.id, continuation.id].sort());
    expect(tasks.get(taskId)!.backlog.map((i) => i.text)).toEqual(["typed by the user"]);
    expect(texts(taskId)).toEqual([]);
  });

  test("moveToBacklog with ids moves only those of this task and leaves the rest queued", () => {
    const t1 = mkTask();
    const t2 = mkTask();
    const a = enqueue(t1.id, "a");
    enqueue(t1.id, "b");
    const x = enqueue(t2.id, "x");
    expect(q.moveToBacklog(t1.id, [a.id, x.id]).moved).toEqual([a.id]);
    expect(texts(t1.id)).toEqual(["b"]);
    expect(texts(t2.id)).toEqual(["x"]);
    expect(tasks.get(t1.id)!.backlog.map((i) => i.text)).toEqual(["a"]);
    expect(q.moveToBacklog("no-such-task")).toEqual({ moved: [] });
  });

  test("remove deletes only a queued or uncertain message; deleteForTask by state or whole; deleting the task cascades", () => {
    const { id: taskId } = mkTask();
    const a = enqueue(taskId, "a");
    const b = enqueue(taskId, "b");
    const c = enqueue(taskId, "c");
    const d = enqueue(taskId, "d");
    q.markSending(b.id, "r");
    q.markSending(c.id, "r");
    q.markUncertain(c.id);
    expect(q.remove(b.id)).toBe(false); // in flight
    expect(q.remove(a.id)).toBe(true);
    expect(q.remove(a.id)).toBe(false);
    expect(q.deleteForTask(taskId, { states: ["uncertain"] })).toBe(1);
    expect(q.get(c.id)).toBeNull();
    expect(q.deleteForTask(taskId, { states: [] })).toBe(0);
    expect(q.deleteForTask(taskId)).toBe(2); // b (sending) and d (queued)
    expect(q.get(d.id)).toBeNull();
    const e = enqueue(taskId, "e");
    tasks.delete(taskId);
    expect(q.get(e.id)).toBeNull();
  });
});

describe("runs.startWithMessage: the run insert and the message move are one op", () => {
  function write(taskId: string, run = makeRun(taskId)): RunStartWrite {
    return { taskId, taskPatch: { column: "running", runId: run.id, branch: "agetor/x" }, run };
  }
  const runCount = (taskId: string) => runs.countForTask(taskId);

  test("inserts the run, points the task at it and moves the message to sending with the run echoing it", () => {
    const task = mkTask({ column: "ready" });
    const msg = enqueue(task.id, "go", { source: "launch" });
    const w = write(task.id);
    const result = q.startRunWithMessage({ messageId: msg.id, write: w });
    expect(result).toEqual({ started: true, prev: "ready", attempts: 1 });
    expect(q.get(msg.id)).toMatchObject({ state: "sending", attempts: 1, echoedRunId: w.run.id, deliveredRunId: null });
    expect(runs.get(w.run.id)!.status).toBe("running");
    expect(tasks.get(task.id)).toMatchObject({ column: "running", runId: w.run.id, branch: "agetor/x" });
  });

  test("a message handed back as uncertain starts a new run with the count going up", () => {
    const task = mkTask({ column: "ready" });
    const msg = enqueue(task.id, "again");
    q.markSending(msg.id, "run-old");
    q.markUncertain(msg.id);
    const w = write(task.id);
    expect(q.startRunWithMessage({ messageId: msg.id, write: w })).toEqual({ started: true, prev: "ready", attempts: 2 });
    expect(q.get(msg.id)).toMatchObject({ state: "sending", echoedRunId: w.run.id });
  });

  test("a failure of the run insert (the task patch is the first statement) writes nothing", () => {
    const task = mkTask({ column: "ready" });
    const msg = enqueue(task.id, "go");
    const existing = makeRun(mkTask().id);
    runs.insert(existing);
    // The task update runs first and succeeds; the insert then hits the taken run id.
    const w = write(task.id, { ...makeRun(task.id), id: existing.id });
    expect(() => q.startRunWithMessage({ messageId: msg.id, write: w })).toThrow();
    expect(tasks.get(task.id)).toMatchObject({ column: "ready", runId: null, branch: null });
    expect(q.get(msg.id)).toMatchObject({ state: "queued", attempts: 0, echoedRunId: null });
    expect(runCount(task.id)).toBe(0);
  });

  test("a failure after the run insert (the message update) rolls the run and the task patch back", () => {
    const task = mkTask({ column: "ready" });
    const msg = enqueue(task.id, "go");
    const w = write(task.id);
    db.exec(`CREATE TEMP TRIGGER qi_test_boom BEFORE UPDATE ON queued_inputs BEGIN SELECT RAISE(ABORT, 'forced failure'); END`);
    try {
      expect(() => q.startRunWithMessage({ messageId: msg.id, write: w })).toThrow(/forced failure/);
    } finally {
      db.exec(`DROP TRIGGER qi_test_boom`);
    }
    expect(runs.get(w.run.id)).toBeNull();
    expect(runCount(task.id)).toBe(0);
    expect(tasks.get(task.id)).toMatchObject({ column: "ready", runId: null, branch: null });
    expect(q.get(msg.id)).toMatchObject({ state: "queued", attempts: 0, echoedRunId: null });
    // The same call succeeds once the failure is gone.
    expect(q.startRunWithMessage({ messageId: msg.id, write: w }).started).toBe(true);
  });

  test("refuses, writing nothing, a missing message, another task's message and one that is not startable", () => {
    const task = mkTask({ column: "ready" });
    const other = mkTask();
    const msg = enqueue(task.id, "go");
    const w = write(task.id);
    expect(q.startRunWithMessage({ messageId: "no-such", write: w })).toEqual({ started: false, reason: "no-message" });
    const foreign = enqueue(other.id, "not yours");
    expect(q.startRunWithMessage({ messageId: foreign.id, write: w })).toEqual({ started: false, reason: "wrong-task" });
    q.markSending(msg.id, "r");
    expect(q.startRunWithMessage({ messageId: msg.id, write: w })).toEqual({ started: false, reason: "not-startable" });
    q.markDelivered(msg.id);
    expect(q.startRunWithMessage({ messageId: msg.id, write: w })).toEqual({ started: false, reason: "not-startable" });
    expect(runs.get(w.run.id)).toBeNull();
    expect(tasks.get(task.id)).toMatchObject({ column: "ready", runId: null });
  });
});

describe("runs host columns (migration 100)", () => {
  test("a run starts without a host and not waiting for trust; setHostId and setAwaitingTrust write them; reads and inserts carry them", () => {
    const task = mkTask();
    const run = makeRun(task.id);
    runs.insert(run);
    expect(runs.get(run.id)).toMatchObject({ hostId: null, awaitingTrust: false });
    expect(runs.setHostId(run.id, "host-1")).toBe(true);
    expect(runs.setAwaitingTrust(run.id, true)).toBe(true);
    expect(runs.get(run.id)).toMatchObject({ hostId: "host-1", awaitingTrust: true });
    expect(runs.listForTask(task.id)[0]).toMatchObject({ hostId: "host-1", awaitingTrust: true });
    expect(runs.update(run.id, { status: "succeeded" })).toMatchObject({ hostId: "host-1" });
    expect(runs.get(run.id)).toMatchObject({ status: "succeeded", hostId: "host-1" });
    expect(runs.setHostId(run.id, null)).toBe(true);
    expect(runs.setAwaitingTrust(run.id, false)).toBe(true);
    expect(runs.get(run.id)).toMatchObject({ hostId: null, awaitingTrust: false });
    expect(runs.setHostId("no-such-run", "h")).toBe(false);
    expect(runs.setAwaitingTrust("no-such-run", true)).toBe(false);
    // A run inserted with the fields keeps them.
    const withHost = makeRun(task.id);
    runs.insert({ ...withHost, hostId: "host-2", awaitingTrust: true } as never);
    expect(runs.get(withHost.id)).toMatchObject({ hostId: "host-2", awaitingTrust: true });
  });

  test("listRunningWithHost returns only running runs that have a host, oldest first", () => {
    const task = mkTask();
    const mk = (startedAt: number, status: "running" | "succeeded", hostId: string | null) => {
      const r = makeRun(task.id, { status, startedAt });
      runs.insert(r);
      if (hostId) runs.setHostId(r.id, hostId);
      return r.id;
    };
    const late = mk(2_000, "running", `h-${randomUUID()}`);
    const early = mk(1_000, "running", `h-${randomUUID()}`);
    const noHost = mk(1_500, "running", null);
    const done = mk(1_200, "succeeded", `h-${randomUUID()}`);
    const ids = runs.listRunningWithHost().map((r) => r.id);
    expect(ids).toContain(early);
    expect(ids).toContain(late);
    expect(ids).not.toContain(noHost);
    expect(ids).not.toContain(done);
    expect(ids.indexOf(early)).toBeLessThan(ids.indexOf(late));
  });
});

describe("the async facade (db-async.ts) exposes the same ops", () => {
  test("every queuedInputs method resolves to what the synchronous one returns", async () => {
    const aq = asyncDb.queuedInputs;
    const task = mkTask({ column: "ready" });
    const a = (await aq.enqueue({ taskId: task.id, harnessId: "claude-code", source: "launch", raw: "a" }))!;
    const b = (await aq.enqueue({ taskId: task.id, harnessId: "claude-code", source: "turn", raw: "b" }))!;
    expect((await aq.list(task.id)).map((r) => r.raw)).toEqual(["a", "b"]);
    expect((await aq.get(a.id))!.id).toBe(a.id);
    expect((await aq.reorder(task.id, [b.id, a.id])).map((r) => r.raw)).toEqual(["b", "a"]);
    const started = await aq.startRunWithMessage({ messageId: b.id, write: { taskId: task.id, taskPatch: { column: "running" }, run: makeRun(task.id) } });
    expect(started).toMatchObject({ started: true, attempts: 1 });
    expect((await aq.markUncertain(b.id))!.state).toBe("uncertain");
    expect((await aq.requeue(b.id, { front: true }))!.state).toBe("queued");
    expect((await aq.claimNext(task.id, "r"))!.raw).toBe("b");
    expect((await aq.markDelivered(b.id))!.state).toBe("delivered");
    expect((await aq.markSending(a.id, "r"))!.state).toBe("sending");
    expect((await aq.sweepAfterCrash({ markUncertain: [a.id] })).uncertain).toEqual([a.id]);
    expect((await aq.setState(a.id, "queued"))!.state).toBe("queued");
    expect((await aq.listByState(["queued"])).map((r) => r.id)).toContain(a.id);
    expect((await aq.moveToBacklog(task.id)).moved).toEqual([a.id]);
    const c = (await aq.enqueue({ taskId: task.id, harnessId: null, source: "steer", raw: "c" }))!;
    expect(await aq.remove(c.id)).toBe(true);
    await aq.enqueue({ taskId: task.id, harnessId: null, source: "steer", raw: "d" });
    expect(await aq.deleteForTask(task.id)).toBe(2); // d, and b kept as delivered history
    // The facade's runs module carries the new methods too.
    const run = makeRun(task.id);
    await asyncDb.runs.insert(run);
    expect(await asyncDb.runs.setHostId(run.id, "h")).toBe(true);
    expect(await asyncDb.runs.setAwaitingTrust(run.id, true)).toBe(true);
    expect((await asyncDb.runs.listRunningWithHost()).map((r) => r.id)).toContain(run.id);
  });
});
