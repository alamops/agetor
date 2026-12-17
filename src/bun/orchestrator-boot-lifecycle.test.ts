// POSIX-only test suite (shell stubs, `sh -c` children, POSIX paths).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";

// What a Stop, a send, an archive and a delete do to a run that no in-memory handle serves: a run boot is still following
// (its agent host cannot be told apart from gone), a kept session of the old tmux build, and a launch that waits for the
// folder-trust card. No agent host process is started: a host that is "still starting" is its launch file alone, and the
// drivers are the in-process fakes.

setDefaultTimeout(60_000);

const { rmTestDataDir, snapshotTestEnv } = await import("./test-data-dir.ts");
const restoreEnv = snapshotTestEnv([
  "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM",
  "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_ARGS", "AGETOR_FX_DRIVER", "AGETOR_FX_BIN", "AGETOR_HARNESS_AUTO_ENABLE",
  "AGETOR_CODEX_DRIVER", "AGETOR_CODEX_BIN", "AGETOR_CODEX_ARGS",
]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-boot-lifecycle-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "gitconfig-none");
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}"); // an account that has been used
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
const FX_SHIM = path.join(ROOT, "fx");
writeFileSync(FX_SHIM, `#!/bin/sh\ncase "$1" in\n  --version) echo "1.0.0"; exit 0;;\n  --help) echo "coding agent"; exit 0;;\nesac\nexit 1\n`);
chmodSync(FX_SHIM, 0o755);
process.env.AGETOR_FX_BIN = FX_SHIM;
process.env.AGETOR_FX_DRIVER = "fake";
process.env.AGETOR_CODEX_DRIVER = "fake";
process.env.AGETOR_CODEX_BIN = "/bin/echo";
process.env.AGETOR_CODEX_ARGS = "";
const WORK = mkdtempSync(path.join(ROOT, "work-"));

const dbm = await import("./db.ts");
const { dataDir } = await import("./db-path.ts");
const orch = await import("./orchestrator.ts");
const queued = await import("./queued-inputs.ts");
const { hostPaths, hostsDir } = await import("./host/paths.ts");
const interactions = await import("./interactions.ts");
const legacy = await import("./legacy-tmux/index.ts");
const { FakeProcs } = await import("./legacy-tmux/test-table.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { RECONNECTING_STATUS_MARKER } = await import("../shared/types.ts");
const restoreHarnesses = snapshotHarnessState();
// The idle sweep of old tmux sessions has its own tests; here it must not look at the machine's process table.
const restoreLegacy = orch.__testing.setLegacyForTest({ sweep: async () => ({ claude: { ended: 0, kept: 0 }, servers: { ended: 0, kept: 0 } }) });

const taskIds: string[] = [];
const hostFiles: string[] = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  dbm.harnesses.setEnabled("claude-code", true);
  dbm.harnesses.setEnabled("fx", true);
  dbm.harnesses.setEnabled("codex", true);
});

if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  process.env.AGETOR_CLAUDE_DRIVER = "fake";
  // Only children this file spawned, by their own handle.
  for (const c of children.splice(0)) c.kill();
  for (const f of hostFiles.splice(0)) rmSync(f, { force: true });
  for (const id of taskIds.splice(0)) {
    for (const r of await dbm.runs.listForTask(id)) if (r.status === "running") await orch.cancelRun(r.id).catch(() => undefined);
    await legacy.dropLegacyTask(id).catch(() => undefined);
    await orch.deleteTask(id).catch(() => undefined);
  }
  interactions.__testing.reset();
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  restoreLegacy();
  restoreHarnesses();
  restoreEnv();
  rmTestDataDir(path.join(ROOT, "data"));
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await Bun.sleep(25);
  }
  throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
}

async function newTask(agent: "claude-code" | "fx" | "codex", prompt = "do the thing"): Promise<string> {
  const created = await orch.createTask({ title: `boot lifecycle ${agent}`, prompt, agent, workdir: WORK, isolation: "none" });
  if ("error" in created) throw new Error(created.error);
  taskIds.push(created.task.id);
  return created.task.id;
}

const newHostId = (): string => randomBytes(6).toString("hex");

function hostFile(id: string, ext: "launch" | "log" | "cancel"): string {
  mkdirSync(hostsDir(dataDir), { recursive: true });
  const file = hostPaths(dataDir, id)[ext];
  hostFiles.push(file);
  return file;
}

/** A host of the task that has not written its state yet: all there is of it is the launch file. */
function startingHost(taskId: string, runId: string): string {
  const id = newHostId();
  writeFileSync(hostFile(id, "launch"), JSON.stringify({ taskId, runId }), { mode: 0o600 });
  hostFiles.push(hostPaths(dataDir, id).cancel);
  return id;
}

/**
 * A `running` run whose message was taken for delivery and whose row names no host, while a host of the task is still
 * starting: boot follows it in the background, with no handle in memory.
 */
async function followedRun(agent: "claude-code" | "fx"): Promise<{ taskId: string; runId: string; messageId: string; hostId: string }> {
  const taskId = await newTask(agent);
  const runId = crypto.randomUUID();
  const msg = await queued.enqueueMessage({ taskId, harnessId: agent, source: "launch", raw: "do the thing" });
  if (!msg) throw new Error("enqueue failed");
  const started = await queued.startRunForMessage(msg.id, {
    taskId,
    taskPatch: { column: "running", runId },
    run: {
      id: runId, taskId, agent, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
      claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
    },
  });
  expect(started.started).toBe(true);
  const hostId = startingHost(taskId, "a-run-of-before");
  await orch.reconcileOrphans();
  expect((await dbm.runs.get(runId))?.status).toBe("running");
  return { taskId, runId, messageId: msg.id, hostId };
}

const statusOf = async (runId: string): Promise<string | undefined> => (await dbm.runs.get(runId))?.status;

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M10: a run boot is still following is a live run", () => {
  test("fx: unknown host, send: queued, no second run", async () => {
    const { taskId, runId } = await followedRun("fx");
    const res = await orch.sendInput(runId, "and then this");
    const runs = await dbm.runs.listForTask(taskId);
    expect({ delivered: res.delivered, runs: runs.length }).toEqual({ delivered: true, runs: 1 });
    expect((await queued.listForTask(taskId)).filter((m) => m.raw === "and then this").map((m) => m.state)).toEqual(["queued"]);
  });

  test("fx: unknown host, the boot's queue sweep leaves the followed run its message (never `uncertain`, never queued again)", async () => {
    const { taskId, messageId } = await followedRun("fx");
    expect((await queued.listAllForTask(taskId)).find((m) => m.id === messageId)?.state).toBe("sending");
  });

  test("claude: unknown host, send: queued, no second run", async () => {
    const { taskId, runId } = await followedRun("claude-code");
    const res = await orch.sendInput(runId, "and then this");
    const runs = await dbm.runs.listForTask(taskId);
    expect({ delivered: res.delivered, runs: runs.length }).toEqual({ delivered: true, runs: 1 });
    expect((await queued.listForTask(taskId)).filter((m) => m.raw === "and then this").map((m) => m.state)).toEqual(["queued"]);
  });

  test("fx: unknown host, start: refused, no second run", async () => {
    const { taskId } = await followedRun("fx");
    const res = await orch.startTask(taskId);
    expect("error" in res ? res.error : "started").toBe("task already running");
    expect(await dbm.runs.listForTask(taskId)).toHaveLength(1);
  });

  test("fx: unknown host, archive without stopping: refused", async () => {
    const { taskId } = await followedRun("fx");
    await dbm.tasks.update(taskId, { column: "done" }); // the user dragged the card to Done
    const res = await orch.archiveTask(taskId);
    expect("error" in res ? res.error : "archived").toContain("still running");
    expect((await dbm.tasks.get(taskId))?.archivedAt ?? null).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M21, S52, S53: what a Stop does to a run boot is still following", () => {
  test("M21: it ends no host that is only ambiguous (it can be another task's)", async () => {
    const { runId } = await followedRun("claude-code");
    // A host of nobody this task knows: a log that is fresh and no state yet, as another task's host has it while starting.
    const foreign = newHostId();
    writeFileSync(hostFile(foreign, "log"), "", { mode: 0o600 });
    const marker = hostFile(foreign, "cancel");
    expect(await orch.cancelRun(runId)).toBe(true);
    await waitFor(async () => (await statusOf(runId)) === "cancelled", 10_000, "the run to be cancelled");
    expect(existsSync(marker)).toBe(false);
  });

  test("S52: archiving the task while boot follows its run ends the run cancelled", async () => {
    const { taskId, runId } = await followedRun("claude-code");
    await dbm.tasks.update(taskId, { column: "done" }); // the user dragged the card to Done
    const res = await orch.archiveTask(taskId, { stopRun: true });
    expect("error" in res ? res.error : "archived").toBe("archived");
    await waitFor(async () => (await statusOf(runId)) === "cancelled", 5_000, "the archived task's run to be cancelled").catch(() => undefined);
    expect(await statusOf(runId)).toBe("cancelled");
    await Bun.sleep(200); // the column move, if any, follows the run's status
    expect((await dbm.tasks.get(taskId))?.column).toBe("done"); // an archived card keeps its column
  });

  test("S53: the run stays, and the Stop is kept, while the host it must end is not verified gone", async () => {
    const { runId, hostId } = await followedRun("claude-code");
    // The host read its launch file and has not written its state yet: a process with its id in the command line.
    const child = Bun.spawn(["sh", "-c", "sleep 30; :", hostId], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    children.push(child);
    expect(await orch.cancelRun(runId)).toBe(true);
    await Bun.sleep(1500); // the follow loop asks again after 200 ms
    expect(await statusOf(runId)).toBe("running");
    child.kill();
    await child.exited;
    await waitFor(async () => (await statusOf(runId)) === "cancelled", 10_000, "the run to be cancelled once the host is gone");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S53: a followed run's Stop waits for the agent of a dead host too", () => {
  test("the host is gone and its agent cannot be verified: the run stays running until the agent is gone", async () => {
    const { runId, hostId } = await followedRun("claude-code");
    const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    children.push(child);
    const { readProcId } = await import("./host/process-tree.ts");
    await Bun.sleep(100);
    const real = await readProcId(child.pid);
    if (real === null || real === "lookup-failed") throw new Error("cannot read the sleeper");
    // The log records an agent with that pid and start time and another command line: it cannot be verified or ended.
    writeFileSync(hostFile(hostId, "log"), `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: child.pid, start: real.start, cmd: "claude --recorded" } })}\n`, { mode: 0o600 });
    hostFiles.push(hostFile(hostId, "log"));
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(hostFile(hostId, "log"), old, old); // past the starting grace: a log with no state file and no process is a dead host
    expect(await orch.cancelRun(runId)).toBe(true);
    await Bun.sleep(1500);
    expect(await statusOf(runId)).toBe("running");
    child.kill();
    await child.exited;
    await waitFor(async () => (await statusOf(runId)) === "cancelled", 10_000, "the run to be cancelled once the agent is gone");
  });
});

/** A host that is gone, whose log records an agent that runs and cannot be verified: a `sleep` under another command line. */
async function deadHostWithAgent(hostId: string): Promise<ReturnType<typeof Bun.spawn>> {
  const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  children.push(child);
  const { readProcId } = await import("./host/process-tree.ts");
  await Bun.sleep(100);
  const real = await readProcId(child.pid);
  if (real === null || real === "lookup-failed") throw new Error("cannot read the sleeper");
  const log = hostFile(hostId, "log");
  writeFileSync(log, `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: child.pid, start: real.start, cmd: "claude --recorded" } })}\n`, { mode: 0o600 });
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(log, old, old);
  return child;
}
function gitRepo(): string {
  const repo = mkdtempSync(path.join(ROOT, "repo-"));
  for (const argv of [["init", "-q"], ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) {
    const r = Bun.spawnSync(["git", ...argv], { cwd: repo });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  return repo;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S64: an archive never removes the worktree of an agent that may still be working", () => {
  test("the worktree stays while the agent of a gone host is not verified gone, and goes once it is", async () => {
    const created = await orch.createTask({ title: "s64 worktree", prompt: "p", agent: "claude-code", workdir: gitRepo(), isolation: "worktree" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    taskIds.push(taskId);
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await waitFor(async () => (await statusOf(started.runId)) === "succeeded", 10_000, "the turn to end");
    const hostId = newHostId();
    const child = await deadHostWithAgent(hostId);
    dbm.db.run("UPDATE runs SET host_id = ? WHERE id = ?", [hostId, started.runId]);
    await dbm.tasks.update(taskId, { column: "done" });
    const worktree = (await dbm.tasks.get(taskId))!.worktreePath!;
    expect(existsSync(worktree)).toBe(true);
    const res = await orch.archiveTask(taskId, { awaitTeardown: true });
    expect("error" in res ? res.error : "archived").toBe("archived");
    expect(existsSync(worktree)).toBe(true);
    child.kill();
    await child.exited;
    await orch.archiveTask(taskId, { awaitTeardown: true }); // asked again, now that nothing works in it
    expect(existsSync(worktree)).toBe(false);
  });

  test("a task archived while its Stop waits for the agent: the run ends orphaned, not stopping for ever", async () => {
    const { taskId, runId, hostId } = await followedRun("claude-code");
    await deadHostWithAgent(hostId);
    expect(await orch.cancelRun(runId)).toBe(true);
    await Bun.sleep(500);
    expect(await statusOf(runId)).toBe("running");
    await dbm.tasks.update(taskId, { column: "done" });
    const res = await orch.archiveTask(taskId, { stopRun: true });
    expect("error" in res ? res.error : "archived").toBe("archived");
    await waitFor(async () => (await statusOf(runId)) === "orphaned", 8_000, "the archived task's run to end").catch(() => undefined);
    expect(await statusOf(runId)).toBe("orphaned");
    expect((await dbm.runs.events(runId)).some((e) => e.stream === "status" && e.data.includes("may still be working"))).toBe(true);
    expect((await dbm.tasks.get(taskId))?.column).toBe("done");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M26, S64: what a later Stop or boot does with an archived task whose agent may still be working", () => {
  /** A worktree task whose first turn ended: the task, its run and its worktree. */
  async function worktreeTask(): Promise<{ taskId: string; runId: string; worktree: string }> {
    const created = await orch.createTask({ title: "archived worktree", prompt: "p", agent: "claude-code", workdir: gitRepo(), isolation: "worktree" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    taskIds.push(taskId);
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await waitFor(async () => (await statusOf(started.runId)) === "succeeded", 10_000, "the turn to end");
    return { taskId, runId: started.runId, worktree: (await dbm.tasks.get(taskId))!.worktreePath! };
  }

  test("M26: the teardown after a boot Stop keeps uncommitted changes the agent made after the archive", async () => {
    const { taskId, worktree } = await worktreeTask();
    // A second run that boot follows: its host is still starting.
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "again" });
    if (!msg) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    const hostId = startingHost(taskId, "a-run-of-before");
    await orch.reconcileOrphans();
    const child = await deadHostWithAgent(hostId);
    expect(await orch.cancelRun(runId)).toBe(true);
    await Bun.sleep(3_500); // the loop's pause has grown to its longest: the next pass is a moment away
    expect(await statusOf(runId)).toBe("running");
    writeFileSync(path.join(worktree, "written-by-the-agent.txt"), "after the archive's check");
    child.kill(9);
    await dbm.tasks.update(taskId, { column: "done", archivedAt: Date.now() });
    await waitFor(async () => (await statusOf(runId)) === "cancelled", 10_000, "the run to be cancelled once the agent is gone");
    await Bun.sleep(2_000); // the teardown is queued behind the settle
    expect(existsSync(path.join(worktree, "written-by-the-agent.txt"))).toBe(true);
  }, 30_000);

  /** The files a dead host of an ended run leaves: its log naming a live, unverifiable agent, and a state file when `mode` is given. */
  for (const mode of [null, "claude-sdk", "oneshot"] as const) {
    test(`S64: the next boot keeps an archived task's host log and worktree while its agent may be alive (${mode ?? "no state file"})`, async () => {
      const { taskId, runId, worktree } = await worktreeTask();
      const hostId = newHostId();
      await deadHostWithAgent(hostId);
      if (mode !== null) {
        const state = hostPaths(dataDir, hostId).state;
        hostFiles.push(state);
        writeFileSync(state, JSON.stringify({
          v: 1, id: hostId, key: `key-${"k".repeat(24)}`, mode, endpoint: `unix:${path.join(ROOT, "no-such.sock")}`, taskId, runId,
          host: { pid: 2_000_000_000, start: "x", cmd: "agent-host" }, agent: null, driver: { v: 1 },
        }), { mode: 0o600 });
      }
      dbm.db.run("UPDATE runs SET host_id = ? WHERE id = ?", [hostId, runId]);
      await dbm.tasks.update(taskId, { column: "done", archivedAt: Date.now() });
      await orch.reconcileOrphans();
      expect(existsSync(hostPaths(dataDir, hostId).log)).toBe(true);
      await orch.sweepArchivedTeardowns();
      await Bun.sleep(1_500);
      expect(existsSync(worktree)).toBe(true);
    }, 30_000);
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S70: a delete is not held while the agent of a gone host cannot be verified", () => {
  for (const agent of ["claude-code", "fx"] as const) {
    test(`${agent}: deleting the task returns at once`, async () => {
      const taskId = await newTask(agent);
      const started = await orch.startTask(taskId);
      if ("error" in started) throw new Error(started.error);
      await waitFor(async () => (await statusOf(started.runId)) !== "running", 10_000, "the turn to end");
      const hostId = newHostId();
      await deadHostWithAgent(hostId);
      const state = hostPaths(dataDir, hostId).state; // the state file is what says the host is this task's
      hostFiles.push(state);
      writeFileSync(state, JSON.stringify({
        v: 1, id: hostId, key: `key-${"k".repeat(24)}`, mode: agent === "fx" ? "acp" : "claude-sdk", endpoint: `unix:${path.join(ROOT, "no-such.sock")}`,
        taskId, runId: started.runId, host: { pid: 2_000_000_000, start: "x", cmd: "agent-host" }, agent: null, driver: { v: 1 },
      }), { mode: 0o600 });
      dbm.db.run("UPDATE runs SET host_id = ? WHERE id = ?", [hostId, started.runId]);
      const deleted = orch.deleteTask(taskId).then(() => "deleted" as const);
      expect(await Promise.race([deleted, Bun.sleep(8_000).then(() => "held" as const)])).toBe("deleted");
    }, 20_000);
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review N43: the look for an agent still at work reads no more tasks than the ones that share the worktree", () => {
  test("it does not load every task", async () => {
    const taskId = await newTask("claude-code");
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { call: (...a: unknown[]) => Promise<unknown> };
    const real = rpc.call.bind(rpc);
    const loaded: string[] = [];
    rpc.call = async (...a: unknown[]) => {
      if (a[0] === "tasks") loaded.push(String(a[1]));
      return real(...a);
    };
    try {
      expect(await orch.__testing.agentMayStillWorkForTest(taskId)).toBe(false);
    } finally {
      rpc.call = real;
    }
    expect(loaded).not.toContain("list");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S71: a boot start that throws leaves no run running", () => {
  async function runningRow(hostId: string | null): Promise<string> {
    const taskId = await newTask("fx");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "fx", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    if (hostId !== null) await dbm.runs.setHostId(runId, hostId);
    return runId;
  }
  for (const [name, hostId] of [["a dead host that never took the message", newHostId()], ["no host at all", null]] as const) {
    test(`${name}: the throwing relaunch orphans the run`, async () => {
      const runId = await runningRow(hostId);
      const restore = orch.__testing.setBootLaunchForTest(async () => { throw new Error("the hosts folder is not owned by this user"); });
      try {
        await orch.reconcileOrphans();
        await waitFor(async () => (await statusOf(runId)) === "orphaned", 5_000, "the run to be orphaned").catch(() => undefined);
        expect(await statusOf(runId)).toBe("orphaned");
      } finally {
        restore();
      }
    });
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S71 (rest): a failed read inside a boot follow loop is not the end of the run", () => {
  test("the loop keeps going when the database fails a read, and starts the run again once it answers", async () => {
    const taskId = await newTask("fx");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "fx", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    await dbm.runs.setHostId(runId, newHostId()); // a dead host that never took the message: the run is started again once
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { call: (...a: unknown[]) => Promise<unknown> };
    const real = rpc.call.bind(rpc);
    let failed = 0;
    rpc.call = async (...a: unknown[]) => {
      // The database worker restarting (the 503 path): the next reads of this run fail.
      if (a[0] === "runs" && a[1] === "get" && JSON.stringify(a).includes(runId) && failed < 3) {
        failed += 1;
        throw new Error("the database worker is restarting");
      }
      return real(...a);
    };
    let relaunched = 0;
    const restore = orch.__testing.setBootLaunchForTest(async () => { relaunched += 1; throw new Error("stop here: the start is what is asked"); });
    try {
      await orch.reconcileOrphans();
      await waitFor(async () => (await statusOf(runId)) === "orphaned", 10_000, "the run to be orphaned").catch(() => undefined);
    } finally {
      rpc.call = real;
      restore();
    }
    // Before the fix the first failed read ended the loop: nothing started the run again, and it stayed `running`.
    expect({ failed, relaunched, status: await statusOf(runId) }).toEqual({ failed: 3, relaunched: 1, status: "orphaned" });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S83: attachOrKeepTrying orphans a run whose later attach throws", () => {
  test("an attach that asks to wait and then throws: the run is orphaned, not left running", async () => {
    const taskId = await newTask("fx");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "fx", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    const task = (await dbm.tasks.get(taskId))!;
    let asked = 0;
    const orphaned: string[] = [];
    const followed = await orch.__testing.attachOrKeepTryingForTest({
      row: { id: runId, task_id: taskId } as never,
      task,
      hostId: newHostId(),
      attach: async () => {
        asked += 1;
        if (asked === 1) return "wait";
        throw new Error("the host's state file could not be read");
      },
      onChunk: (() => undefined) as never,
      orphan: (r: { id: string }) => {
        orphaned.push(r.id);
      },
    });
    expect(followed).toBe(true);
    await waitFor(() => orphaned.length > 0, 5_000, "the failed follow to orphan the run").catch(() => undefined);
    expect({ asked, orphaned }).toEqual({ asked: 2, orphaned: [runId] });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S81, S80: nothing is sent from a queue while boot is restoring", () => {
  async function waitingMessage(taskId: string): Promise<string> {
    const waiting = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "turn", raw: "queued before the restart" });
    if (!waiting) throw new Error("enqueue failed");
    return waiting.id;
  }
  const stateOf = async (taskId: string, id: string): Promise<string | undefined> => (await queued.listAllForTask(taskId)).find((m) => m.id === id)?.state;

  test("S81: a run orphaned during boot starts nothing until the queue sweep", async () => {
    const taskId = await newTask("claude-code");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    await dbm.runs.setHostId(runId, newHostId());
    const waiting = await waitingMessage(taskId);
    let during: string | undefined;
    const restore = orch.__testing.setSdkBootForTest({
      attach: async (a) => {
        (a as { onOrphan?: () => void }).onOrphan?.();
        await Bun.sleep(700);
        during = await stateOf(taskId, waiting);
        return { kind: "never-started" } as never;
      },
    });
    try {
      await orch.reconcileOrphans();
    } finally {
      restore();
    }
    expect(during).toBe("queued");
  });

  test("S80: an OpenCode follow-up drain that fires while boot is restoring sends nothing", async () => {
    const idle = await newTask("claude-code");
    const waiting = await waitingMessage(idle);
    const taskId = await newTask("claude-code");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    await dbm.runs.setHostId(runId, newHostId());
    let during: string | undefined;
    const restore = orch.__testing.setSdkBootForTest({
      attach: async () => {
        await orch.__testing.opencodeDrainHookForTest(idle);
        await Bun.sleep(300);
        during = await stateOf(idle, waiting);
        return { kind: "never-started" } as never;
      },
    });
    try {
      await orch.reconcileOrphans();
    } finally {
      restore();
    }
    expect(during).toBe("queued");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S50: boot waits for no relaunch, and nothing is pumped before the sweep", () => {
  /** A `running` Claude run whose host never took its message. */
  async function unsentRun(): Promise<{ taskId: string; runId: string; messageId: string }> {
    const taskId = await newTask("claude-code");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: "0d0d0d0d-0000-4000-8000-000000000050", codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    await dbm.runs.setHostId(runId, newHostId());
    return { taskId, runId, messageId: msg.id };
  }

  test("a relaunch that has to wait does not hold boot, and the run stays followed", async () => {
    const taskId = await newTask("fx");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "fx", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    await dbm.runs.setHostId(runId, newHostId()); // a host that is gone and never took the message
    // A launch that is refused while another host of the task lives waits without end (`launchWhenFree`).
    let letGo!: () => void;
    const held = new Promise<null>((r) => { letGo = () => r(null); });
    let asked = 0;
    const restore = orch.__testing.setBootLaunchForTest(async () => { asked += 1; return held; });
    const boot = orch.reconcileOrphans().then(() => "booted" as const);
    try {
      expect(await Promise.race([boot, Bun.sleep(2_000).then(() => "held" as const)])).toBe("booted");
      await waitFor(() => asked === 1, 3_000, "the relaunch to be asked for");
      expect(await statusOf(runId)).toBe("running");
    } finally {
      letGo();
      await boot;
      restore();
    }
    await waitFor(async () => (await statusOf(runId)) === "orphaned", 5_000, "a launch that gives nothing to orphan the run");
  });

  test("a queue hook that fires while boot is restoring sends nothing", async () => {
    const idle = await newTask("claude-code");
    const waiting = await queued.enqueueMessage({ taskId: idle, harnessId: "claude-code", source: "turn", raw: "queued before the restart" });
    if (!waiting) throw new Error("enqueue failed");
    await unsentRun();
    let during: string | undefined;
    const restore = orch.__testing.setSdkBootForTest({
      attach: async () => {
        orch.__testing.queueDrainHookForTest(idle);
        await Bun.sleep(500);
        during = (await queued.listAllForTask(idle)).find((m) => m.id === waiting.id)?.state;
        return { kind: "never-started" } as never;
      },
    });
    try {
      await orch.reconcileOrphans();
    } finally {
      restore();
    }
    expect(during).toBe("queued");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review N31: a cancelled restart of a run that has a handle is settled by the handle alone", () => {
  test("an archive cancels the restart: the relaunch leaves the run to its handle's done", async () => {
    const taskId = await newTask("fx");
    const runId = crypto.randomUUID();
    const msg = await queued.enqueueMessage({ taskId, harnessId: "fx", source: "launch", raw: "do the thing" });
    if (!msg) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(msg.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    orch.__testing.registerActiveRunForTest(runId, taskId);
    await dbm.tasks.update(taskId, { archivedAt: Date.now() });
    const { LaunchCancelledError } = await import("./launch-wait.ts");
    const restore = orch.__testing.setBeforeBootSpawnForTest(() => { throw new LaunchCancelledError(); });
    try {
      const row = { id: runId, task_id: taskId, agent: "fx", started_at: Date.now() } as never;
      expect(await orch.__testing.relaunchRunForTest((await dbm.tasks.get(taskId))!, row, "fx", msg.id)).toBeNull();
    } finally {
      restore();
      orch.__testing.dropActiveRunForTest(runId);
    }
    expect(await statusOf(runId)).toBe("running");
  });
});

const SESSION = "7c1e2a52-6f6a-4a64-9d8a-0c4d4a8f1c22";

/** A claude of the old build, busy with a background command, held for this task by the sweep. */
async function keptSessionFor(taskId: string): Promise<InstanceType<typeof FakeProcs>> {
  const procs = new FakeProcs();
  procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude"); // the legacy server
  procs.add(101, 100, "sleep 0.5");
  procs.add(200, 100, `claude --session-id ${SESSION}`);
  procs.add(300, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 99'");
  await legacy.sweepLegacyTmux({
    process: procs.deps([]),
    dataDirPath: dataDir,
    hasRunningSubagents: async () => false,
    taskIdsForSession: async (sid) => (sid === SESSION ? [taskId] : []),
    runLineUuids: async () => new Set(),
    transcriptsOf: async () => [],
    latestRunIdOfTask: async (id) => (await dbm.runs.listForTask(id))[0]?.id ?? null,
  });
  expect(legacy.legacyBusy(taskId)).toBe(true);
  return procs;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M22 (= M17): a Stop reaches a session of the old build that the sweep kept", () => {
  /** A task whose first turn ended, with a kept session of the old build, and one message waiting behind it. */
  async function waitingBehindKeptSession(): Promise<{ taskId: string; runId: string; procs: InstanceType<typeof FakeProcs>; stateOf: () => Promise<string | undefined> }> {
    const taskId = await newTask("claude-code");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const runId = started.runId;
    await waitFor(async () => (await statusOf(runId)) === "succeeded", 10_000, "the first turn to end");
    const procs = await keptSessionFor(taskId);
    const sent = await orch.sendInput(runId, "after the old session", { typed: true });
    expect(sent.delivered).toBe(true);
    expect((await queued.listAllForTask(taskId)).find((m) => m.raw === "after the old session")?.typed).toBe(true);
    const stateOf = async (): Promise<string | undefined> => (await queued.listAllForTask(taskId)).find((m) => m.raw === "after the old session")?.state;
    expect(await stateOf()).toBe("queued");
    return { taskId, runId, procs, stateOf };
  }

  test("kept session + queued message + Stop: the session is ended and the message is sent", async () => {
    const { taskId, runId, procs, stateOf } = await waitingBehindKeptSession();
    expect(await orch.cancelRun(runId)).toBe(true);
    expect(procs.signalled(200)).toBe(true);
    // The fake driver never acknowledges a message, so "sent" is: taken from the queue for a run of its own.
    await waitFor(async () => (await stateOf()) !== "queued", 10_000, "the queued message to be sent");
    expect(await dbm.runs.listForTask(taskId)).toHaveLength(2);
  });

  test("the task's latest run carries a note while the kept session holds the task, so the panel can offer the Stop", async () => {
    const { taskId, runId } = await waitingBehindKeptSession();
    await waitFor(() => legacy.legacyNoteFor(runId) !== null, 3_000, "the note on the task's latest run").catch(() => undefined);
    expect(legacy.legacyNoteFor(runId)).not.toBeNull();
    await legacy.dropLegacyTask(taskId);
    await waitFor(() => legacy.legacyNoteFor(runId) === null, 3_000, "the note to go with the session");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M23: a Stop that ends an old session does the rest of a Stop too", () => {
  test("a held pipeline step with a kept session: the runner is told it was stopped, and nothing says it succeeded", async () => {
    const taskId = await newTask("claude-code");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const runId = started.runId;
    await waitFor(async () => (await statusOf(runId)) === "succeeded", 10_000, "the turn to end");
    await keptSessionFor(taskId);
    // Make it a pipeline step held by a background agent: its card stays Running after the turn.
    dbm.db.run("UPDATE tasks SET pipeline_parent_id = ?, \"column\" = 'running' WHERE id = ?", ["parent-of-" + taskId, taskId]);
    await dbm.subagents.insertIfAbsent({ id: "agent-m23-" + taskId, taskId, runId: null, parentKind: "subagent", agentType: "Explore", description: "still working", spawnDepth: 1, sourcePath: path.join(ROOT, "no-such.jsonl"), status: "running", startedAt: Date.now(), endedAt: null });
    const reported: string[] = [];
    const succeeded: string[] = [];
    const prev = orch.setHeldStepStoppedHandler((id) => { reported.push(id); });
    const unsubscribe = orch.subscribeGlobal((e) => { if (e.kind === "run-status" && e.taskId === taskId && e.status === "succeeded") succeeded.push(e.status); });
    try {
      expect(await orch.cancelRun(runId)).toBe(true);
      await Bun.sleep(300);
      expect({ reported, succeeded }).toEqual({ reported: [taskId], succeeded: [] });
    } finally {
      unsubscribe();
      orch.setHeldStepStoppedHandler(prev);
    }
  });

  test("Run is refused while the old session still works: no second agent starts beside it", async () => {
    const taskId = await newTask("claude-code");
    await keptSessionFor(taskId);
    const started = await orch.startTask(taskId);
    expect("error" in started ? started.code : "started a run beside the old session").toBe("legacy-session");
    expect(await dbm.runs.listForTask(taskId)).toHaveLength(0);
    await legacy.dropLegacyTask(taskId);
    expect("error" in (await orch.startTask(taskId))).toBe(false);
  });

  test("a follow-up still starting when Stop ends the old session is stopped too", async () => {
    const taskId = await newTask("claude-code");
    const first = await orch.startTask(taskId);
    if ("error" in first) throw new Error(first.error);
    await waitFor(async () => (await statusOf(first.runId)) === "succeeded", 10_000, "the first turn to end");
    // A run that is `running` with no handle yet (its spawn is pending), then the sweep's kept session.
    const runId = crypto.randomUUID();
    await dbm.runs.insert({ id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null } as Parameters<typeof dbm.runs.insert>[0]);
    dbm.db.run("UPDATE tasks SET run_id = ?, \"column\" = 'running' WHERE id = ?", [runId, taskId]);
    await keptSessionFor(taskId);
    expect(await orch.cancelRun(runId)).toBe(true);
    // The pending spawn asks for the recorded Stop before it registers.
    expect(orch.__testing.pendingStopForTest(runId)).toBe(true);
    orch.__testing.pendingStopForTest(runId, false);
    await dbm.runs.update(runId, { status: "cancelled", endedAt: Date.now() });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review S48 (sibling of M18): a message sent while the folder-trust card waits", () => {
  test("send while the trust card waits: queued, then delivered", async () => {
    const taskId = await newTask("claude-code");
    delete process.env.AGETOR_CLAUDE_DRIVER; // the trust card is asked for a real launch only
    const starting = orch.startTask(taskId);
    await waitFor(() => interactions.listPendingForTask(taskId).length > 0, 20_000, "the folder-trust card");
    const card = interactions.listPendingForTask(taskId)[0] as unknown as { id: string; choices: Array<{ key: string; label: string }> };
    // From here nothing real is launched: once "Trust" is pressed the run goes to the in-process fake.
    process.env.AGETOR_CLAUDE_DRIVER = "fake";
    const runId = (await dbm.tasks.get(taskId))?.runId;
    if (!runId) throw new Error("no run behind the card");
    const sent = await orch.sendInput(runId, "typed under the card");
    expect({ delivered: sent.delivered, reason: sent.delivered ? "" : sent.reason }).toEqual({ delivered: true, reason: "" });
    const stateOf = async (): Promise<string | undefined> => (await queued.listAllForTask(taskId)).find((m) => m.raw === "typed under the card")?.state;
    expect(await stateOf()).toBe("queued");
    const yes = card.choices.find((c) => c.label === "Trust") ?? card.choices[0]!;
    expect(await orch.answerTrustCard(card.id, { key: yes.key })).toEqual({ ok: true });
    await starting;
    // The fake driver never acknowledges a message, so "sent" is: taken from the queue once the launch has its grant.
    await waitFor(async () => (await stateOf()) !== "queued", 15_000, "the message to be sent after the grant");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review M19 and M20, the boot side: what a re-attached Claude run is told", () => {
  test("every message of the run, in any state, oldest first, and when the run began", async () => {
    const taskId = await newTask("claude-code");
    const runId = crypto.randomUUID();
    const startedAt = Date.now() - 60_000;
    const first = await queued.enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: "do the thing" });
    if (!first) throw new Error("enqueue failed");
    const started = await queued.startRunForMessage(first.id, {
      taskId,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId, agent: "claude-code", status: "running", startedAt, endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: "0d0d0d0d-0000-4000-8000-000000000019", codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    await queued.markDelivered(first.id, runId); // its turn ended: delivered
    // A follow-up sent mid-turn, still not read when the app quit.
    await Bun.sleep(5);
    const second = await queued.enqueueSending({ taskId, harnessId: "claude-code", source: "turn", raw: "and then this" }, runId);
    if (!second) throw new Error("enqueue failed");
    await dbm.runs.setHostId(runId, newHostId());
    const asked: Array<{ msgIds: readonly string[]; openedAt: number | undefined }> = [];
    const restore = orch.__testing.setSdkBootForTest({
      attach: async (a) => {
        asked.push({ msgIds: a.msgIds, openedAt: (a as { openedAt?: number }).openedAt });
        let end!: (code: number) => void;
        const done = new Promise<number>((r) => { end = r; });
        const agent = { done, kill: () => end(130) } as unknown as Awaited<ReturnType<typeof import("./claude-sdk-driver.ts").attachSdkRun>> extends { agent: infer A } ? A : never;
        return { kind: "attached", agent, liveness: { kind: "alive", reason: "connected", taskId, runId, mode: "claude-sdk" } };
      },
    });
    try {
      await orch.reconcileOrphans();
    } finally {
      restore();
    }
    expect(asked).toEqual([{ msgIds: [first.id, second.id], openedAt: startedAt }]);
  });
});

// §3.3 row 6 starts a run's message again only on proof that the host never took it. A dead host's log that exists but cannot
// be read is no such proof (N55, the one-shot and ACP siblings of the Claude case in claude-sdk-driver-boot.test.ts): boot keeps
// following the run, as for a host it cannot check yet, and goes by the log once it reads.
describe.skipIf(AGETOR_WINDOWS_SKIP)("review N55 (siblings): a dead one-shot or ACP host whose log cannot be read", () => {
  for (const agent of ["fx", "codex"] as const) {
    test(`${agent}: boot starts nothing while the log cannot be read, and starts the run again once when it reads and shows the message was never taken`, async () => {
      const taskId = await newTask(agent);
      const runId = crypto.randomUUID();
      const msg = await queued.enqueueMessage({ taskId, harnessId: agent, source: "launch", raw: "do the thing" });
      if (!msg) throw new Error("enqueue failed");
      const started = await queued.startRunForMessage(msg.id, {
        taskId,
        taskPatch: { column: "running", runId },
        run: {
          id: runId, taskId, agent, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
          claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
        },
      });
      expect(started.started).toBe(true);
      // A host with no state file and no launch file, gone for longer than the start grace (dead), whose log opens and then fails
      // to read (a directory: EISDIR, as in the registry N37 tests).
      const hostId = newHostId();
      const log = hostFile(hostId, "log");
      mkdirSync(log);
      const old = new Date(Date.now() - 5 * 60_000);
      utimesSync(log, old, old);
      await dbm.runs.setHostId(runId, hostId);
      let relaunched = 0;
      const restore = orch.__testing.setBootLaunchForTest(async () => {
        relaunched += 1;
        throw new Error("stop here: the start is what is asked");
      });
      const reconnecting = async (): Promise<boolean> =>
        (await dbm.runs.events(runId)).some((e) => e.stream === "status" && e.data.includes(RECONNECTING_STATUS_MARKER));
      try {
        await orch.reconcileOrphans();
        // Boot has decided: it follows the run (the reconnecting line), or it started the message again.
        await waitFor(async () => relaunched > 0 || (await reconnecting()), 10_000, "boot to follow the run, or to start it again");
        const before = (await queued.listAllForTask(taskId)).find((m) => m.id === msg.id);
        expect({ relaunched, status: await statusOf(runId), message: before?.state, attempts: before?.attempts, reconnecting: await reconnecting() })
          .toEqual({ relaunched: 0, status: "running", message: "sending", attempts: 1, reconnecting: true });

        // The log reads again, and it holds nothing for the message: the run is started again, once (the seam's start throws,
        // so the run then ends orphaned).
        rmSync(log, { recursive: true });
        writeFileSync(log, "", { mode: 0o600 });
        utimesSync(log, old, old);
        await waitFor(async () => (await statusOf(runId)) !== "running", 15_000, "the run to go by its log");
        expect({ relaunched, status: await statusOf(runId) }).toEqual({ relaunched: 1, status: "orphaned" });
      } finally {
        restore();
        rmSync(log, { recursive: true, force: true });
      }
    });
  }
});

// The lifecycle matrix (docs/architecture/agent-host.md), row "Account switch": refused while the host is starting (E) or unknown
// (F). The real-host cells are in host/lifecycle-account.it.test.ts; this is the third way a turn's host is not answering: a
// run boot still follows in the background because its host could not be attached yet (F-LC-3).
describe.skipIf(AGETOR_WINDOWS_SKIP)("review F-LC-3: Switch to next account while boot still follows the task's run", () => {
  test("claude: refused (busy), nothing scheduled, the run stays followed", async () => {
    const { harnessStacks } = await import("./harness-stacks.ts");
    const acct2 = "boot-lc-acct-2";
    const acct2Home = path.join(ROOT, "claude-acct2");
    mkdirSync(acct2Home, { recursive: true });
    writeFileSync(path.join(acct2Home, ".claude.json"), "{}");
    writeFileSync(path.join(acct2Home, ".credentials.json"), "{}");
    const acct1Credentials = path.join(process.env.CLAUDE_CONFIG_DIR!, ".credentials.json");
    writeFileSync(acct1Credentials, "{}");
    if (!dbm.harnesses.get(acct2)) dbm.harnesses.insert({ id: acct2, kind: "claude-code", label: "Claude (account 2)", home: acct2Home } as never);
    dbm.harnesses.setEnabled(acct2, true);
    const stack = await harnessStacks.create({ label: "boot lifecycle switch", kind: "claude-code", members: ["claude-code", acct2] });
    try {
      const { taskId, runId } = await followedRun("claude-code");
      let answer: { status?: string; code?: string };
      try {
        answer = { status: (await orch.switchTaskAccountNow(taskId)).status };
      } catch (err) {
        if (!(err instanceof orch.SwitchAccountRefusedError)) throw err;
        answer = { code: err.body.code };
      }
      const task = await dbm.tasks.get(taskId);
      expect({ answer, agent: task?.agent, scheduled: task?.harnessState?.scheduledSwitch ?? null, run: await statusOf(runId) })
        .toEqual({ answer: { code: "busy" }, agent: "claude-code", scheduled: null, run: "running" });
    } finally {
      await harnessStacks.delete(stack.id).catch(() => undefined);
      rmSync(acct1Credentials, { force: true });
    }
  });
});
