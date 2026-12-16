// POSIX-only test suite (real host processes, shell stubs).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Run } from "../shared/types.ts";

// T62: "Stop all and quit" (`stopAllOnQuit`): `stop` goes to every host of THIS data folder (verified identity only), the
// wait is bounded, a host that does not answer is ended by force (verified), and a run still running is marked cancelled.
// Real host processes and the real orchestrator; the one-shot CLI stubs stand in for the agents.

setDefaultTimeout(90_000);

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-stopall-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir, snapshotTestEnv } = await import("./test-data-dir.ts");
const restoreEnv = snapshotTestEnv(["AGETOR_CODEX_BIN", "AGETOR_CODEX_DRIVER", "ONESHOT_STUB_LOG", "ONESHOT_STUB_STATE_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
delete process.env.AGETOR_CODEX_DRIVER;
// S40: a real host and a real core read the login files of whoever runs them: every one of them is a folder of this file's.
for (const [k, d] of [["HOME", "home"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"]] as const) {
  process.env[k] = path.join(DATA_DIR, "pinned-" + d);
  mkdirSync(process.env[k]!, { recursive: true });
}

const toolDir = mkdtempSync(path.join(tmpdir(), "agetor-stopall-bin-"));
writeFileSync(path.join(toolDir, "stub.log"), "");
process.env.ONESHOT_STUB_LOG = path.join(toolDir, "stub.log");
process.env.ONESHOT_STUB_STATE_DIR = path.join(toolDir, "stub-state");
const { writeOneshotShim } = await import("./fixtures/oneshot/index.ts");
process.env.AGETOR_CODEX_BIN = writeOneshotShim(toolDir, "codex");

// db.ts and the orchestrator keep the data folder the first importer of this run chose: that one holds the hosts.
const { dataDir: DATA } = await import("./db-path.ts");
const { coreSpawn, childEnv } = await import("./core-spawn.ts");
const { ensureHostsDir, hostPaths } = await import("./host/paths.ts");
const { fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readState, startHostProcess, waitUntil, writeLaunchFile } = await import("./host/host-test-util.ts");

const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const pids: number[] = []; // processes this file started; ended in afterAll by pid only
const otherDirs: string[] = [];

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const { harnesses } = await import("./db.ts");
  harnesses.setEnabled("codex", true);
  ensureHostsDir(DATA);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

/** A real host (server mode, a fake agent that waits) in `dataDir`. */
async function startRealHost(dataDir: string, agentMode: "sleep" | "stubborn" = "sleep", driver?: Record<string, unknown>): Promise<{ id: string; hostPid: number; agentPid: number }> {
  const id = newId();
  writeLaunchFile(dataDir, makeLaunch(id, { mode: "server", argv: fakeAgentArgv(agentMode), taskId: `task-${id}`, runId: null, ...(driver ? { driver: driver as never } : {}) }));
  const host = startHostProcess(dataDir, id, FAST_ENV);
  pids.push(host.pid);
  await waitUntil(() => existsSync(hostPaths(dataDir, id).state) && readState(dataDir, id).agent, 20_000, "the host's state with its agent");
  const agentPid = readState(dataDir, id).agent!.pid;
  pids.push(agentPid);
  return { id, hostPid: host.pid, agentPid };
}

async function gone(...ps: number[]): Promise<void> {
  await waitUntil(() => ps.every((p) => !pidAlive(p)), 15_000, `pids ${ps.join(",")} to be gone`);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("every host of this data folder is stopped, one that ignores SIGTERM included, inside the bound", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const a = await startRealHost(DATA);
  const b = await startRealHost(DATA, "stubborn");
  const started = Date.now();
  const res = await stopAllOnQuit();
  expect(Date.now() - started).toBeLessThan(6_000);
  expect(res.hostsAsked + res.hostsForced).toBeGreaterThanOrEqual(2);
  await gone(a.hostPid, a.agentPid, b.hostPid, b.agentPid);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an OpenCode server's host is not stopped by the host sweep: only opencode-server.ts stops an `opencode serve` (a server this core does not hold stays)", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const plain = await startRealHost(DATA);
  // A server host of ANOTHER instance of this data folder (its `dir` tag is not ours): not this core's to end.
  const oc = await startRealHost(DATA, "sleep", { v: 1, kind: "opencode-server", harnessId: "foreign-oc", dir: "ffffffff" });
  const res = await stopAllOnQuit({ waitMs: 1_500 });
  expect(res.hostsAsked + res.hostsForced).toBeGreaterThanOrEqual(1);
  await gone(plain.hostPid, plain.agentPid);
  expect(pidAlive(oc.hostPid)).toBe(true);
  expect(pidAlive(oc.agentPid)).toBe(true);
  expect(existsSync(hostPaths(DATA, oc.id).state)).toBe(true);
  process.kill(oc.hostPid, "SIGKILL"); // ours: recorded from our own spawn
  process.kill(oc.agentPid, "SIGKILL");
  await gone(oc.hostPid, oc.agentPid);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a host that does not answer is ended by force after the wait, never later than it, and its agent with it", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const h = await startRealHost(DATA, "stubborn");
  process.kill(h.hostPid, "SIGSTOP"); // our own child: it cannot answer
  const started = Date.now();
  const res = await stopAllOnQuit({ waitMs: 800 });
  const took = Date.now() - started;
  expect(res.hostsForced).toBe(1);
  expect(took).toBeGreaterThanOrEqual(700); // it waited for the answer
  expect(took).toBeLessThan(4_000); // and then did not wait again
  await gone(h.hostPid, h.agentPid);
  expect(existsSync(hostPaths(DATA, h.id).state)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("identity is verified: a state file whose pid is another process, or whose command line differs, is never signalled; hosts of another data folder and processes found only by name are left alone", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  // An unrelated process (ours, by pid) that a forged state file names as its host and as its agent.
  const stranger = coreSpawn(["sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv({}) });
  pids.push(stranger.pid);
  const forgedId = newId();
  const forged = {
    v: 1, id: forgedId, key: `key-${"k".repeat(24)}`, mode: "server",
    endpoint: `unix:${path.join(DATA, "hosts", `${forgedId}.sock`)}`, // nothing listens there
    taskId: "forged-task", runId: null,
    host: { pid: stranger.pid, start: "2020-01-01T00:00:00Z", cmd: `bun main.ts --data-dir ${DATA} --id ${forgedId}` },
    agent: { pid: stranger.pid, start: "2020-01-01T00:00:00Z", cmd: "claude --agent" },
    driver: { v: 1 },
  };
  const file = hostPaths(DATA, forgedId).state;
  writeFileSync(file, JSON.stringify(forged), { mode: 0o600 });
  chmodSync(file, 0o600);
  // A real host of ANOTHER data folder.
  const other = makeDataDir("other-");
  otherDirs.push(other);
  const foreign = await startRealHost(other);
  // A process that merely looks like a host by its name, with no state file at all.
  const lookalike = coreSpawn(["sh", "-c", `exec sleep 300 # agent-host --data-dir ${DATA} --id deadbeefcafe`], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv({}) });
  pids.push(lookalike.pid);

  await stopAllOnQuit({ waitMs: 600 });

  expect(pidAlive(stranger.pid)).toBe(true);
  expect(pidAlive(foreign.hostPid)).toBe(true);
  expect(pidAlive(foreign.agentPid)).toBe(true);
  expect(pidAlive(lookalike.pid)).toBe(true);
  // The record names a process that is not the host it claims (command line differs): not a host, so nothing was signalled for it.
});

async function newTask(prompt: string): Promise<string> {
  const { createTask } = await import("./orchestrator.ts");
  const created = await createTask({ title: "stop-all probe", prompt, agent: "codex", workdir: process.cwd(), isolation: "none", taskType: "task" });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a task with a running turn: its run is cancelled the way Stop does it, the host is gone and its card is Ready", async () => {
  const { startTask, stopAllOnQuit } = await import("./orchestrator.ts");
  const { runs, tasks } = await import("./db.ts");
  const taskId = await newTask("stopall-run __stub_hang__");
  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("no run");
  const runId = started.runId;
  await waitUntil(() => (runs.get(runId) as (Run & { hostId?: string | null }) | null)?.hostId ?? null, 30_000, "the host id on the run row");
  const hostId = (runs.get(runId) as Run & { hostId?: string | null }).hostId!;
  const hostPid = readState(DATA, hostId).host.pid;
  const res = await stopAllOnQuit();
  expect(res.tasksStopped).toBeGreaterThanOrEqual(1);
  await waitUntil(() => runs.get(runId)?.status !== "running", 15_000, "the run to settle");
  expect(runs.get(runId)?.status).toBe("cancelled");
  expect(tasks.get(taskId)?.column).toBe("ready");
  await gone(hostPid);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a run still `running` after its stop (no live handle, no host) is marked cancelled, its card goes Ready and what waits goes to the tray", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const { runs, tasks } = await import("./db.ts");
  const { listAllForTask, enqueueMessage } = await import("./queued-inputs.ts");
  const taskId = await newTask("never started");
  const now = Date.now();
  runs.insert({
    id: "orphan-running-run", taskId, agent: "codex", status: "running", startedAt: now, endedAt: null, exitCode: null,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    antigravitySessionId: null, opencodeSessionId: null, copilotSessionId: null,
  });
  tasks.update(taskId, { column: "running", runId: "orphan-running-run" });
  await enqueueMessage({ taskId, raw: "waiting message", expanded: "waiting message", source: "turn" } as never).catch(() => undefined);
  const res = await stopAllOnQuit({ waitMs: 500 });
  expect(res.runsMarkedCancelled).toBe(1);
  expect(runs.get("orphan-running-run")?.status).toBe("cancelled");
  expect(tasks.get(taskId)?.column).toBe("ready");
  expect((await listAllForTask(taskId)).filter((m) => m.state === "queued")).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a message a fold left `sending` on a run Stop all and quit cancels goes to the tray with the waiting ones, not left spinning (P19, P20)", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const { runs, tasks } = await import("./db.ts");
  const { listAllForTask, enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
  const taskId = await newTask("folded message probe");
  const runId = "orphan-running-run-folded";
  runs.insert({
    id: runId, taskId, agent: "codex", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    antigravitySessionId: null, opencodeSessionId: null, copilotSessionId: null,
  });
  tasks.update(taskId, { column: "running", runId });
  await enqueueMessage({ taskId, harnessId: "codex", raw: "folded into the turn", expanded: "folded into the turn", source: "steer" });
  const folded = await claimForRun(taskId, runId); // `sending`, echoed by the run: what a Claude fold leaves
  expect(folded?.state).toBe("sending");
  await enqueueMessage({ taskId, harnessId: "codex", raw: "waits behind it", expanded: "waits behind it", source: "turn" });
  const res = await stopAllOnQuit({ waitMs: 500 });
  expect(res.runsMarkedCancelled).toBeGreaterThanOrEqual(1);
  expect(await listAllForTask(taskId)).toEqual([]);
  const tray = tasks.get(taskId)?.backlog.map((b) => b.text) ?? [];
  expect(tray).toContain("folded into the turn");
  expect(tray).toContain("waits behind it");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("with nothing running and no host it is a quiet no-op", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const res = await stopAllOnQuit({ waitMs: 300 });
  expect(res.hostsForced).toBe(0);
  expect(res.runsMarkedCancelled).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review S51: a message still queued for a task whose run has settled (a turn that ended while launches were frozen) goes to the tray too, so no later start sends it", async () => {
  const { stopAllOnQuit } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const { listAllForTask, enqueueMessage } = await import("./queued-inputs.ts");
  const taskId = await newTask("frozen drain probe");
  await enqueueMessage({ taskId, harnessId: "codex", raw: "typed just before the quit", expanded: "typed just before the quit", source: "turn" });
  await stopAllOnQuit({ waitMs: 500 });
  expect(await listAllForTask(taskId)).toEqual([]);
  expect(tasks.get(taskId)?.backlog.map((b) => b.text) ?? []).toContain("typed just before the quit");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review S46: a Stop all the database could not record is applied by the next boot, before anything is sent", async () => {
  const { stopAllOnQuit, reconcileOrphans, createTask } = await import("./orchestrator.ts");
  const { db, runs, tasks } = await import("./db.ts");
  const queued = await import("./queued-inputs.ts");
  const dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks(db);
  try {
    const created = await createTask({ title: "s46", prompt: "p", agent: "codex", workdir: DATA_DIR, isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const runId = crypto.randomUUID();
    runs.insert({ id: runId, taskId, agent: "codex", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null } as never);
    tasks.update(taskId, { column: "running", runId });
    const follow = await queued.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "after this turn" });
    if (!follow) throw new Error("enqueue failed");

    // The database is closing: every call of this core is refused.
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { call: (...a: unknown[]) => Promise<unknown>; op: (...a: unknown[]) => Promise<unknown> };
    const real = { call: rpc.call.bind(rpc), op: rpc.op.bind(rpc) };
    const refused = async (): Promise<never> => { throw new Error("db client is closed"); };
    rpc.call = refused;
    rpc.op = refused;
    try {
      await stopAllOnQuit({ waitMs: 500 });
    } finally {
      rpc.call = real.call;
      rpc.op = real.op;
    }
    expect(runs.get(runId)?.status).toBe("running"); // nothing could be written

    await reconcileOrphans(); // the next start
    await Bun.sleep(300);
    expect(runs.get(runId)?.status).toBe("cancelled");
    expect((await queued.listForTask(taskId)).filter((m) => m.state === "queued" || m.state === "sending")).toEqual([]);
    expect(runs.listForTask(taskId)).toHaveLength(1); // the follow-up went to the tray, not into a new turn
    expect(tasks.get(taskId)?.column).toBe("ready");
    expect(existsSync(path.join(DATA, "stop-all.pending"))).toBe(false);
  } finally {
    dropNewTasks();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review S72: the mark of an unrecorded Stop all touches only what was there when it was chosen", async () => {
  const { reconcileOrphans, createTask } = await import("./orchestrator.ts");
  const { db, runs, tasks } = await import("./db.ts");
  const queued = await import("./queued-inputs.ts");
  const dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks(db);
  const marker = path.join(DATA, "stop-all.pending");
  try {
    const chosenAt = Date.now() - 60_000;
    async function running(title: string, startedAt: number): Promise<{ taskId: string; runId: string }> {
      const created = await createTask({ title, prompt: "p", agent: "codex", workdir: DATA_DIR, isolation: "none" });
      if ("error" in created) throw new Error(created.error);
      const taskId = created.task.id;
      const runId = crypto.randomUUID();
      runs.insert({ id: runId, taskId, agent: "codex", status: "running", startedAt, endedAt: null, exitCode: null, tmuxSession: null } as never);
      tasks.update(taskId, { column: "running", runId });
      return { taskId, runId };
    }
    const before = await running("s72-before", chosenAt - 5_000);
    const after = await running("s72-after", chosenAt + 5_000);
    // An archived card stays where it is.
    const archived = await running("s72-archived", chosenAt - 5_000);
    tasks.update(archived.taskId, { column: "done", archivedAt: chosenAt + 1_000 });
    const idle = await createTask({ title: "s72-queue", prompt: "p", agent: "codex", workdir: DATA_DIR, isolation: "none" });
    if ("error" in idle) throw new Error(idle.error);
    const older = await queued.enqueueMessage({ taskId: idle.task.id, harnessId: "codex", source: "turn", raw: "before the stop" });
    const newer = await queued.enqueueMessage({ taskId: idle.task.id, harnessId: "codex", source: "turn", raw: "after the stop" });
    if (!older || !newer) throw new Error("enqueue failed");
    db.run("UPDATE queued_inputs SET created_at = ? WHERE id = ?", [chosenAt - 2_000, older.id]);
    db.run("UPDATE queued_inputs SET created_at = ? WHERE id = ?", [chosenAt + 2_000, newer.id]);
    writeFileSync(marker, `${chosenAt}\n`, { mode: 0o600 });

    await reconcileOrphans();
    await Bun.sleep(300);
    expect(runs.get(before.runId)?.status).toBe("cancelled");
    expect(runs.get(after.runId)?.status).not.toBe("cancelled");
    expect(tasks.get(archived.taskId)?.column).toBe("done");
    const waiting = (await queued.listForTask(idle.task.id)).filter((m) => m.state === "queued" || m.state === "sending").map((m) => m.raw);
    expect(waiting).not.toContain("before the stop");
    expect(tasks.get(idle.task.id)?.backlog.map((b) => b.text) ?? []).toEqual(["before the stop"]);
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(marker, { force: true });
    dropNewTasks();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review S72: a write the database refuses is tried again before anything is reattached", async () => {
  const { reconcileOrphans, createTask } = await import("./orchestrator.ts");
  const { db, runs, tasks } = await import("./db.ts");
  const dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks(db);
  const marker = path.join(DATA, "stop-all.pending");
  try {
    const created = await createTask({ title: "s72-refused", prompt: "p", agent: "codex", workdir: DATA_DIR, isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const runId = crypto.randomUUID();
    runs.insert({ id: runId, taskId, agent: "codex", status: "running", startedAt: Date.now() - 5_000, endedAt: null, exitCode: null, tmuxSession: null } as never);
    tasks.update(taskId, { column: "running", runId });
    writeFileSync(marker, `${Date.now()}\n`, { mode: 0o600 });

    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { call: (...a: unknown[]) => Promise<unknown>; op: (...a: unknown[]) => Promise<unknown> };
    const real = { call: rpc.call.bind(rpc), op: rpc.op.bind(rpc) };
    let refused = 0;
    const once = (fn: (...a: unknown[]) => Promise<unknown>) => async (...a: unknown[]) => {
      const text = JSON.stringify(a);
      if (refused === 0 && text.includes(runId) && text.includes("cancelled")) {
        refused += 1;
        throw new Error("database is busy");
      }
      return fn(...a);
    };
    rpc.call = once(real.call);
    rpc.op = once(real.op);
    try {
      await reconcileOrphans();
    } finally {
      rpc.call = real.call;
      rpc.op = real.op;
    }
    await Bun.sleep(300);
    expect(refused).toBe(1);
    expect(runs.get(runId)?.status).toBe("cancelled");
    expect(existsSync(marker)).toBe(false);
  } finally {
    rmSync(marker, { force: true });
    dropNewTasks();
  }
});
