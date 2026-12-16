/**
 * What Cursor, Antigravity and fx share on an agent host (acp-turn.ts, docs/plans/agent-host-claude-sdk.md 3.3 rows 5 to 8,
 * P10, P20): the one start-again after a host that never read the prompt (including a run that has its own supervisor), the
 * run a lost host fails or orphans, the steer that is delivered when the agent took it, and the registry the quit paths read.
 * Handles and transports are plain objects: no host process, the real in-process database for the messages.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRun, makeTask } from "./db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

// Top level, before any import that opens the database.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-acp-turn-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;

const dbm = await import("./db.ts");
// The rows this file adds would be read by later files of the same process (S60).
const dropNewTasks = snapshotTestTasks(dbm.db);
const qm = await import("./queued-inputs.ts");
const turn = await import("./acp-turn.ts");
const { openHostLog } = await import("./host/log.ts");
const { ensureHostsDir, hostPaths } = await import("./host/paths.ts");
const oneshot = await import("./oneshot-turn.ts");
const { SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
type RunEventStream = import("../shared/types.ts").RunEventStream;

afterAll(() => {
  dropNewTasks();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

interface FakeTransport {
  restartNeeded: Promise<string>;
  exited: Promise<unknown>;
  onGone(cb: () => void): void;
}

/** A transport the test drives by hand: `restart()` is the host that never read its prompt, `gone()` a host verified dead. */
function fakeTransport(): { transport: FakeTransport; restart(): void; gone(): void } {
  let restart!: (v: string) => void;
  const restartNeeded = new Promise<string>((res) => {
    restart = res;
  });
  const callbacks: Array<() => void> = [];
  return {
    transport: { restartNeeded, exited: new Promise(() => undefined), onGone: (cb) => void callbacks.push(cb) },
    restart: () => restart("never read"),
    gone: () => callbacks.forEach((cb) => cb()),
  };
}

/** A driver agent whose `done` the test settles by hand. */
function fakeAgent() {
  let resolve!: (code: number) => void;
  const done = new Promise<number>((res) => {
    resolve = res;
  });
  const steers: Array<[string, string | undefined]> = [];
  const a = {
    killed: 0,
    disposed: 0,
    steers,
    done,
    resolve,
    kill() { a.killed += 1; },
    dispose() { a.disposed += 1; },
    steer: (line: string, msg?: string) => {
      steers.push([line, msg]);
      return true;
    },
  };
  return a;
}

function chunks() {
  const rows: Array<{ stream: RunEventStream; data: string }> = [];
  return { rows, onChunk: (stream: RunEventStream, data: string) => rows.push({ stream, data }) };
}

/** A task, a run and the message that started it, `sending`. */
async function sendingMessage(kind: "cursor" | "fx" | "antigravity" = "fx") {
  const task = makeTask({ agent: kind });
  dbm.tasks.insert(task);
  const msg = await qm.enqueueMessage({ taskId: task.id, harnessId: `h-${kind}`, source: "launch", raw: "go" });
  if (!msg) throw new Error("enqueue returned null");
  const run = makeRun(task.id, { agent: kind, tmuxSession: null });
  const started = await qm.startRunForMessage(msg.id, { taskId: task.id, taskPatch: { column: "running", runId: run.id }, run });
  if (!started.started) throw new Error("start refused");
  return { task, msg, run };
}

/** A steer saved for the run, `sending`, as the orchestrator saves it before the line goes out. */
async function savedSteer(taskId: string, runId: string, raw: string) {
  const row = await qm.enqueueMessage({ taskId, harnessId: "h-fx", source: "steer", raw, expanded: raw });
  if (!row) throw new Error("enqueue returned null");
  expect(await dbm.queuedInputs.markSending(row.id, runId)).toBeTruthy();
  return row;
}

const dd = (): string => DATA_DIR;
const never = (ms = 60): Promise<"pending"> => new Promise((r) => setTimeout(() => r("pending"), ms));

async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(`waitUntil: ${what} not met within ${timeoutMs}ms`);
    await Bun.sleep(10);
  }
}

describe("superviseAcp", () => {
  test("a driver's end is the run's end, with its code", async () => {
    const { run, msg } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const c = chunks();
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbbb1" }, onChunk: c.onChunk, steerShape: "sync",
    });
    agent.resolve(3);
    expect(await sup.done).toBe(3);
    expect(sup.hostId).toBe("bbbbbbbbbbb1");
  });

  test("a host that never read the prompt is started again once, and the new run's own supervisor ends it: its stop, kill and end are the run's", async () => {
    const { run, msg } = await sendingMessage();
    const first = fakeAgent();
    const t = fakeTransport();
    const c = chunks();
    const inner = fakeAgent();
    const innerT = fakeTransport();
    const innerSup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: `${run.id}-inner`, messageId: null,
      first: { agent: inner, transport: innerT.transport as never, hostId: "bbbbbbbbbbb3" }, onChunk: c.onChunk, steerShape: "sync",
    });
    let restarts = 0;
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent: first, transport: t.transport as never, hostId: "bbbbbbbbbbb2" }, onChunk: c.onChunk, steerShape: "sync",
      restart: async () => {
        restarts += 1;
        return innerSup;
      },
    });
    t.restart();
    await Bun.sleep(80);
    expect(restarts).toBe(1);
    expect(first.disposed).toBe(1);
    expect(sup.hostId).toBe("bbbbbbbbbbb3");
    // The first handle's end no longer counts; the new run's does.
    first.resolve(9);
    expect(await Promise.race([sup.done, never()])).toBe("pending");
    sup.kill();
    expect(inner.killed).toBe(1);
    inner.resolve(0);
    expect(await sup.done).toBe(0);
  });

  test("M9: a Stop while the new host starts ends that host and settles the run (it is never left running unobserved)", async () => {
    const { run, msg } = await sendingMessage();
    const first = fakeAgent();
    const t = fakeTransport();
    const inner = fakeAgent();
    const innerT = fakeTransport();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const sup = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent: first, transport: t.transport as never, hostId: "bbbbbbbbbb11" }, onChunk: chunks().onChunk, steerShape: null,
      restart: async () => {
        await gate; // the new host is still starting when the user presses Stop
        return { agent: inner, transport: innerT.transport as never, hostId: "bbbbbbbbbb12" };
      },
    });
    t.restart();
    await Bun.sleep(40);
    sup.kill();
    release();
    inner.resolve(1);
    expect(await Promise.race([sup.done, never(300)])).toBe(1);
    expect(inner.killed).toBe(1);
    expect(inner.disposed).toBe(0);
  });

  test("S1: a Stop with the host unknown ends it by force and settles the run; a host that cannot be ended leaves the run to its own end", async () => {
    const { run, msg } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const forced: string[] = [];
    const sup = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbb21" }, onChunk: chunks().onChunk, steerShape: null,
      forceEnd: async (id) => {
        forced.push(id);
        return true;
      },
    });
    sup.kill();
    expect(await Promise.race([sup.done, never(300)])).toBe(1);
    expect(forced).toEqual(["bbbbbbbbbb21"]);

    const b = await sendingMessage();
    const stuck = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: b.run.taskId, runId: b.run.id, messageId: b.msg.id,
      first: { agent: fakeAgent(), transport: fakeTransport().transport as never, hostId: "bbbbbbbbbb22" }, onChunk: chunks().onChunk, steerShape: null,
      forceEnd: async () => false,
    });
    stuck.kill();
    expect(await Promise.race([stuck.done, never(150)])).toBe("pending");
  });

  /** A live process the host's log names as its agent under another command line: it cannot be verified or ended. */
  async function unverifiedAgentOf(hostId: string): Promise<ReturnType<typeof Bun.spawn>> {
    const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const { readProcId } = await import("./host/process-tree.ts");
    let got: Awaited<ReturnType<typeof readProcId>> = null;
    for (let i = 0; i < 100 && (got === null || got === "lookup-failed" || !got.cmd.includes("sleep")); i += 1) {
      await Bun.sleep(20);
      got = await readProcId(child.pid);
    }
    if (got === null || got === "lookup-failed") throw new Error("cannot read the sleeper");
    ensureHostsDir(DATA_DIR);
    writeFileSync(hostPaths(DATA_DIR, hostId).log, `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: got.pid, start: got.start, cmd: "claude --recorded" } })}\n`, { mode: 0o600 });
    return child;
  }

  /** Poll `check` until it holds (N54: a step of a test is placed by what the supervisor did, never by the clock). */
  async function waitFor(check: () => boolean, what: string, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  /** The status a stopped run says when it waits for an agent it cannot verify gone (`settleStopped`). */
  const waitsForAgent = (rows: Array<{ stream: RunEventStream; data: string }>): boolean => rows.some((r) => r.stream === "status" && r.data.includes("it may still be working"));

  test("N50: a Stop pressed while the leftovers of a host that never read its prompt are ended starts nothing, and settles once the agent is gone", async () => {
    const { run, msg } = await sendingMessage();
    const agent = await unverifiedAgentOf("bbbbbbbbbb31");
    try {
      const first = fakeAgent();
      const t = fakeTransport();
      const c = chunks();
      let restarts = 0;
      let settled = false;
      // The leftovers wait polls through `sleep`: its first call is the positive signal that the wait has begun (N54).
      let leftoverWaitBegan = false;
      const leftoverWait = {
        unverifiedWaitMs: 1_200,
        retryMs: 50,
        sleep: (ms: number): Promise<void> => {
          leftoverWaitBegan = true;
          return new Promise((r) => setTimeout(r, ms));
        },
      };
      const sup = turn.superviseAcp({
        kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
        first: { agent: first, transport: t.transport as never, hostId: "bbbbbbbbbb31" }, onChunk: c.onChunk, steerShape: "sync",
        leftoverWait, forceEnd: async () => false,
        restart: async () => {
          restarts += 1;
          return null;
        },
      });
      void sup.done.then(() => (settled = true), () => (settled = true));
      t.restart(); // startAgain begins: it waits (up to 1.2 s) for the agent it cannot verify
      await waitFor(() => leftoverWaitBegan, "the leftovers wait of startAgain to begin");
      sup.kill(); // the Stop comes in during that wait
      // The wait ends (the agent is still not verified), and the run says it waits for its agent, or (a regression) settles.
      await waitFor(() => waitsForAgent(c.rows) || settled || restarts > 0, "startAgain to pass its leftovers wait");
      // Nothing is started for a stopped run, and it is not settled while its agent may be working.
      expect({ restarts, done: await Promise.race([sup.done, never(50)]) }).toEqual({ restarts: 0, done: "pending" });
      agent.kill();
      await agent.exited;
      expect(await Promise.race([sup.done, never(3_000)])).toBe(1);
    } finally {
      agent.kill();
    }
  }, 20_000);

  test("N50: a Stop pressed while the new host starts, when it fails to start, settles only once the old agent is gone", async () => {
    const { run, msg } = await sendingMessage();
    const agent = await unverifiedAgentOf("bbbbbbbbbb32");
    try {
      const first = fakeAgent();
      const t = fakeTransport();
      const c = chunks();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      let restarts = 0;
      let settled = false;
      const sup = turn.superviseAcp({
        kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
        first: { agent: first, transport: t.transport as never, hostId: "bbbbbbbbbb32" }, onChunk: c.onChunk, steerShape: "sync",
        leftoverWait: { unverifiedWaitMs: 100, retryMs: 50 }, forceEnd: async () => false,
        restart: async () => {
          restarts += 1; // the leftovers wait is over and no Stop had come in: the new host is starting
          await gate;
          return null; // the start failed
        },
      });
      void sup.done.then(() => (settled = true), () => (settled = true));
      t.restart();
      await waitFor(() => restarts === 1, "the new host to start (the leftovers wait is over, the start is held)"); // N54: not a sleep
      sup.kill();
      release();
      // The failed start with a Stop pending waits for the old agent (it says so), or (a regression) settles at once.
      await waitFor(() => waitsForAgent(c.rows) || settled, "the stopped run to wait for its agent");
      expect({ restarts, done: await Promise.race([sup.done, never(50)]) }).toEqual({ restarts: 1, done: "pending" });
      agent.kill();
      await agent.exited;
      expect(await Promise.race([sup.done, never(3_000)])).toBe(1);
    } finally {
      agent.kill();
    }
  }, 20_000);

  test("a host verified dead with no end in its log, and a prompt never sent, is started again; one that was sent is not, and a run at boot is orphaned instead of failed", async () => {
    // Sent: the log holds no `sent` record in these tests (no host files), so a message the log never shows is "not read".
    const a = await sendingMessage();
    const t = fakeTransport();
    const c = chunks();
    let restarts = 0;
    const inner = fakeAgent();
    const innerT = fakeTransport();
    const sup = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: a.run.taskId, runId: a.run.id, messageId: a.msg.id,
      first: { agent: fakeAgent(), transport: t.transport as never, hostId: "bbbbbbbbbbb4" }, onChunk: c.onChunk, steerShape: null,
      restart: async () => {
        restarts += 1;
        return { agent: inner, transport: innerT.transport as never, hostId: "bbbbbbbbbbb5" };
      },
    });
    t.gone();
    await Bun.sleep(80);
    expect(restarts).toBe(1);
    expect(sup.hostId).toBe("bbbbbbbbbbb5");
    inner.resolve(0);
    expect(await sup.done).toBe(0);

    // No way to start it again (no `restart`): at boot it is orphaned and its `done` never settles.
    const b = await sendingMessage();
    const tb = fakeTransport();
    let orphaned = 0;
    const boot = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: b.run.taskId, runId: b.run.id, messageId: b.msg.id,
      first: { agent: fakeAgent(), transport: tb.transport as never, hostId: "bbbbbbbbbbb6" }, onChunk: chunks().onChunk, steerShape: null,
      onOrphan: () => { orphaned += 1; },
    });
    tb.gone();
    await Bun.sleep(80);
    expect(orphaned).toBe(1);
    expect(await Promise.race([boot.done, never()])).toBe("pending");

    // While the core lives: the same "session ended" failure the old drivers gave, exit code 1.
    const d = await sendingMessage();
    const td = fakeTransport();
    const cd = chunks();
    const live = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: d.run.taskId, runId: d.run.id, messageId: d.msg.id,
      first: { agent: fakeAgent(), transport: td.transport as never, hostId: "bbbbbbbbbbb7" }, onChunk: cd.onChunk, steerShape: null,
    });
    td.gone();
    expect(await live.done).toBe(1);
    expect(cd.rows.some((r) => r.stream === "status" && r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(true);
  });

  test("N55 (sibling): a dead host whose log cannot be read never has its message started again; a log that reads again within the retries is judged by what it says", async () => {
    ensureHostsDir(dd());
    // Stays unreadable (the log path is a directory: it opens, then fails to read with EISDIR, as in the registry N37 tests).
    const a = await sendingMessage();
    const ta = fakeTransport();
    const ca = chunks();
    let restartsA = 0;
    const hostA = "55aa00000001";
    mkdirSync(hostPaths(dd(), hostA).log, { recursive: true });
    const supA = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: a.run.taskId, runId: a.run.id, messageId: a.msg.id,
      first: { agent: fakeAgent(), transport: ta.transport as never, hostId: hostA }, onChunk: ca.onChunk, steerShape: null,
      leftoverWait: { unverifiedWaitMs: 0, retryMs: 5 },
      restart: async () => {
        restartsA += 1;
        return { agent: fakeAgent(), transport: fakeTransport().transport as never, hostId: "55aa00000002" };
      },
    });
    ta.gone();
    // Given up (the "session ended" failure of a live core), never started again: the log may hold the message as sent.
    let codeA = null as number | null;
    void supA.done.then((code) => {
      codeA = code;
    });
    await waitUntil(() => codeA !== null || restartsA > 0, 5_000, "the run to be given up, or started again");
    expect({ restartsA, codeA }).toEqual({ restartsA: 0, codeA: 1 });
    expect(ca.rows.some((r) => r.stream === "status" && r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(true);

    // Unreadable when the host is found gone, readable (and without a `sent` record) at the next read: started again, once.
    const b = await sendingMessage();
    const tb = fakeTransport();
    let restartsB = 0;
    const hostB = "55aa00000003";
    const logB = hostPaths(dd(), hostB).log;
    mkdirSync(logB, { recursive: true });
    const inner = fakeAgent();
    const supB = turn.superviseAcp({
      kind: "cursor", dataDir: dd(), taskId: b.run.taskId, runId: b.run.id, messageId: b.msg.id,
      first: { agent: fakeAgent(), transport: tb.transport as never, hostId: hostB }, onChunk: chunks().onChunk, steerShape: null,
      leftoverWait: { unverifiedWaitMs: 0, retryMs: 40 },
      restart: async () => {
        restartsB += 1;
        return { agent: inner, transport: fakeTransport().transport as never, hostId: "55aa00000004" };
      },
    });
    tb.gone();
    await Bun.sleep(10);
    rmSync(logB, { recursive: true });
    writeFileSync(logB, "", { mode: 0o600 });
    await waitUntil(() => restartsB === 1, 5_000, "the run to be started again once the log reads");
    expect(supB.hostId).toBe("55aa00000004");
    inner.resolve(0);
    expect(await supB.done).toBe(0);
    expect(restartsB).toBe(1);
    rmSync(hostPaths(dd(), hostA).log, { recursive: true, force: true });
    rmSync(logB, { force: true });
  });

  test("a steer is declined without its saved message; one fx keeps is delivered when the turn ends and one it handed back is not", async () => {
    const { run, msg, task } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbbb8" }, onChunk: chunks().onChunk, steerShape: "sync",
    });
    expect(sup.steer!("no message", undefined)).toBe(false);
    expect(agent.steers).toEqual([]);

    const kept = await savedSteer(task.id, run.id, "kept");
    const handedBack = await savedSteer(task.id, run.id, "handed back");
    expect(sup.steer!("kept", kept.id)).toBe(true);
    expect(sup.steer!("handed back", handedBack.id)).toBe(true);
    // The agent handed one back: the orchestrator put it in the queue again before the end.
    await dbm.queuedInputs.requeue(handedBack.id);
    // Written is not taken: nothing is delivered while the turn runs.
    await Bun.sleep(300);
    expect((await dbm.queuedInputs.get(kept.id))?.state).toBe("sending");

    agent.resolve(0);
    await sup.done;
    await sup.deliverSteers();
    expect((await dbm.queuedInputs.get(kept.id))?.state).toBe("delivered");
    expect((await dbm.queuedInputs.get(kept.id))?.deliveredRunId).toBe(run.id);
    expect((await dbm.queuedInputs.get(handedBack.id))?.state).toBe("queued");
  });

  test("an Antigravity steer is delivered once the agent answers that it took it, and stays `sending` when it refused", async () => {
    const { run, msg, task } = await sendingMessage("antigravity");
    let answer = true;
    const agent = { ...fakeAgent(), steer: async () => answer };
    const t = fakeTransport();
    const sup = turn.superviseAcp({
      kind: "antigravity", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbbb9" }, onChunk: chunks().onChunk, steerShape: "acked",
    });
    const taken = await savedSteer(task.id, run.id, "taken");
    expect(await sup.steerAcked!("taken", taken.id)).toBe(true);
    expect((await dbm.queuedInputs.get(taken.id))?.state).toBe("delivered");
    answer = false;
    const refused = await savedSteer(task.id, run.id, "refused");
    expect(await sup.steerAcked!("refused", refused.id)).toBe(false);
    expect((await dbm.queuedInputs.get(refused.id))?.state).toBe("sending");
    expect(await sup.steerAcked!("no message", undefined)).toBe(false);
    agent.resolve(0);
    await sup.done;
  });

  test("a steer saved before the core ended is delivered at the end of the turn, from `pendingSteers`", async () => {
    const { run, msg, task } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const before = await savedSteer(task.id, run.id, "before the restart");
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbb10" }, onChunk: chunks().onChunk, steerShape: "sync",
      pendingSteers: [before.id],
    });
    agent.resolve(0);
    await sup.done;
    expect((await dbm.queuedInputs.get(before.id))?.state).toBe("sending");
    await sup.deliverSteers();
    expect((await dbm.queuedInputs.get(before.id))?.state).toBe("delivered");
  });

  test("a live run is known to the quit paths until its end, and a detach lets go of its driver without ending it", async () => {
    const { run, msg } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId: "bbbbbbbbbb11" }, onChunk: chunks().onChunk, steerShape: "sync",
    });
    expect(oneshot.oneshotTaskActive(run.taskId)).toBe(true);
    expect(oneshot.detachLiveOneshotHosts()).toBeGreaterThanOrEqual(1);
    expect(agent.disposed).toBeGreaterThanOrEqual(1);
    expect(agent.killed).toBe(0);
    agent.resolve(0);
    await sup.done;
    await Bun.sleep(20);
    expect(oneshot.oneshotTaskActive(run.taskId)).toBe(false);
  });
});

// S53, as for a one-shot run: a Stop on a lost host settles the run once the agent that host started is verified gone.
describe.skipIf(process.platform === "win32")("superviseAcp: a Stop on a lost host", () => {
  for (const [name, stopFirst] of [["pressed before the host is found gone", true], ["pressed while the dead host's leftovers are ended", false]] as const) {
    test(`${name}: the run stays open while the agent may be working, then settles`, async () => {
      const { readProcId } = await import("./host/process-tree.ts");
      const hostId = stopFirst ? "bbbbbbbbbbc1" : "bbbbbbbbbbc2";
      const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      try {
        await Bun.sleep(100);
        const real = await readProcId(child.pid);
        if (real === null || real === "lookup-failed") throw new Error("cannot read the sleeper");
        mkdirSync(path.join(dd(), "hosts"), { recursive: true, mode: 0o700 });
        // The recorded command line is not the process's: it cannot be verified, so it is never signalled.
        writeFileSync(path.join(dd(), "hosts", `${hostId}.log`), `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: child.pid, start: real.start, cmd: "fx --recorded" } })}\n`, { mode: 0o600 });
        const { run } = await sendingMessage();
        const agent = fakeAgent();
        const t = fakeTransport();
        const c = chunks();
        const sup = turn.superviseAcp({
          kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null,
          first: { agent, transport: t.transport as never, hostId }, onChunk: c.onChunk, steerShape: "sync",
          leftoverWait: { unverifiedWaitMs: 500, retryMs: 100 },
        } as never);
        let code: number | "pending" = "pending";
        void sup.done.then((n) => (code = n));
        if (stopFirst) sup.kill();
        t.gone();
        if (!stopFirst) {
          await Bun.sleep(100);
          sup.kill();
        }
        await Bun.sleep(1_500);
        expect(code as number | "pending").toBe("pending");
        expect(c.rows.map((r) => r.data).join("\n")).toContain("may still be working");
        child.kill();
        await child.exited;
        expect(await Promise.race([sup.done, never(5_000)])).toBe(1);
      } finally {
        child.kill();
      }
    }, 15_000);
  }
});

describe("a message whose command failed on the host after it was acked", () => {
  test("an `err` record that names it puts it back in the queue; a `sent` one is delivered; neither is waited on for ever", async () => {
    ensureHostsDir(DATA_DIR);
    const hostId = "cccccccccc01";
    const log = openHostLog(hostPaths(DATA_DIR, hostId).log);
    const { run, msg, task } = await sendingMessage();
    const agent = fakeAgent();
    const t = fakeTransport();
    const steerA = await savedSteer(task.id, run.id, "never written");
    const steerB = await savedSteer(task.id, run.id, "written");
    const sup = turn.superviseAcp({
      kind: "fx", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: msg.id,
      first: { agent, transport: t.transport as never, hostId }, onChunk: chunks().onChunk, steerShape: null,
      pendingMessages: [steerA.id, steerB.id], deliveryPollMs: 20,
    });
    // The host acked the commands, then could not write the first one to the agent: an `err` that names it, and no `sent`.
    log.append({ k: "err", line: "[host] command stdin-line failed: the agent's stdin is closed", msg: steerA.id });
    log.append({ k: "sent", method: "session/prompt", msg: steerB.id });
    await waitFor(async () => (await dbm.queuedInputs.get(steerA.id))?.state === "queued", "the unsent message to wait in the queue again");
    await waitFor(async () => (await dbm.queuedInputs.get(steerB.id))?.state === "delivered", "the sent message to be delivered");
    expect((await dbm.queuedInputs.get(msg.id))?.state).toBe("sending"); // the run's own message has no record yet: still waiting for one
    agent.resolve(0);
    await sup.done;
    log.close();
  });
});

async function waitFor(fn: () => Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(15);
  }
}

describe("refusedAcpAgent", () => {
  test("ends the run with exit code 1 at once, has no host, and stops at once", async () => {
    const a = turn.refusedAcpAgent("antigravity");
    expect(await a.done).toBe(1);
    expect(a.hostId).toBe("");
    expect(await a.stop()).toBe(true);
    await a.deliverSteers();
  });
});
