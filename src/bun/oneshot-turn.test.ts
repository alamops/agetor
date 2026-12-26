/**
 * What every one-shot kind on an agent host shares when a turn starts (oneshot-turn.ts, docs/plans/agent-host-claude-sdk.md
 * 3.3 rows 6 and 8, P10, P20): the launch that waits for a host slot, the one start-again after a host that never
 * started its agent, the message that becomes `uncertain` when the agent may have taken it, the run a lost host fails
 * or orphans, and the registry the quit paths read. Handles are plain objects here: no host process, the real
 * in-process database for the messages.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRun, makeTask } from "./db-rpc-test-util.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";
import { rejectionMessage, rejectionOf } from "./rejection-test-util.ts";

// Top level, before any import that opens the database.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-oneshot-turn-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;

const dbm = await import("./db.ts");
// The rows this file adds would be read by later files of the same process (S60).
const dropNewTasks = snapshotTestTasks(dbm.db);
const qm = await import("./queued-inputs.ts");
const turn = await import("./oneshot-turn.ts");
const { OneshotHostLostError } = await import("./oneshot-host.ts");
const { HostLaunchRefusedError } = await import("./host/launcher.ts");
const { hostPaths } = await import("./host/paths.ts");
const { STARTING_GRACE_MS } = await import("./host/registry.ts");
const { SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
type RunEventStream = import("../shared/types.ts").RunEventStream;

afterAll(() => {
  dropNewTasks();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

type OneshotHandle = import("./oneshot-turn.ts").OneshotHandle;
type FakeHandle = OneshotHandle & { killed: number; stopped: number; detached: number };

/** A handle whose `done` the test settles by hand. */
function fakeHandle(hostId: string): FakeHandle & { resolve(code: number): void; reject(err: unknown): void } {
  let resolve!: (code: number) => void;
  let reject!: (err: unknown) => void;
  const done = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  done.catch(() => undefined);
  const h = {
    killed: 0,
    stopped: 0,
    detached: 0,
    hostId,
    done,
    resolve,
    reject,
    kill() { h.killed += 1; },
    stop() { h.stopped += 1; return Promise.resolve(true); },
    detach() { h.detached += 1; },
  };
  return h;
}

function chunks() {
  const rows: Array<{ stream: RunEventStream; data: string }> = [];
  return { rows, onChunk: (stream: RunEventStream, data: string) => rows.push({ stream, data }) };
}

const lost = (hostId: string, sawStarting: boolean, sawLaunched: boolean): InstanceType<typeof OneshotHostLostError> =>
  new OneshotHostLostError(hostId, "test", sawStarting, sawLaunched);

/** A task, a run and the message that started it, `sending`. */
async function sendingMessage(kind: "codex" | "gemini" = "codex") {
  const task = makeTask({ agent: kind });
  dbm.tasks.insert(task);
  const msg = await qm.enqueueMessage({ taskId: task.id, harnessId: `h-${kind}`, source: "turn", raw: "go" });
  if (!msg) throw new Error("enqueue returned null");
  const run = makeRun(task.id, { agent: kind, tmuxSession: null });
  const started = await qm.startRunForMessage(msg.id, { taskId: task.id, taskPatch: { column: "running", runId: run.id }, run });
  if (!started.started) throw new Error("start refused");
  return { task, msg, run };
}

const never = (ms = 60): Promise<"pending"> => new Promise((r) => setTimeout(() => r("pending"), ms));
const dd = (): string => DATA_DIR;

describe("launchWhenFree", () => {
  test("a launch the registry refuses is tried again until the previous host has left", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const got = await turn.launchWhenFree(
      async () => {
        calls += 1;
        if (calls < 3) throw new HostLaunchRefusedError("host-alive", "h-old");
        return "launched";
      },
      { sleep: async (ms) => void sleeps.push(ms), stepMs: 7 },
    );
    expect(got).toBe("launched");
    expect(calls).toBe(3);
    expect(sleeps).toEqual([7, 7]);
  });

  test("any other failure goes up at once, without a second try", async () => {
    let calls = 0;
    expect(await rejectionMessage(
      turn.launchWhenFree(async () => {
        calls += 1;
        throw new Error("no such binary");
      }, { sleep: async () => undefined })
    )).toContain("no such binary");
    expect(calls).toBe(1);
  });

  test("a host that never leaves is reported after the wait, not forever", async () => {
    let clock = 0;
    let calls = 0;
    expect(await rejectionOf(
      turn.launchWhenFree(
        async () => {
          calls += 1;
          throw new HostLaunchRefusedError("host-unverified", "h-old");
        },
        { maxMs: 1000, stepMs: 400, now: () => clock, sleep: async (ms) => void (clock += ms) },
      )
    )).toBeInstanceOf(HostLaunchRefusedError);
    expect(calls).toBe(4);
  });
});

describe("superviseOneshot", () => {
  test("a host that ended before it started its agent is started again once, with the same run, and the new host's end is the run's", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    const second = fakeHandle("aaaaaaaaaaa2");
    let restarts = 0;
    const c = chunks();
    const agent = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: null,
      first,
      onChunk: c.onChunk,
      restart: async () => {
        restarts += 1;
        return second;
      },
    });
    expect(turn.__liveOneshotRunIdsForTest()).toContain(run.id);
    first.reject(lost("aaaaaaaaaaa1", false, false));
    expect(await Promise.race([agent.done, never()])).toBe("pending");
    expect(restarts).toBe(1);
    expect(agent.hostId).toBe("aaaaaaaaaaa2");
    second.resolve(0);
    expect(await agent.done).toBe(0);
    expect(turn.__liveOneshotRunIdsForTest()).not.toContain(run.id);
  });

  test("N11: the files of the host that never started are removed once the new host took over, so a later reattach finds one host for the run", async () => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const { hostPaths } = await import("./host/paths.ts");
    const { findHostsOfRun } = await import("./oneshot-host.ts");
    const { run } = await sendingMessage();
    const deadId = "bbbbbbbbbbb1";
    const newId = "bbbbbbbbbbb2";
    const stateOf = (id: string) => ({
      v: 1, id, key: `key-${"k".repeat(24)}`, mode: "oneshot", endpoint: `unix:${hostPaths(dd(), id).sock}`, taskId: run.taskId, runId: run.id,
      host: { pid: 2_000_000_000, start: "1", cmd: `bun main.ts --id ${id}` }, agent: null, driver: { v: 1 },
    });
    mkdirSync(hostPaths(dd(), deadId).dir, { recursive: true });
    for (const id of [deadId, newId]) writeFileSync(hostPaths(dd(), id).state, JSON.stringify(stateOf(id)), { mode: 0o600 });
    expect((await findHostsOfRun(dd(), run.id)).sort()).toEqual([deadId, newId]);
    const first = fakeHandle(deadId);
    const second = fakeHandle(newId);
    const agent = turn.superviseOneshot({
      kind: "opencode", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: chunks().onChunk,
      restart: async () => second,
    });
    first.reject(lost(deadId, false, false));
    for (let i = 0; i < 100 && existsSync(hostPaths(dd(), deadId).state); i++) await Bun.sleep(20);
    expect(existsSync(hostPaths(dd(), deadId).state)).toBe(false);
    expect(await findHostsOfRun(dd(), run.id)).toEqual([newId]);
    second.resolve(0);
    await agent.done;
  });

  test("S1: a Stop with the host unknown ends it by force and settles the run (and stop() returns)", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaa21");
    first.stop = () => new Promise<boolean>(() => undefined); // the host does not answer
    const forced: string[] = [];
    const agent = turn.superviseOneshot({
      kind: "codex", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: chunks().onChunk,
      forceEnd: async (id) => {
        forced.push(id);
        return true;
      },
    });
    expect(await Promise.race([agent.stop?.(), never(500)])).toBe(true);
    expect(await Promise.race([agent.done, never(300)])).toBe(1);
    expect(forced[0]).toBe("aaaaaaaaaa21");
  });

  test("S1: a host that could not be ended is not settled by the Stop", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaa22");
    const agent = turn.superviseOneshot({
      kind: "codex", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: chunks().onChunk,
      forceEnd: async () => false,
    });
    agent.kill();
    expect(await Promise.race([agent.done, never(150)])).toBe("pending");
    first.resolve(0);
    expect(await agent.done).toBe(0);
  });

  test("S5: a read of the run that fails does not count as 'settled': the host files stay until a read says so", async () => {
    const { getDbRpc } = await import("./db-rpc.ts");
    const { run } = await sendingMessage();
    const rpc = getDbRpc();
    const realCall = rpc.call.bind(rpc);
    let failing = true;
    rpc.call = ((module: string, method: string, args: readonly unknown[]) => {
      if (failing && module === "runs" && method === "get") return Promise.reject(new Error("database busy (test)"));
      return realCall(module, method, args);
    }) as typeof rpc.call;
    let looked = 0;
    try {
      turn.scheduleSettledHostCleanup(dd(), run.id, async () => {
        looked += 1;
        return [];
      });
      await Bun.sleep(700);
      expect(looked).toBe(0); // nothing was removed on the strength of a failed read
      dbm.db.query("UPDATE runs SET status = 'succeeded', ended_at = ? WHERE id = ?").run(Date.now(), run.id);
      failing = false;
      for (let i = 0; i < 100 && looked === 0; i++) await Bun.sleep(50);
      expect(looked).toBe(1);
    } finally {
      rpc.call = realCall as typeof rpc.call;
    }
  });

  test("the files of a host ended by force, which has no `.json` left to be found by, go once they are old enough not to be a host that starts", async () => {
    const { run } = await sendingMessage();
    const id = randomBytes(6).toString("hex");
    const first = fakeHandle(id);
    // The clean-up looks in the app's own folder, which the first file of a `bun test` process chose.
    const { dataDir } = await import("./db-path.ts");
    const { log } = hostPaths(dataDir, id);
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "", { mode: 0o600 });
    const written = (Date.now() - STARTING_GRACE_MS + 1500) / 1000;
    utimesSync(log, written, written);
    const agent = turn.superviseOneshot({ kind: "codex", dataDir, taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: chunks().onChunk });
    first.resolve(1);
    await agent.done;
    dbm.db.query("UPDATE runs SET status = 'cancelled', ended_at = ? WHERE id = ?").run(Date.now(), run.id);
    await Bun.sleep(500);
    expect(existsSync(log)).toBe(true);
    for (let i = 0; i < 80 && existsSync(log); i++) await Bun.sleep(50);
    expect(existsSync(log)).toBe(false);
  });

  test("a Stop that comes while the first host is lost starts nothing", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    let restarts = 0;
    const agent = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: null,
      first,
      onChunk: chunks().onChunk,
      restart: async () => {
        restarts += 1;
        return fakeHandle("aaaaaaaaaaa2");
      },
    });
    agent.kill();
    expect(first.killed).toBe(1);
    first.reject(lost("aaaaaaaaaaa1", false, false));
    expect(await agent.done).toBe(1);
    expect(restarts).toBe(0);
  });

  test("a Stop that ends the wait for the new host cancels the run: it is neither orphaned nor reported as a dead session", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    const c = chunks();
    let orphaned = 0;
    const agent: import("./oneshot-turn.ts").SupervisedOneshot = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: null,
      first,
      onChunk: c.onChunk,
      onOrphan: () => { orphaned += 1; },
      // What `launchWhenFree` does when the Stop lands while it waits for a host slot: the restart is refused.
      restart: async () => {
        agent.kill();
        throw new turn.LaunchCancelledError();
      },
    });
    first.reject(lost("aaaaaaaaaaa1", false, false));
    const out = await Promise.race([agent.done, new Promise<string>((r) => setTimeout(() => r("never settled"), 3_000))]);
    expect({ out, orphaned }).toEqual({ out: 1, orphaned: 0 });
    expect(c.rows.filter((row) => row.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toEqual([]);
  });

  test("a host that logged `starting` and no `launched` is not started again: the message is uncertain and the run is orphaned", async () => {
    const { run, msg } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    let restarts = 0;
    let orphaned = 0;
    const agent = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: msg.id,
      first,
      onChunk: chunks().onChunk,
      restart: async () => {
        restarts += 1;
        return fakeHandle("aaaaaaaaaaa2");
      },
      onOrphan: () => void (orphaned += 1),
    });
    first.reject(lost("aaaaaaaaaaa1", true, false));
    expect(await Promise.race([agent.done, never(120)])).toBe("pending"); // an orphaned run never settles here
    expect(orphaned).toBe(1);
    expect(restarts).toBe(0);
    expect((await qm.listAllForTask(run.taskId)).find((m) => m.id === msg.id)?.state).toBe("uncertain");
    // An orphaned run is nothing this core serves: a later Stop-all or held-task pass must not see it.
    expect(turn.__liveOneshotRunIdsForTest()).not.toContain(run.id);
  });

  test("a host lost after the agent was launched is orphaned with its message left as it was (the log decided it was delivered)", async () => {
    const { run, msg } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    let orphaned = 0;
    const agent = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: msg.id,
      first,
      onChunk: chunks().onChunk,
      restart: async () => fakeHandle("aaaaaaaaaaa2"),
      onOrphan: () => void (orphaned += 1),
    });
    first.reject(lost("aaaaaaaaaaa1", true, true));
    expect(await Promise.race([agent.done, never(120)])).toBe("pending");
    expect(orphaned).toBe(1);
    expect((await qm.listAllForTask(run.taskId)).find((m) => m.id === msg.id)?.state).toBe("sending");
  });

  test("with no boot to orphan it, a lost host fails the run like a dead session: a status line and exit code 1", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    const c = chunks();
    const agent = turn.superviseOneshot({ kind: "gemini", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: c.onChunk });
    first.reject(lost("aaaaaaaaaaa1", true, true));
    expect(await agent.done).toBe(1);
    expect(c.rows.map((r) => r.data)).toEqual([`${SESSION_DIED_STATUS_PREFIX}gemini host stopped unexpectedly — task blocked`]);
  });

  test("a start that is refused (it returns null) falls through to the lost-host outcome, not a second try", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    let restarts = 0;
    const c = chunks();
    const agent = turn.superviseOneshot({
      kind: "codex",
      dataDir: dd(),
      taskId: run.taskId,
      runId: run.id,
      messageId: null,
      first,
      onChunk: c.onChunk,
      restart: async () => {
        restarts += 1;
        return null;
      },
    });
    first.reject(lost("aaaaaaaaaaa1", false, false));
    expect(await agent.done).toBe(1);
    expect(restarts).toBe(1);
  });

  test("any other failure of `done` is the run's own", async () => {
    const { run } = await sendingMessage();
    const first = fakeHandle("aaaaaaaaaaa1");
    const agent = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: run.taskId, runId: run.id, messageId: null, first, onChunk: chunks().onChunk });
    first.reject(new Error("socket reset"));
    expect(await rejectionMessage(agent.done)).toContain("socket reset");
  });
});

describe("the registry the quit paths and the held-task pass read", () => {
  test("detach-all only closes connections, and a settled run leaves the registry", async () => {
    const a = await sendingMessage();
    const b = await sendingMessage();
    const ha = fakeHandle("aaaaaaaaaaaa");
    const hb = fakeHandle("bbbbbbbbbbbb");
    const aa = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: a.run.taskId, runId: a.run.id, messageId: null, first: ha, onChunk: chunks().onChunk });
    const ab = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: b.run.taskId, runId: b.run.id, messageId: null, first: hb, onChunk: chunks().onChunk });
    expect(turn.oneshotTaskActive(a.run.taskId)).toBe(true);
    expect(turn.detachLiveOneshotHosts()).toBe(2);
    expect([ha.detached, hb.detached]).toEqual([1, 1]);
    ha.resolve(0);
    hb.resolve(0);
    await aa.done;
    await ab.done;
    expect(turn.oneshotTaskActive(a.run.taskId)).toBe(false);
    expect(turn.__liveOneshotRunIdsForTest()).not.toContain(b.run.id);
  });

  test("the host of one task is stopped without touching another task's", async () => {
    const a = await sendingMessage();
    const b = await sendingMessage();
    const ha = fakeHandle("aaaaaaaaaaaa");
    const hb = fakeHandle("bbbbbbbbbbbb");
    const aa = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: a.run.taskId, runId: a.run.id, messageId: null, first: ha, onChunk: chunks().onChunk });
    const ab = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: b.run.taskId, runId: b.run.id, messageId: null, first: hb, onChunk: chunks().onChunk });
    expect(await turn.stopOneshotHostOfTask(a.run.taskId, 50)).toBe(true);
    expect([ha.stopped, hb.stopped]).toEqual([1, 0]);
    expect(await turn.stopOneshotHostOfTask("no-such-task", 50)).toBe(false);
    ha.resolve(0);
    hb.resolve(0);
    await Promise.all([aa.done, ab.done]);
  });
});

describe("the message of a run", () => {
  test("the first `launched` record delivers it, and the same record replayed after a restart changes nothing", async () => {
    const { run, msg } = await sendingMessage();
    const hook = turn.deliveredHook(msg.id, run.id);
    hook();
    hook();
    await new Promise((r) => setTimeout(r, 30));
    const row = (await qm.listAllForTask(run.taskId)).find((m) => m.id === msg.id);
    expect(row?.state).toBe("delivered");
    expect(row?.deliveredRunId).toBe(run.id);
  });

  test("a run with no saved message marks nothing", () => {
    expect(() => turn.deliveredHook(null, "run-x")()).not.toThrow();
  });
});

// S53: a stopped run whose host is lost settles only once the agent the host started is verified gone.
describe.skipIf(process.platform === "win32")("superviseOneshot: a Stop on a lost host whose agent may still be working", () => {
  test("the run does not settle until the agent is gone, and says why", async () => {
    const { readProcId } = await import("./host/process-tree.ts");
    const hostId = "fedcba987654";
    const agent = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      await Bun.sleep(100);
      const real = await readProcId(agent.pid);
      if (real === null || real === "lookup-failed") throw new Error("cannot read the sleeper");
      mkdirSync(path.join(dd(), "hosts"), { recursive: true, mode: 0o700 });
      // The recorded command line is not the process's: it cannot be verified, so it is never signalled.
      writeFileSync(path.join(dd(), "hosts", `${hostId}.log`), `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: agent.pid, start: real.start, cmd: "codex --recorded" } })}\n`, { mode: 0o600 });
      const first = fakeHandle(hostId);
      const out = chunks();
      const s = turn.superviseOneshot({ kind: "codex", dataDir: dd(), taskId: "t-s53", runId: "r-s53", messageId: null, first, onChunk: out.onChunk, forceEnd: async () => false, leftoverWait: { unverifiedWaitMs: 100, retryMs: 100 } });
      let code: number | "pending" = "pending";
      void s.done.then((c) => (code = c));
      s.kill();
      const warned: string[] = [];
      const real2 = console.warn;
      console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
      try {
        first.reject(lost(hostId, true, true));
        await Bun.sleep(1500);
      } finally {
        console.warn = real2;
      }
      expect(code as number | "pending").toBe("pending");
      expect(out.rows.map((r) => r.data).join("\n")).toContain("may still be working");
      // S73: the wait goes on, and says once that the agent could not be verified.
      expect(warned.filter((l) => l.includes("could not be verified"))).toHaveLength(1);
      agent.kill();
      await agent.exited;
      expect(await s.done).toBe(1);
    } finally {
      agent.kill();
    }
  });
});
