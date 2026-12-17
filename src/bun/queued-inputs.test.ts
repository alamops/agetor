/**
 * The core's queue module (queued-inputs.ts, docs/plans/agent-host-claude-sdk.md
 * 3.3 row 6, 7.1, P10, P19, P20, and notes 4 and 8 of section 8) over the real
 * in-process database: order, one owner per task, the boot sweep's policy, the
 * tray moves, and the "May not have been delivered" state machine.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRun, makeTask } from "./db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

// Top level, before any import that opens the database.
// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-queue-module-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;

const dbm = await import("./db.ts");
const qm = await import("./queued-inputs.ts");
const { tasks, runs } = dbm;
// The rows this file adds (runs still `running`, messages still waiting) would be read by the boot reconcile of a
// later file in the same process (S60).
const dropNewTasks = snapshotTestTasks(dbm.db);

afterAll(() => {
  dropNewTasks();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

function mkTask(overrides: Parameters<typeof makeTask>[0] = {}) {
  const task = makeTask(overrides);
  tasks.insert(task);
  return task;
}

async function put(taskId: string, raw: string, extra: Partial<Parameters<typeof qm.enqueueMessage>[0]> = {}) {
  const row = await qm.enqueueMessage({ taskId, harnessId: "h-codex", source: "turn", raw, ...extra });
  if (!row) throw new Error("enqueue returned null");
  return row;
}

const texts = async (taskId: string) => (await qm.listForTask(taskId)).map((r) => r.raw);

describe("order", () => {
  test("messages come back in the order they were saved, and each claim takes the next one", async () => {
    const { id: taskId } = mkTask();
    await put(taskId, "one");
    await put(taskId, "two");
    await put(taskId, "three");
    expect(await texts(taskId)).toEqual(["one", "two", "three"]);
    expect((await qm.claimForRun(taskId, "run-1"))!.raw).toBe("one");
    expect((await qm.claimForRun(taskId, "run-2"))!.raw).toBe("two");
    expect((await qm.claimForRun(taskId, "run-3"))!.raw).toBe("three");
    expect(await qm.claimForRun(taskId, "run-4")).toBeNull();
  });

  test("a swap hold or a steer handed back may go to the front; a turn, a launch or a behind-queue message may not", async () => {
    const { id: taskId } = mkTask();
    await put(taskId, "typed", { source: "swap-hold" });
    await put(taskId, "remainder", { source: "swap-hold", at: "front", hidden: true });
    expect(await texts(taskId)).toEqual(["remainder", "typed"]);
    for (const source of ["turn", "launch", "behind-queue"] as const) {
      await expect(put(taskId, "x", { source, at: "front" })).rejects.toThrow(/swap hold/);
    }
    expect(await texts(taskId)).toEqual(["remainder", "typed"]);
    await put(taskId, "handed back", { source: "steer", at: "front" });
    expect(await texts(taskId)).toEqual(["handed back", "remainder", "typed"]);
  });

  test("a behind-queue message goes after every message the turn had queued, even one saved later", async () => {
    const { id: taskId } = mkTask();
    await put(taskId, "held during the move", { source: "behind-queue" });
    await put(taskId, "queued after", { source: "turn" });
    // Order is the order saved: the module has no second ordering that could reorder them.
    expect(await texts(taskId)).toEqual(["held during the move", "queued after"]);
    // A drain that wants only the turn's own queue skips the hold, then takes it.
    expect((await qm.claimForRun(taskId, "r", { sources: ["turn"] }))!.raw).toBe("queued after");
    expect(await qm.claimForRun(taskId, "r2", { sources: ["turn"] })).toBeNull();
    expect((await qm.claimForRun(taskId, "r3", { sources: ["behind-queue"] }))!.raw).toBe("held during the move");
  });

  test("a steer the agent did not take goes back where it was sent, ahead of messages queued after it", async () => {
    const { id: taskId } = mkTask();
    const steer = await put(taskId, "steer", { source: "steer" });
    await qm.claimForRun(taskId, "run-A"); // the steer joined run-A
    await put(taskId, "queued after the steer", { source: "turn" });
    expect((await qm.requeue(steer.id))!.state).toBe("queued");
    expect(await texts(taskId)).toEqual(["steer", "queued after the steer"]);
    expect((await qm.claimForRun(taskId, "run-B"))!.raw).toBe("steer");
  });

  test("requeue with front puts a message handed back ahead of every waiting one", async () => {
    const { id: taskId } = mkTask();
    const a = await put(taskId, "a");
    await put(taskId, "b");
    await qm.claimForRun(taskId, "r"); // a is sending
    await put(taskId, "c");
    expect((await qm.requeue(a.id, { front: true }))!.state).toBe("queued");
    expect(await texts(taskId)).toEqual(["a", "b", "c"]);
  });

  test("reorder moves waiting messages only", async () => {
    const { id: taskId } = mkTask();
    const a = await put(taskId, "a");
    const b = await put(taskId, "b");
    const c = await put(taskId, "c");
    expect((await qm.reorderQueue(taskId, [c.id, a.id, b.id])).map((r) => r.raw)).toEqual(["c", "a", "b"]);
  });
});

describe("one owner per state change", () => {
  test("two claims at once never take the same message", async () => {
    const { id: taskId } = mkTask();
    await put(taskId, "only");
    const [x, y] = await Promise.all([qm.claimForRun(taskId, "run-x"), qm.claimForRun(taskId, "run-y")]);
    expect([x, y].filter((r) => r !== null)).toHaveLength(1);
    expect((x ?? y)!.attempts).toBe(1);
  });

  test("holders of one task's lock run one at a time, in the order they asked; another task is not held up", async () => {
    const a = mkTask().id;
    const b = mkTask().id;
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = qm.withTaskQueue(a, async () => {
      log.push("first:start");
      await gate;
      log.push("first:end");
    });
    const second = qm.withTaskQueue(a, async () => {
      log.push("second:start");
    });
    await qm.withTaskQueue(b, async () => {
      log.push("other task");
    });
    expect(log).toEqual(["first:start", "other task"]);
    release();
    await Promise.all([first, second]);
    expect(log).toEqual(["first:start", "other task", "first:end", "second:start"]);
  });

  test("a holder that throws releases the lock for the next one", async () => {
    const taskId = mkTask().id;
    await expect(qm.withTaskQueue(taskId, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await qm.withTaskQueue(taskId, async (q) => (await q.list()).length)).toBe(0);
  });

  test("a message id of another task changes nothing through this task's queue", async () => {
    const t1 = mkTask().id;
    const t2 = mkTask().id;
    const row = await put(t1, "mine");
    const claimed = (await qm.claimForRun(t1, "r"))!;
    expect(claimed.id).toBe(row.id);
    expect(await qm.withTaskQueue(t2, (q) => q.markDelivered(row.id, "r"))).toBeNull();
    expect(await qm.withTaskQueue(t2, (q) => q.requeue(row.id))).toBeNull();
    expect(await qm.withTaskQueue(t2, (q) => q.markUncertain(row.id, "codex"))).toBeNull();
    expect((await dbm.queuedInputs.get(row.id))!.state).toBe("sending");
    await expect(qm.withTaskQueue(t2, (q) => q.enqueue({ taskId: t1, harnessId: null, source: "turn", raw: "x" }))).rejects.toThrow(/another task/);
  });

  test("startRunForMessage writes the run and moves the message to sending together, and refuses a message of another task", async () => {
    const t1 = mkTask();
    const t2 = mkTask();
    const msg = await put(t1.id, "first prompt", { source: "launch" });
    const run = makeRun(t1.id);
    const started = await qm.startRunForMessage(msg.id, { taskId: t1.id, taskPatch: { column: "running" }, run });
    expect(started).toMatchObject({ started: true, attempts: 1 });
    expect(runs.get(run.id)).not.toBeNull();
    expect(await dbm.queuedInputs.get(msg.id)).toMatchObject({ state: "sending", echoedRunId: run.id });
    const other = await put(t1.id, "second");
    const wrong = await qm.startRunForMessage(other.id, { taskId: t2.id, taskPatch: { column: "running" }, run: makeRun(t2.id) });
    expect(wrong).toEqual({ started: false, reason: "wrong-task" });
    expect((await dbm.queuedInputs.get(other.id))!.state).toBe("queued");
    // Self-cleaning: `bun test` shares one database across files, and a run left `running` is one more orphan for the next
    // file's `reconcileOrphans`.
    runs.update(run.id, { status: "succeeded", endedAt: Date.now(), exitCode: 0 });
  });

  test("markDelivered records the run that confirmed it, and a second call changes nothing", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "x");
    await qm.claimForRun(taskId, "run-1");
    expect(await qm.markDelivered(m.id, "run-1")).toMatchObject({ state: "delivered", deliveredRunId: "run-1" });
    expect(await qm.markDelivered(m.id, "run-2")).toMatchObject({ state: "delivered", deliveredRunId: "run-1" });
    expect(await qm.markDelivered("no-such-id")).toBeNull();
  });
});

describe("a Claude message is never uncertain (P10)", () => {
  test("markUncertain throws for Claude and leaves the message sending; it works for another agent", async () => {
    const taskId = mkTask().id;
    const claude = await put(taskId, "claude", { harnessId: "h-claude" });
    const codex = await put(taskId, "codex");
    await qm.claimForRun(taskId, "r1");
    await qm.claimForRun(taskId, "r2");
    await expect(qm.markUncertain(claude.id, qm.CLAUDE_AGENT_KIND)).rejects.toThrow(/P10/);
    // A kind that can't be told may be Claude's: refused too.
    await expect(qm.markUncertain(claude.id, null)).rejects.toThrow(/unknown/);
    await expect(qm.markUncertain(codex.id, "")).rejects.toThrow(/unknown/);
    expect((await dbm.queuedInputs.get(claude.id))!.state).toBe("sending");
    expect((await dbm.queuedInputs.get(codex.id))!.state).toBe("sending");
    expect((await qm.markUncertain(codex.id, "codex"))!.state).toBe("uncertain");
    expect(await qm.markUncertain("no-such-id", "codex")).toBeNull();
  });
});

describe("claimForRun is a compare-and-set", () => {
  test("a row someone else moved to sending between the read and the claim is not claimed twice: its launch count stays and the next waiting one is taken", async () => {
    const { queuedInputs: asyncQueue } = await import("./db-async.ts");
    const { id: taskId } = mkTask();
    const first = await put(taskId, "first");
    const second = await put(taskId, "second");
    const realList = asyncQueue.list;
    let interleaved = false;
    asyncQueue.list = (async (...args: Parameters<typeof realList>) => {
      const rows = await realList(...args);
      if (!interleaved) {
        interleaved = true;
        // A direct call outside the lock (the orchestrator has such sites) moves the row the claim just picked.
        await asyncQueue.markSending(first.id, "other-run");
      }
      return rows;
    }) as typeof realList;
    let claimed;
    try {
      claimed = await qm.claimForRun(taskId, "run-x", { sources: ["turn"] });
    } finally {
      asyncQueue.list = realList;
    }
    expect(claimed?.id).toBe(second.id);
    const afterFirst = (await dbm.queuedInputs.get(first.id))!;
    expect(afterFirst.echoedRunId).toBe("other-run");
    expect(afterFirst.attempts).toBe(1);
  });
});

describe("decideBootSweep (the rule)", () => {
  const { decideBootSweep } = qm;
  test("uncertain only for a known non-Claude agent whose run is not started again and no host serves; an unknown kind is orphaned", () => {
    expect(decideBootSweep({ agentKind: "codex", startsAgain: false, hostServes: false })).toBe("uncertain");
    expect(decideBootSweep({ agentKind: "codex", startsAgain: true, hostServes: false })).toBe("keep");
    expect(decideBootSweep({ agentKind: "codex", startsAgain: false, hostServes: true })).toBe("keep");
    // Claude's is never uncertain (P10), but it stays only while a run serves it; with none it goes to the tray.
    expect(decideBootSweep({ agentKind: "claude-code", startsAgain: false, hostServes: true })).toBe("keep");
    expect(decideBootSweep({ agentKind: "claude-code", startsAgain: true, hostServes: false })).toBe("keep");
    expect(decideBootSweep({ agentKind: "claude-code", startsAgain: false, hostServes: false })).toBe("orphan");
    // The kind can't be told and nothing serves it: nothing may guess, so the tray gets it.
    expect(decideBootSweep({ agentKind: null, startsAgain: false, hostServes: false })).toBe("orphan");
    expect(decideBootSweep({ agentKind: null, startsAgain: true, hostServes: false })).toBe("keep");
    expect(decideBootSweep({ agentKind: null, startsAgain: false, hostServes: true })).toBe("keep");
  });
});

/** Boot sweeps every task of the shared test database, so each test names the messages it owns; every other `sending` row reads as Claude's and is left alone. */
async function sweepOnly(
  ids: readonly string[],
  facts: (row: import("./queued-inputs.ts").QueuedInput) => import("./queued-inputs.ts").BootSweepFacts | Promise<import("./queued-inputs.ts").BootSweepFacts>,
) {
  const mine = new Set(ids);
  const result = await qm.bootSweep({
    facts: (row) => (mine.has(row.id) ? facts(row) : { agentKind: "claude-code", startsAgain: false, hostServes: true }),
  });
  return {
    uncertain: result.uncertain.filter((id) => mine.has(id)),
    orphaned: result.orphaned.filter((id) => mine.has(id)),
    kept: result.kept.filter((id) => mine.has(id)),
    failed: result.failed.filter((f) => mine.has(f.id)),
  };
}

describe("bootSweep", () => {
  test("after a crash a sending message becomes uncertain only where the run is not started again, and never for Claude", async () => {
    const taskId = mkTask().id;
    const claude = await put(taskId, "claude message", { harnessId: "h-claude" });
    const restarted = await put(taskId, "row 6 starts it again", { harnessId: "h-codex" });
    const served = await put(taskId, "a live host has it", { harnessId: "h-fx" });
    const lost = await put(taskId, "nothing will settle it", { harnessId: "h-cursor" });
    const unknownKind = await put(taskId, "harness gone", { harnessId: "h-gone" });
    const claudeNoRun = await put(taskId, "claude, its run was orphaned", { harnessId: "h-claude" });
    const waiting = await put(taskId, "still queued", { harnessId: "h-codex" });
    for (let i = 0; i < 6; i++) await qm.claimForRun(taskId, `run-${i}`);

    const kindOf: Record<string, string | null> = {
      [claude.id]: "claude-code",
      [claudeNoRun.id]: "claude-code",
      [restarted.id]: "codex",
      [served.id]: "fx",
      [lost.id]: "cursor",
      [unknownKind.id]: null,
    };
    const result = await sweepOnly([claude.id, claudeNoRun.id, restarted.id, served.id, lost.id, unknownKind.id], (row) => ({
      agentKind: kindOf[row.id] ?? null,
      startsAgain: row.id === restarted.id,
      hostServes: row.id === served.id || row.id === claude.id,
    }));

    expect(result.uncertain).toEqual([lost.id]);
    expect(result.orphaned.sort()).toEqual([claudeNoRun.id, unknownKind.id].sort());
    expect(result.kept.sort()).toEqual([claude.id, restarted.id, served.id].sort());
    const state = async (id: string) => (await dbm.queuedInputs.get(id))!.state;
    expect(await state(claude.id)).toBe("sending");
    expect(await state(restarted.id)).toBe("sending");
    expect(await state(served.id)).toBe("sending");
    expect(await state(lost.id)).toBe("uncertain");
    // The one whose kind can't be told is in the tray, not left sending forever.
    expect(await dbm.queuedInputs.get(unknownKind.id)).toBeNull();
    // A Claude message no run serves any more is in the tray too (never `uncertain`, P10, and never left spinning).
    expect(await dbm.queuedInputs.get(claudeNoRun.id)).toBeNull();
    expect(tasks.get(taskId)!.backlog.map((b) => b.text).sort()).toEqual(["claude, its run was orphaned", "harness gone"]);
    expect(await state(waiting.id)).toBe("queued");
  });

  test("a message whose facts cannot be read stays sending and is reported; the others are still swept", async () => {
    const taskId = mkTask().id;
    const bad = await put(taskId, "bad");
    const good = await put(taskId, "good");
    await qm.claimForRun(taskId, "r1");
    await qm.claimForRun(taskId, "r2");
    const result = await sweepOnly([bad.id, good.id], (row) => {
      if (row.id === bad.id) throw new Error("host lookup failed");
      return { agentKind: "codex", startsAgain: false, hostServes: false };
    });
    expect(result.failed).toEqual([{ id: bad.id, error: "host lookup failed" }]);
    expect(result.uncertain).toEqual([good.id]);
    expect((await dbm.queuedInputs.get(bad.id))!.state).toBe("sending");
  });

  test("a message that left sending between the read and the sweep is not touched", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "moved on");
    await qm.claimForRun(taskId, "r1");
    const result = await sweepOnly([m.id], async (row) => {
      // Something else settles it while boot is looking at the host.
      await dbm.queuedInputs.markDelivered(row.id, "r1");
      return { agentKind: "codex", startsAgain: false, hostServes: false };
    });
    expect(result.uncertain).toEqual([]);
    expect((await dbm.queuedInputs.get(m.id))!.state).toBe("delivered");
  });
});

describe("bootSweep, a message that moved on while its facts were read", () => {
  test("one that became delivered meanwhile is neither moved to the tray nor reported kept", async () => {
    const task = mkTask();
    const m = await put(task.id, "settled meanwhile", { harnessId: "h-gone" });
    await qm.claimForRun(task.id, "r1");
    const result = await sweepOnly([m.id], async (row) => {
      await dbm.queuedInputs.markDelivered(row.id, "r1");
      return { agentKind: null, startsAgain: false, hostServes: false };
    });
    expect(result).toEqual({ uncertain: [], orphaned: [], kept: [], failed: [] });
    expect((await dbm.queuedInputs.get(m.id))!.state).toBe("delivered");
    expect(tasks.get(task.id)!.backlog).toEqual([]);
  });

  test("one that went back to the queue meanwhile stays in it, and is not sent to the tray", async () => {
    const task = mkTask();
    const m = await put(task.id, "requeued meanwhile", { harnessId: "h-gone" });
    await qm.claimForRun(task.id, "r1");
    const result = await sweepOnly([m.id], async (row) => {
      await dbm.queuedInputs.requeue(row.id);
      return { agentKind: null, startsAgain: false, hostServes: false };
    });
    expect(result.orphaned).toEqual([]);
    expect((await dbm.queuedInputs.get(m.id))!.state).toBe("queued");
    expect(tasks.get(task.id)!.backlog).toEqual([]);
  });
});

describe("bootSweep and the lock", () => {
  test("the task's lock is free while the facts are being read: another owner can change the queue meanwhile", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "x");
    await qm.claimForRun(taskId, "r1");
    let ownerRan = false;
    const result = await sweepOnly([m.id], async () => {
      // Would wait forever if boot held the lock here.
      await qm.enqueueMessage({ taskId, harnessId: "h", source: "turn", raw: "typed during boot" });
      ownerRan = true;
      return { agentKind: "codex", startsAgain: false, hostServes: false };
    });
    expect(ownerRan).toBe(true);
    expect(result.uncertain).toEqual([m.id]);
    expect(await texts(taskId)).toContain("typed during boot");
  });
});

describe("a re-entrant use of the lock", () => {
  test("a call for the same task from inside the lock throws instead of waiting for itself; another task is fine", async () => {
    const a = mkTask().id;
    const b = mkTask().id;
    await expect(
      qm.withTaskQueue(a, async () => {
        await qm.listForTask(a);
      }),
    ).rejects.toThrow(/re-entrant/);
    // Through an await chain too.
    await expect(qm.withTaskQueue(a, async () => { await Promise.resolve(); await qm.enqueueMessage({ taskId: a, harnessId: null, source: "turn", raw: "x" }); })).rejects.toThrow(/re-entrant/);
    // The lock is released afterwards.
    expect(await qm.listForTask(a)).toEqual([]);
    // Another task's queue inside the lock is allowed (it is another lock).
    expect(await qm.withTaskQueue(a, async () => (await qm.listForTask(b)).length)).toBe(0);
  });
});

describe("May not have been delivered: send again and dismiss", () => {
  async function uncertainMessage(taskId: string, raw: string) {
    const m = await put(taskId, raw);
    await qm.claimForRun(taskId, "r");
    return (await qm.markUncertain(m.id, "codex"))!;
  }

  test("send again keeps who typed the message", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "mine", { typed: true });
    await qm.claimForRun(taskId, "r");
    await qm.markUncertain(m.id, "codex");
    expect(await qm.sendAgain(m.id)).toMatchObject({ state: "queued", typed: true });
  });

  test("send again returns an uncertain message to the queue in its place; dismiss removes it; neither touches another state", async () => {
    const taskId = mkTask().id;
    const u1 = await uncertainMessage(taskId, "u1");
    const u2 = await uncertainMessage(taskId, "u2");
    const waiting = await put(taskId, "waiting");

    expect(await qm.sendAgain(u1.id)).toMatchObject({ state: "queued", typed: false });
    expect(await texts(taskId)).toEqual(["u1", "u2", "waiting"]);
    expect(await qm.dismiss(u2.id)).toBe(true);
    expect(await texts(taskId)).toEqual(["u1", "waiting"]);

    // Only an uncertain message can be sent again or dismissed.
    expect(await qm.sendAgain(waiting.id)).toBeNull();
    expect(await qm.dismiss(waiting.id)).toBe(false);
    expect(await qm.dismiss(u1.id)).toBe(false);
    expect(await qm.sendAgain("no-such-id")).toBeNull();
    expect(await qm.dismiss("no-such-id")).toBe(false);
  });

  test("a message in flight (sending) can be neither sent again nor dismissed", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "in flight");
    await qm.claimForRun(taskId, "r-x");
    expect(await qm.dismiss(m.id)).toBe(false);
    expect(await qm.sendAgain(m.id)).toBeNull();
    expect((await dbm.queuedInputs.get(m.id))!.state).toBe("sending");
  });

  test("after send again the message is claimed like any other and keeps its launch count", async () => {
    const taskId = mkTask().id;
    const u = await uncertainMessage(taskId, "again");
    expect(u.attempts).toBe(1);
    await qm.sendAgain(u.id);
    const claimed = (await qm.claimForRun(taskId, "run-2"))!;
    expect(claimed).toMatchObject({ id: u.id, state: "sending", attempts: 2, echoedRunId: "run-2" });
  });

  test("removeQueued removes only a waiting message", async () => {
    const taskId = mkTask().id;
    const w = await put(taskId, "w");
    const s = await put(taskId, "s");
    await qm.claimForRun(taskId, "r"); // takes w
    expect(await qm.removeQueued(w.id)).toBe(false);
    expect(await qm.removeQueued(s.id)).toBe(true);
    expect(await texts(taskId)).toEqual(["w"]);
  });
});

describe("the tray (Stop, archive, a failed start)", () => {
  const tray = (taskId: string) => tasks.get(taskId)!.backlog.map((b) => b.text);

  test("while a host may read, waiting and uncertain messages move and a sending one stays; afterwards the rest follow", async () => {
    const task = mkTask();
    const inFlight = await put(task.id, "in flight");
    await qm.claimForRun(task.id, "r1");
    const unsure = await put(task.id, "unsure");
    await qm.claimForRun(task.id, "r2");
    await qm.markUncertain(unsure.id, "codex");
    await put(task.id, "waiting one");
    await put(task.id, "waiting two");

    const first = await qm.moveToTray(task.id, { hostMayRead: true });
    expect(first).toHaveLength(3);
    expect(first).not.toContain(inFlight.id);
    expect(tray(task.id)).toEqual(["unsure", "waiting one", "waiting two"]);
    expect(await texts(task.id)).toEqual(["in flight"]);
    expect((await dbm.queuedInputs.get(inFlight.id))!.state).toBe("sending");

    // The host is stopped now: the message it never read follows.
    expect(await qm.moveToTray(task.id, { hostMayRead: false })).toEqual([inFlight.id]);
    expect(tray(task.id)).toEqual(["in flight", "unsure", "waiting one", "waiting two"]);
    expect(await texts(task.id)).toEqual([]);
  });

  test("a text the tray already holds is not added twice, and its row still leaves the queue", async () => {
    const task = mkTask();
    await put(task.id, "same words");
    await put(task.id, "other words");
    dbm.backlog.add(task.id, { text: "same words" });
    await qm.moveToTray(task.id, { hostMayRead: true });
    expect(tray(task.id).sort()).toEqual(["other words", "same words"]);
    expect(await texts(task.id)).toEqual([]);
  });

  test("an empty queue moves nothing, and delivered messages stay as history", async () => {
    const task = mkTask();
    expect(await qm.moveToTray(task.id, { hostMayRead: true })).toEqual([]);
    expect(await qm.moveToTray(task.id, { hostMayRead: false })).toEqual([]);
    const d = await put(task.id, "done");
    await qm.claimForRun(task.id, "r");
    await qm.markDelivered(d.id, "r");
    expect(await qm.moveToTray(task.id, { hostMayRead: false })).toEqual([]);
    expect(tray(task.id)).toEqual([]);
  });

  test("clearQueue (a delete) removes the rows without a tray entry", async () => {
    const task = mkTask();
    await put(task.id, "a");
    await put(task.id, "b");
    expect(await qm.clearQueue(task.id)).toBe(2);
    expect(await texts(task.id)).toEqual([]);
    expect(tray(task.id)).toEqual([]);
  });
});

describe("T61: the queue as the one place a message waits", () => {
  const tray = (taskId: string) => tasks.get(taskId)!.backlog.map((b) => b.text);

  test("a steer the turn did not take goes back with keepEcho: its echo run stays; a plain requeue clears it", async () => {
    const taskId = mkTask().id;
    const steer = await put(taskId, "steer me", { source: "steer" });
    await qm.claimForRun(taskId, "run-echo");
    const kept = (await qm.requeue(steer.id, { keepEcho: true, front: true }))!;
    expect(kept).toMatchObject({ state: "queued", echoedRunId: "run-echo", deliveredRunId: null });
    const again = (await qm.claimForRun(taskId, "run-2"))!;
    expect(again.id).toBe(steer.id);
    const plain = (await qm.requeue(steer.id))!;
    expect(plain).toMatchObject({ state: "queued", echoedRunId: null });
  });

  test("releaseHold turns a task's held messages into ordinary turn messages, in their places, and touches no other source or task", async () => {
    const taskId = mkTask().id;
    const other = mkTask().id;
    await put(taskId, "typed one", { source: "swap-hold" });
    await put(taskId, "plain turn");
    await put(taskId, "typed two", { source: "swap-hold" });
    await put(other, "other held", { source: "swap-hold" });
    expect((await qm.waitingTurns(taskId)).map((r) => r.raw)).toEqual(["plain turn"]);
    expect(await qm.releaseHold(taskId)).toHaveLength(2);
    expect((await qm.waitingTurns(taskId)).map((r) => [r.raw, r.source])).toEqual([
      ["typed one", "turn"],
      ["plain turn", "turn"],
      ["typed two", "turn"],
    ]);
    expect((await qm.waitingTurns(other)).map((r) => r.raw)).toEqual([]);
    expect(await qm.releaseHold(taskId)).toEqual([]);
  });

  test("waitingTurns lists only queued turn and steer rows; moveWaitingToTray trays the chosen sources and leaves the rest", async () => {
    const taskId = mkTask().id;
    await put(taskId, "held", { source: "swap-hold" });
    await put(taskId, "turn a");
    await put(taskId, "steer b", { source: "steer" });
    const sendingRow = await put(taskId, "in flight");
    // A `sending` row is not waiting.
    await dbm.queuedInputs.markSending(sendingRow.id, "r-flight");
    expect((await qm.waitingTurns(taskId)).map((r) => r.raw)).toEqual(["turn a", "steer b"]);
    const moved = await qm.moveWaitingToTray(taskId, ["turn", "steer"]);
    expect(moved.map((r) => r.raw)).toEqual(["turn a", "steer b"]);
    expect(tray(taskId).sort()).toEqual(["steer b", "turn a"]);
    expect(await texts(taskId)).toEqual(["held", "in flight"]);
    expect((await qm.moveWaitingToTray(taskId, ["swap-hold"])).map((r) => r.raw)).toEqual(["held"]);
  });

  test("a steer handed back may go ahead of what waits; a launch message may not", async () => {
    const taskId = mkTask().id;
    await put(taskId, "waiting");
    await put(taskId, "handed back", { source: "steer", at: "front" });
    expect(await texts(taskId)).toEqual(["handed back", "waiting"]);
    await expect(put(taskId, "x", { source: "launch", at: "front" })).rejects.toThrow();
  });

  test("the tray keeps two identical sends of one batch, and skips only a text the tray held before it", async () => {
    const taskId = mkTask().id;
    dbm.backlog.add(taskId, { text: "already there" });
    await put(taskId, "twice");
    await put(taskId, "twice");
    await put(taskId, "already there");
    await qm.moveToTray(taskId, { hostMayRead: true });
    expect(tray(taskId).filter((t) => t === "twice")).toHaveLength(2);
    expect(tray(taskId).filter((t) => t === "already there")).toHaveLength(1);
    expect(await texts(taskId)).toEqual([]);
  });

  test("revokeDelivery puts a message its launch delivered back in the queue, only for the run that delivered it", async () => {
    const taskId = mkTask().id;
    const m = await put(taskId, "never read");
    await qm.claimForRun(taskId, "run-stopped");
    await qm.markDelivered(m.id, "run-stopped");
    expect(await qm.revokeDelivery(m.id, "another-run")).toBeNull();
    expect((await dbm.queuedInputs.get(m.id))!.state).toBe("delivered");
    expect(await qm.revokeDelivery(m.id, "run-stopped")).toMatchObject({ state: "queued", echoedRunId: null, deliveredRunId: null });
    expect(await qm.revokeDelivery(m.id, "run-stopped")).toBeNull(); // no longer delivered
    expect(await texts(taskId)).toEqual(["never read"]);
  });
});

describe("S23: a steer and the queue pump never both take one message", () => {
  test("a steer saved as sending is never claimable by a pump running at the same time", async () => {
    for (let i = 0; i < 20; i++) {
      const taskId = mkTask().id;
      // The pump polls the queue the whole time the steer is being saved.
      let stop = false;
      const claimed: string[] = [];
      const pump = (async () => {
        while (!stop) {
          const got = await qm.claimForRun(taskId, "run-pump", { sources: ["turn", "steer"] });
          if (got) claimed.push(got.id);
          await new Promise((r) => setTimeout(r, 0));
        }
      })();
      const steer = await qm.enqueueSending({ taskId, harnessId: "h-fx", source: "steer", raw: "steer me" }, "run-live");
      stop = true;
      await pump;
      expect(steer).toMatchObject({ state: "sending", echoedRunId: "run-live", attempts: 1 });
      expect(claimed).toEqual([]); // the steer was never in the queue for the pump
    }
  });

  test("enqueueSending moves the row from queued only, and a task that is gone gets nothing", async () => {
    const taskId = mkTask().id;
    const steer = await qm.enqueueSending({ id: "fixed-steer-id", taskId, harnessId: "h-fx", source: "steer", raw: "again" }, "run-1");
    expect(steer!.state).toBe("sending");
    // The same id saved again is the stored row, which is already sending: not taken a second time.
    expect(await qm.enqueueSending({ id: "fixed-steer-id", taskId, harnessId: "h-fx", source: "steer", raw: "again" }, "run-2")).toBeNull();
    expect((await dbm.queuedInputs.get("fixed-steer-id"))).toMatchObject({ echoedRunId: "run-1", attempts: 1 });
    expect(await qm.enqueueSending({ taskId: "no-such-task", harnessId: null, source: "steer", raw: "x" }, "run-1")).toBeNull();
  });

  test("markSending goes through the task's lock and refuses another task's message", async () => {
    const a = mkTask().id;
    const b = mkTask().id;
    const m = await put(a, "mine");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = qm.withTaskQueue(a, async () => {
      order.push("holder-start");
      await gate;
      order.push("holder-end");
    });
    const marking = qm.markSending(m.id, "run-x").then(() => order.push("marked"));
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(["holder-start"]); // waits for the lock
    release();
    await holder;
    await marking;
    expect(order).toEqual(["holder-start", "holder-end", "marked"]);
    expect(await qm.withTaskQueue(b, (q) => q.markSending(m.id, "run-y"))).toBeNull();
  });
});

describe("S23: every queue write goes through the per-task lock", () => {
  test("no production file but queued-inputs.ts writes a queued_inputs row directly", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const root = path.join(import.meta.dir, "..");
    const writes = /\bqueuedInputs\s*\.\s*(enqueue|markSending|setState|claimNext|markDelivered|markUncertain|requeue|remove|moveToBacklog|releaseHold|deleteForTask|reorder|revokeDelivery|sweepAfterCrash|startRunWithMessage)\s*\(/;
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name === "node_modules" || name === "db-core") continue;
          walk(full);
        } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== "queued-inputs.ts") {
          readFileSync(full, "utf8").split("\n").forEach((line, i) => {
            if (writes.test(line) && !line.trimStart().startsWith("//")) offenders.push(`${path.relative(root, full)}:${i + 1}`);
          });
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
