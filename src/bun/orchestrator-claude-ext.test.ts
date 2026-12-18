// What the orchestrator and the Claude launch ask of the extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.6, §3.11,
// §3.18, §4 T14, §7.1): the hold of every launch, the driver's hooks, the helper sessions closed before a folder goes, and
// "Restart session". On real agent hosts with the Claude stub (`claude-sdk-driver-test-util.ts`).

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LaunchHold } from "./claude-ext/types.ts";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";
import { trustCardId } from "./claude-cards.ts";
import { readStubStarts } from "./fixtures/claude/index.ts";
import { rejectionOf } from "./rejection-test-util.ts";

const {
  ROOT, CONFIG, STUB_LOG, readStubLog, stubIn, pidAlive, trustSync, tasks, runs, orchestrator, driver, interactions, until, waitColumn,
  hostIdOf, hostPidOf, start, newTask, idleTask, untilHanging, workdir, crashDuringTrustCard, restartCore, DATA, registry, eventsOf,
  trayTexts, readRecords,
} = await setupClaudeSdkSuite(() => import("./db.ts"));
const { db, harnesses, tasks: tasksSync } = await import("./db.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { snapshotTestTasks } = await import("./test-data-dir.ts");
const { harnessStacks } = await import("./harness-stacks.ts");
const { getClaudeExt } = await import("./claude-ext/index.ts");
const { hostPaths } = await import("./host/paths.ts");
const ext = getClaudeExt();

const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
afterAll(async () => {
  await ext.sessions.closeForHarness("claude-code");
  restoreTasks();
  restoreHarnesses();
});

const HELD = { mcpServers: { "repo-tool": { command: "/bin/echo", args: ["definition-of-the-server"] } } };

/** A folder whose `.mcp.json` asks for a server nobody approved. */
function askingFolder(name: string, trusted = true): string {
  const dir = trusted ? workdir(name) : realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify(HELD));
  return dir;
}

/** The same in a repository, for tasks with a worktree of their own. */
function askingRepo(name: string): string {
  const dir = askingFolder(name);
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first"]]) {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  return dir;
}

async function taskIn(folder: string, prompt: string, o: { agent?: string; isolation?: "none" | "worktree" } = {}): Promise<string> {
  const made = await orchestrator.createTask({ title: "ext", prompt, agent: o.agent ?? "claude-code", workdir: folder, isolation: o.isolation ?? "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in made) throw new Error(made.error);
  return made.task.id;
}

/** The Claude processes started in a folder, with what each was told to hold. */
function launchesIn(folder: string): Array<{ pid: number; configDir: string | null; resume: boolean; held: unknown; strict: boolean }> {
  return readStubLog(STUB_LOG).flatMap((e) => {
    if (e.dir !== "argv" || !e.argv.includes("--input-format") || e.cwd !== folder) return [];
    const at = e.argv.findIndex((a) => a === "--settings" || a.startsWith("--settings="));
    const settings = at < 0 ? "{}" : e.argv[at]!.startsWith("--settings=") ? e.argv[at]!.slice("--settings=".length) : e.argv[at + 1]!;
    return [{
      pid: e.pid,
      configDir: e.configDir,
      resume: e.argv.some((a) => a === "--resume" || a.startsWith("--resume=")),
      held: (JSON.parse(settings) as Record<string, unknown>).disabledMcpjsonServers,
      strict: e.argv.some((a) => a.startsWith("--strict-mcp-config")),
    }];
  });
}

/** Every question about what a task's launch may start. */
async function holdsAsked(taskId: string, work: () => Promise<void>): Promise<Array<{ harness: string; cwd: string; census: string }>> {
  const spy = spyOn(ext, "launchHold");
  try {
    await work();
    return spy.mock.calls.flatMap(([a]) => (a.taskId === taskId && a.census === "run" ? [{ harness: a.harness.id, cwd: a.cwd, census: a.census }] : []));
  } finally {
    spy.mockRestore();
  }
}

const runsOf = async (id: string) => await runs.listForTask(id);
const errorCode = async (asked: Promise<unknown>): Promise<string | undefined> => ((await rejectionOf(asked)) as { code?: string }).code;

describe("the one way to a Claude process", () => {
  test("spawnClaudeOnHost asserts the trust and gives the driver the question to ask before a host starts, and the one that tells of a Stop", () => {
    const code = readFileSync(path.join(import.meta.dir, "agents.ts"), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    expect([...code.matchAll(/\bspawnClaudeSdk\(/g)]).toHaveLength(1);
    const from = code.slice(code.indexOf("async function spawnClaudeOnHost("));
    const body = from.slice(0, from.indexOf("\n}\n"));
    expect(body).toMatch(/assertClaudeTrustGrant\(trustGrant[^]*await spawnClaudeSdk\(\{[^]*\n    extHold: \(\) => claudeLaunchHold\([^]*launchCancelled: args\.launchCancelled[^]*\}\);\n  claudeExtSessionLaunched\(taskId\);/);
    expect([...code.matchAll(/\bclaudeLaunchHold\(/g)]).toHaveLength(2); // its definition and this call
    expect([...code.matchAll(/\bclaudeExtLaunchHold\(/g)]).toHaveLength(1);
  });
});

describe.skipIf(WINDOWS_SKIP)("every launch of a task asks what it may start, and starts with the answer", () => {
  test("the first start, a resumed session, and the launch after the session was restarted", async () => {
    const folder = askingFolder("paths");
    const id = await taskIn(folder, "say hello");
    const launched = [spyOn(ext.propagate, "sessionLaunched"), spyOn(ext.notices, "sessionLaunched")];
    try {
      const asked = await holdsAsked(id, async () => {
        const first = await start(id);
        await waitColumn(id, "review");

        // A message on the live session starts no process, so nothing is asked for it.
        expect((await orchestrator.sendInput(first, "on the same process")).delivered).toBe(true);
        await until(async () => (await runsOf(id)).length === 2, 10_000, "the second run");
        await waitColumn(id, "review");
        expect(launchesIn(folder)).toHaveLength(1);

        // Its host went away on its own.
        const pid = await hostPidOf(await hostIdOf(first));
        process.kill(pid, "SIGTERM");
        await until(async () => ext.sessions.live().every((s) => s.taskId !== id), 20_000, "the session to end");
        await orchestrator.sendInput((await tasks.get(id))!.runId!, "on a new process");
        await until(async () => (await runsOf(id)).length === 3, 10_000, "the third run");
        await waitColumn(id, "review");

        expect(await orchestrator.restartClaudeSession(id)).toEqual({ ok: true });
        await orchestrator.sendInput((await tasks.get(id))!.runId!, "after the restart");
        await until(async () => (await runsOf(id)).length === 4, 10_000, "the fourth run");
        await waitColumn(id, "review");
      });
      const ask = { harness: "claude-code", cwd: folder, census: "run" };
      expect(asked).toEqual([ask, ask, ask]);
      expect(launchesIn(folder)).toMatchObject([
        { held: ["repo-tool"], strict: false, resume: false },
        { held: ["repo-tool"], strict: false, resume: true },
        { held: ["repo-tool"], strict: false, resume: true },
      ]);
      for (const spy of launched) expect(spy.mock.calls.filter(([t]) => t === id)).toHaveLength(3);
      expect(readStubStarts(CONFIG).filter((s) => s.cwd === folder)).toEqual([]);
    } finally {
      for (const spy of launched) spy.mockRestore();
    }
    await orchestrator.deleteTask(id);
  }, 120_000);

  test("a run started again at boot, and nothing is asked before the user has trusted the folder", async () => {
    const folder = askingFolder("boot", false);
    const id = await taskIn(folder, "after the restart");
    let beforeTrust = -1;
    const asked = await holdsAsked(id, async () => {
      const runId = await start(id);
      await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
      await crashDuringTrustCard(id, runId);
      await restartCore();
      await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the same card, asked again");
      beforeTrust = (ext.launchHold as unknown as { mock: { calls: Array<[{ taskId?: string }]> } }).mock.calls.filter(([a]) => a.taskId === id).length;
      expect(await orchestrator.answerTrustCard(trustCardId(runId), { key: "1" })).toEqual({ ok: true });
      await until(async () => (await runs.get(runId))?.status === "succeeded", 60_000, "the run");
    });
    expect(beforeTrust).toBe(0);
    expect(asked).toHaveLength(1);
    expect(launchesIn(folder)).toMatchObject([{ held: ["repo-tool"], strict: false }]);
    await orchestrator.deleteTask(id);
  }, 120_000);

  test("the continuation on another account of the stack, asked for that account", async () => {
    const home = path.join(ROOT, "acct-2");
    mkdirSync(home);
    for (const dir of [CONFIG, home]) writeFileSync(path.join(dir, ".credentials.json"), "{}");
    writeFileSync(path.join(home, ".claude.json"), "{}");
    harnesses.insert({ id: "ext-acct-2", kind: "claude-code", label: "Second", home } as never);
    harnesses.setEnabled("ext-acct-2", true);
    const stack = await harnessStacks.create({ label: "ext stack", kind: "claude-code", members: ["claude-code", "ext-acct-2"] });
    const folder = askingFolder("swap");
    const id = await taskIn(folder, "say hello");
    try {
      const asked = await holdsAsked(id, async () => {
        const first = await start(id);
        await waitColumn(id, "review");
        await orchestrator.sendInput(first, "limit now __stub_limit__");
        await until(async () => (await tasks.get(id))?.agent === "ext-acct-2", 30_000, "the switch");
        await waitColumn(id, "review", 60_000);
      });
      expect(asked.map((a) => a.harness)).toEqual(["claude-code", "ext-acct-2"]);
      expect(launchesIn(folder)).toMatchObject([
        { configDir: CONFIG, held: ["repo-tool"] },
        { configDir: home, held: ["repo-tool"] },
      ]);
    } finally {
      await orchestrator.deleteTask(id);
      await ext.sessions.closeForHarness("ext-acct-2");
      await harnessStacks.delete(stack.id);
    }
  }, 120_000);

  test("what cannot be judged starts with no server, and the log says so without quoting one", async () => {
    const lines: string[] = [];
    const hold = spyOn(ext, "launchHold");
    const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    const boom = new Error('cannot read {"command":"definition-of-the-server"}');
    try {
      // The manager fails.
      const failing = askingFolder("failing");
      hold.mockRejectedValueOnce(boom);
      const a = await taskIn(failing, "say hello");
      await start(a);
      await waitColumn(a, "review");
      expect(launchesIn(failing)).toMatchObject([{ strict: true }]);
      expect(lines.filter((l) => l.includes(a) && l.includes("starts without MCP servers"))).toHaveLength(1);

      // So does its own way to say so: the launch still does not take that for "nothing to hold".
      const throwing = askingFolder("throwing");
      hold.mockRejectedValueOnce(boom);
      warn.mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
        if (lines.at(-1)!.includes("the launch hold could not be asked")) throw boom;
      });
      const b = await taskIn(throwing, "say hello");
      await start(b);
      await waitColumn(b, "review");
      expect(lines.filter((l) => l.includes("the launch hold could not be asked"))).toHaveLength(2);
      expect(launchesIn(throwing)).toMatchObject([{ strict: true }]);
      expect(lines.filter((l) => l.includes(b) && l.includes("starts without MCP servers"))).toHaveLength(1);

      // Strict for another reason is the manager's to tell the user, not an error.
      const old = askingFolder("old");
      hold.mockResolvedValueOnce({ settings: {}, strict: true, pending: [], reason: "claude-too-old" });
      const c = await taskIn(old, "say hello");
      await start(c);
      await waitColumn(c, "review");
      expect(launchesIn(old)).toMatchObject([{ strict: true }]);
      expect(lines.filter((l) => l.includes(c) && l.includes("starts without MCP servers"))).toEqual([]);
      expect(lines.join("\n")).not.toContain("definition-of-the-server");
      for (const id of [a, b, c]) await orchestrator.deleteTask(id);
    } finally {
      warn.mockRestore();
      hold.mockRestore();
    }
  }, 120_000);

  test.each(["Stop", "delete", "archive"] as const)("%s while the hold is being worked out: no process is started", async (how) => {
    const folder = askingFolder("cancelled");
    const id = await taskIn(folder, "say hello");
    const answer = Promise.withResolvers<LaunchHold>();
    let asked = false;
    const hold = spyOn(ext, "launchHold").mockImplementation((a) => {
      if (a.taskId === id) asked = true;
      return answer.promise;
    });
    try {
      const runId = await start(id);
      await until(async () => asked, 15_000, "the hold to be asked for");
      const ended = how === "Stop" ? orchestrator.cancelRun(runId) : how === "delete" ? orchestrator.deleteTask(id) : orchestrator.archiveTask(id, { force: true, stopRun: true, awaitTeardown: true });
      // None of them waits for the answer, or it has been asked for and the launch sees it.
      if (how === "Stop") await ended;
      else await until(async () => (how === "delete" ? (await tasks.get(id)) === null : (await tasks.get(id))?.archivedAt != null), 20_000, `the ${how}`);
      answer.resolve({ settings: {}, strict: false, pending: [] });
      await ended;
      await until(async () => !orchestrator.liveRunTaskIds().includes(id), 20_000, "the start to be over");
      expect(launchesIn(folder)).toEqual([]);
      if (how !== "delete") expect((await runs.get(runId))?.status).toBe("cancelled");
    } finally {
      answer.resolve({ settings: {}, strict: false, pending: [] });
      hold.mockRestore();
    }
    if (how !== "delete") await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("a launch that waits for an earlier host of the task", () => {
  /** An idle task whose host this core no longer follows, as after a lost session: the next message needs a new host, and waits for the old one. */
  async function leftBehind(name: string): Promise<{ id: string; folder: string; runId: string; hostId: string; host: number; agent: number }> {
    const folder = workdir(name);
    const id = await taskIn(folder, "say hello");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const left = { id, folder, runId, hostId, host: await hostPidOf(hostId), agent: launchesIn(folder)[0]!.pid };
    driver.__disposeSdkDriverForTest();
    return left;
  }
  const waiting = async (id: string): Promise<void> =>
    until(async () => (await eventsOf(id, "status")).some((l) => l.includes("has not left yet")), 15_000, "the launch to wait");
  const ask = (folder: string): void => writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify(HELD));

  test("a server its project asks for meanwhile is held by the new host; nothing is judged while the old one is there", async () => {
    const t = await leftBehind("wait");
    const oldAlive: boolean[] = [];
    const real = ext.launchHold;
    const hold = spyOn(ext, "launchHold").mockImplementation((a) => {
      if (a.taskId === t.id && a.census !== "none") oldAlive.push(pidAlive(t.host));
      return real(a);
    });
    try {
      const sent = orchestrator.sendInput(t.runId, "on a new host");
      await waiting(t.id);
      ask(t.folder);
      await registry.stopHost(DATA, t.hostId, { force: true });
      await sent;
      await until(async () => (await runsOf(t.id)).length === 2 && launchesIn(t.folder).length === 2, 20_000, "the new host");
      await waitColumn(t.id, "review");
    } finally {
      hold.mockRestore();
    }
    expect(oldAlive).toEqual([false]);
    expect(launchesIn(t.folder).map((l) => l.held)).toEqual([undefined, ["repo-tool"]]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("what a dead host left running is ended before anything is judged", async () => {
    const t = await leftBehind("leftover");
    // It ends only by force, some seconds after it was asked to: longer than a question takes.
    process.kill(t.agent, "SIGSTOP");
    process.kill(t.host, "SIGKILL");
    await until(async () => !pidAlive(t.host), 10_000, "the host to be gone");
    expect(pidAlive(t.agent)).toBe(true);
    const agentAlive: boolean[] = [];
    const real = ext.launchHold;
    const hold = spyOn(ext, "launchHold").mockImplementation((a) => {
      if (a.taskId === t.id) agentAlive.push(pidAlive(t.agent));
      return real(a);
    });
    try {
      await orchestrator.sendInput(t.runId, "after the crash");
      await until(async () => launchesIn(t.folder).length === 2, 30_000, "the new host");
      await waitColumn(t.id, "review");
    } finally {
      hold.mockRestore();
      if (pidAlive(t.agent)) process.kill(t.agent, "SIGKILL");
    }
    expect(agentAlive).toEqual([false]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("a Stop ends the wait: no host is started, the run is cancelled and its message goes to the tray", async () => {
    const t = await leftBehind("stopwait");
    const sent = orchestrator.sendInput(t.runId, "never read");
    await waiting(t.id);
    const runId = (await tasks.get(t.id))!.runId!;
    expect(runId).not.toBe(t.runId);
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the run to be cancelled");
    await sent;
    await until(async () => !orchestrator.liveRunTaskIds().includes(t.id), 10_000, "the start to be over");
    expect(await trayTexts(t.id)).toEqual(["never read"]);
    // The old host was in the way until now: without it nothing starts either.
    expect(pidAlive(t.host)).toBe(true);
    await registry.stopHost(DATA, t.hostId, { force: true });
    await orchestrator.sendInput(runId, "read");
    await until(async () => launchesIn(t.folder).length === 2, 20_000, "the host of the next message");
    await waitColumn(t.id, "review");
    expect(stubIn(readStubLog(STUB_LOG)).some((m) => m.type === "user" && JSON.stringify(m).includes("never read"))).toBe(false);
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("a change of the task while the hold is being judged", () => {
  test("the mode and the model reach the session", async () => {
    const id = await newTask("change", "hang __stub_hang__", "plan");
    const answer = Promise.withResolvers<LaunchHold>();
    let asked = false;
    const hold = spyOn(ext, "launchHold").mockImplementation((a) => {
      if (a.taskId === id) asked = true;
      return answer.promise;
    });
    try {
      const runId = await start(id);
      await until(async () => asked, 15_000, "the hold to be asked for");
      const before = (await tasks.get(id))!;
      const after = (await tasks.update(id, { mode: "ask", model: "sonnet-5.5" }))!;
      await orchestrator.reconcileTaskSession(id, before, after);
      answer.resolve({ settings: {}, strict: false, pending: [] });
      const hostId = await hostIdOf(runId);
      // A command's id is its type, its value and a time.
      const sent = (): string[] => readRecords(DATA, hostId).flatMap((r) => (r.k === "cmd" && r.type.startsWith("set-") ? [r.id.replace(/-[^-]+$/, "")] : []));
      await until(async () => sent().length === 2, 15_000, "the session to be told");
      expect(sent()).toEqual(["set-mode-ask", expect.stringMatching(/^set-model-.*sonnet-5-5/)]);
    } finally {
      answer.resolve({ settings: {}, strict: false, pending: [] });
      hold.mockRestore();
    }
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("the driver's hooks", () => {
  test("a session with no open turn is caught up; one that ended is told to the app", async () => {
    const idle = spyOn(ext.propagate, "sessionIdle");
    const changed = spyOn(ext.notices, "changed");
    try {
      const t = await idleTask("hooks");
      const told = (): number => changed.mock.calls.filter(([, id]) => id === t.id).length;
      await until(async () => idle.mock.calls.some(([id]) => id === t.id) && told() > 0, 10_000, "the idle session to be caught up");
      const before = { idle: idle.mock.calls.length, told: told() };
      process.kill(await hostPidOf(t.hostId), "SIGTERM");
      await until(async () => told() > before.told, 20_000, "the end of the session to be told");
      expect(idle.mock.calls.length).toBe(before.idle);
      await orchestrator.deleteTask(t.id);
    } finally {
      idle.mockRestore();
      changed.mockRestore();
    }
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("a folder that goes: the manager's helper sessions leave it first", () => {
  /** What was true when the sessions of a task were closed, once they were, and when the teardown they were closed for was over. */
  function watchClosing(look: () => Promise<unknown>) {
    const seen: Array<{ taskId: string; until: Promise<unknown>; before: unknown; after: unknown; get: string | undefined }> = [];
    const over: unknown[] = [];
    const close = ext.sessions.closeForTask.bind(ext.sessions);
    const spy = spyOn(ext.sessions, "closeForTask").mockImplementation(async (taskId, teardown) => {
      const before = await look();
      if (seen.every((s) => s.until !== teardown)) void teardown.then(async () => void over.push(await look()));
      await close(taskId, teardown);
      seen.push({ taskId, until: teardown, before, after: await look(), get: await errorCode(ext.sessions.get({ task: taskId })) });
    });
    return { seen, over, stop: () => spy.mockRestore() };
  }

  // A helper session gets nothing of Agetor's own environment, so the account says where its Claude logs.
  const AGENT = "ext-goes";
  beforeAll(() => {
    const home = path.join(ROOT, AGENT);
    mkdirSync(home);
    writeFileSync(path.join(home, ".claude.json"), "{}");
    harnesses.insert({ id: AGENT, kind: "claude-code", label: "Goes", home, env: { CLAUDE_STUB_LOG: STUB_LOG } } as never);
    harnesses.setEnabled(AGENT, true);
  });
  afterAll(() => ext.sessions.closeForHarness(AGENT));

  /** Asks for a task that has no session: the Claude process of the helper session that was started in the folder. */
  async function helperOf(taskId: string, folder: string): Promise<number> {
    const before = launchesIn(folder).length;
    await (await ext.sessions.get({ task: taskId })).call("capabilities");
    await until(async () => launchesIn(folder).length === before + 1, 10_000, "the helper session's Claude");
    return launchesIn(folder).at(-1)!.pid;
  }

  test.each([["delete", "host"], ["archive", "host"], ["delete", "helper"], ["archive", "helper"]] as const)("%s, with a %s in the folder: helper sessions are closed before anything else goes, and a request until the end starts none", async (how, who) => {
    const id = await taskIn(askingRepo(`goes-${how}-${who}`), "say hello", { isolation: "worktree", agent: AGENT });
    const runId = await start(id);
    await waitColumn(id, "review");
    const folder = (await tasks.get(id))!.worktreePath!;
    let pid = await hostPidOf(await hostIdOf(runId));
    if (who === "helper") {
      expect(await orchestrator.restartClaudeSession(id)).toEqual({ ok: true });
      pid = await helperOf(id, folder); // no session is left: a helper session answers
    }
    expect([pidAlive(pid), existsSync(folder)]).toEqual([true, true]);
    const started = launchesIn(folder).length;
    const watch = watchClosing(async () => ({ alive: pidAlive(pid), folder: existsSync(folder), row: (await tasks.get(id)) !== null }));
    try {
      if (how === "delete") await orchestrator.deleteTask(id);
      else expect(await orchestrator.archiveTask(id, { force: true, awaitTeardown: true })).toMatchObject({ teardown: { removed: true } });
      await until(async () => watch.over.length > 0, 10_000, "the teardown to be over");
    } finally {
      watch.stop();
    }
    expect(watch.seen).toEqual([{
      taskId: id,
      until: expect.any(Promise),
      before: { alive: true, folder: true, row: true },
      after: { alive: who === "host", folder: true, row: true },
      get: "ext-no-session",
    }]);
    // It lasts until the worktree is gone, and with a delete the row.
    expect(watch.over).toEqual([{ alive: false, folder: false, row: how === "archive" }]);
    expect(launchesIn(folder)).toHaveLength(started);
    if (how === "archive") await orchestrator.deleteTask(id);
  }, 120_000);

  test.each(["delete", "archive"] as const)("%s of a pipeline: its steps and helpers are closed for as long as the parent is, archived ones included", async (how) => {
    const parent = await taskIn(askingRepo(`pipe-${how}`), "say hello", { isolation: "worktree", agent: AGENT });
    await start(parent);
    await waitColumn(parent, "review");
    const row = tasksSync.get(parent)!;
    const folder = row.worktreePath!;
    const [step, archived, helper] = [randomUUID(), randomUUID(), randomUUID()];
    const base = { ...row, runId: null, pipelineParentId: parent, pipelineStepId: "s1" };
    tasksSync.insert({ ...base, id: step });
    tasksSync.insert({ ...base, id: archived, archivedAt: Date.now() });
    tasksSync.insert({ ...base, id: helper, pipelineStepId: null, helperOfTaskId: step, helperRound: 0 });
    if (how === "delete") db.run("UPDATE tasks SET pipeline_id = 'ext-pipeline' WHERE id = ?", [parent]);
    const family = [parent, step, archived, helper].sort();

    // A step has a helper session in the shared folder.
    const pid = await helperOf(step, folder);
    expect(pidAlive(pid)).toBe(true);
    const started = launchesIn(folder).length;

    const watch = watchClosing(async () => ({ helper: pidAlive(pid), folder: existsSync(folder) }));
    try {
      if (how === "delete") await orchestrator.deleteTask(parent);
      else await orchestrator.archiveTask(parent, { force: true, awaitTeardown: true });
      await until(async () => !existsSync(folder), 20_000, "the folder to go");
      await until(async () => watch.over.length > 0, 10_000, "the teardown to be over");
    } finally {
      watch.stop();
    }
    // The teardown that takes the folder is the parent's: every one of them waits for that one.
    const ofParent = watch.seen.filter((s) => s.until === watch.seen.find((p) => p.taskId === parent)!.until);
    expect([...new Set(ofParent.map((s) => s.taskId))].sort()).toEqual(family);
    for (const s of ofParent) expect(s).toMatchObject({ after: { folder: true }, get: "ext-no-session" });
    expect(watch.over.at(-1)).toEqual({ helper: false, folder: false });
    expect(launchesIn(folder)).toHaveLength(started);
    if (how === "archive") await orchestrator.deleteTask(parent);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("restartClaudeSession", () => {
  test("refused while a run is open; with no session there is nothing to end; not for another agent's task or one that is gone", async () => {
    const id = await newTask("busy", "hang __stub_hang__");
    expect(await orchestrator.restartClaudeSession(id)).toEqual({ ok: true }); // it never ran
    const pid = await hostPidOf(await hostIdOf(await start(id)));
    await untilHanging(id);
    expect(await orchestrator.restartClaudeSession(id)).toEqual({ ok: false, code: "ext-busy" });
    expect([pidAlive(pid), driver.liveSdkSessionsView().some((s) => s.taskId === id && s.turnOpen)]).toEqual([true, true]);
    await orchestrator.deleteTask(id);
    expect(await orchestrator.restartClaudeSession(id)).toEqual({ ok: false, code: "not-found" });
    const codex = await taskIn(workdir("codex"), "p", { agent: "codex" });
    expect(await orchestrator.restartClaudeSession(codex)).toEqual({ ok: false, code: "not-found" });
  }, 60_000);

  test("ends an idle session; a message sent meanwhile waits and goes to the new one", async () => {
    const t = await idleTask("restart");
    const pid = await hostPidOf(t.hostId);
    const folder = (await tasks.get(t.id))!.workdir;
    const restarted = orchestrator.restartClaudeSession(t.id);
    // Looked at on every turn of the event loop: ending the session can take less than one poll of `until`.
    for (const end = Date.now() + 5_000; !orchestrator.liveRunTaskIds().includes(t.id) && Date.now() < end;) await new Promise((go) => setImmediate(go));
    expect(orchestrator.liveRunTaskIds()).toContain(t.id);
    const sent = orchestrator.sendInput(t.runId, "sent during the restart");
    expect(await orchestrator.startTask(t.id)).toHaveProperty("error");
    expect(await restarted).toEqual({ ok: true });
    expect(pidAlive(pid)).toBe(false);
    expect(await sent).not.toHaveProperty("reason");
    await until(async () => (await runsOf(t.id)).length === 2, 20_000, "the run of the message");
    await waitColumn(t.id, "review");
    const next = (await tasks.get(t.id))!.runId!;
    expect(await hostIdOf(next)).not.toBe(t.hostId);
    expect(launchesIn(folder)).toMatchObject([{ resume: false }, { resume: true }]);
    expect(stubIn(readStubLog(STUB_LOG)).filter((m) => m.type === "user" && JSON.stringify(m).includes("sent during the restart"))).toHaveLength(1);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  /** Its host can be neither asked nor checked: it hears nothing, and its state file cannot be read. It goes on as it is. */
  async function outOfReach(t: { id: string; hostId: string }): Promise<() => void> {
    const file = hostPaths(DATA, t.hostId).state;
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, "not json", { mode: 0o600 });
    const client = driver.__sdkSessionForTest(t.id)!.client as unknown as { send: (cmd: unknown) => Promise<void> };
    const real = client.send;
    client.send = () => new Promise<void>(() => {});
    return () => {
      writeFileSync(file, saved, { mode: 0o600 });
      client.send = real;
    };
  }
  const BUSY = { ok: false, code: "ext-busy" } as const;
  const UNCONFIRMED = { ok: false, code: "ext-not-confirmed" } as const;

  test("R4-S23: a restart that could not be confirmed can be tried again, and a message waits for the one that is", async () => {
    const t = await idleTask("restart-again");
    const pid = await hostPidOf(t.hostId);
    const folder = (await tasks.get(t.id))!.workdir;
    const reachable = await outOfReach(t);
    try {
      expect(await orchestrator.restartClaudeSession(t.id)).toEqual(UNCONFIRMED);
      expect(await orchestrator.sendInput(t.runId, "after the first try")).not.toHaveProperty("reason");
      // Nobody works here: it is asked again, and the answer is again that it could not be checked.
      expect(await orchestrator.restartClaudeSession(t.id)).toEqual(UNCONFIRMED);
      expect([pidAlive(pid), (await runsOf(t.id)).length]).toEqual([true, 1]);
    } finally {
      reachable();
    }
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ok: true });
    expect(pidAlive(pid)).toBe(false);
    await until(async () => (await runsOf(t.id)).length === 2, 20_000, "the run of the message");
    await waitColumn(t.id, "review");
    expect(launchesIn(folder)).toMatchObject([{ resume: false }, { resume: true }]);
    expect(stubIn(readStubLog(STUB_LOG)).filter((m) => m.type === "user" && JSON.stringify(m).includes("after the first try"))).toHaveLength(1);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("R4-S23: two restarts at once are one: both get its answer", async () => {
    const t = await idleTask("restart-twice");
    const stop = spyOn(driver.__sdkSessionForTest(t.id)!, "stopAndConfirm");
    expect(await Promise.all([orchestrator.restartClaudeSession(t.id), orchestrator.restartClaudeSession(t.id)])).toEqual([{ ok: true }, { ok: true }]);
    expect(stop).toHaveBeenCalledTimes(1);
    const late = orchestrator.restartClaudeSession(t.id);
    expect(await late).toEqual({ ok: true }); // nothing is left to end
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("R4-S23: a restart is refused as not ready, and not as Claude working, while the session is stopping with its run open, out of reach, starting, or the task is going", async () => {
    const id = await newTask("busy-why", "hang __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const pid = await hostPidOf(await hostIdOf(runId));
    expect(await orchestrator.restartClaudeSession(id)).toEqual(BUSY); // a turn is open: Claude is working
    const reachable = await outOfReach({ id, hostId: await hostIdOf(runId) });
    const ending = driver.__sdkSessionForTest(id)!.stopAndConfirm(50); // as a Stop of the user's that the host does not hear
    await until(async () => driver.sdkSendGate(id) === "stopping", 5_000, "the stop");
    expect(await orchestrator.restartClaudeSession(id)).toEqual({ ...BUSY, notReady: true });
    expect(await ending).toBe(false);
    expect(await orchestrator.restartClaudeSession(id)).toEqual({ ...BUSY, notReady: true }); // its run is still open: never ended from here
    expect([pidAlive(pid), (await runs.get(runId))?.status]).toEqual([true, "running"]);
    reachable();
    await orchestrator.cancelRun(runId);
    await until(async () => (await runs.get(runId))?.status === "cancelled", 30_000, "the stop to reach the host");

    const t = await idleTask("busy-reach");
    const client = driver.__sdkSessionForTest(t.id)!.client;
    Object.defineProperty(client, "connected", { configurable: true, get: () => false });
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ...BUSY, notReady: true });
    delete (client as { connected?: boolean }).connected;
    expect(client.connected).toBe(true);

    let go!: () => void;
    const held = orchestrator.__enqueueTeardownForTest(t.id, "restart-test", () => new Promise<void>((resolve) => (go = resolve)));
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ...BUSY, notReady: true });
    go();
    await held;
    expect(pidAlive(await hostPidOf(t.hostId))).toBe(true);
    for (const task of [id, t.id]) await orchestrator.deleteTask(task);

    const fresh = await taskIn(askingFolder("busy-trust", false), "never read"); // the question about the folder is open
    const starting = orchestrator.startTask(fresh).catch(() => null); // the delete below takes its task away
    await until(async () => orchestrator.liveRunTaskIds().includes(fresh), 10_000, "the start");
    expect(await orchestrator.restartClaudeSession(fresh)).toEqual({ ...BUSY, notReady: true });
    await orchestrator.deleteTask(fresh);
    await starting;
  }, 120_000);

  test("R4-S23: a restart is refused as not ready while a server's form waits on a card its run left behind", async () => {
    const file = path.join(ROOT, "restart-form.json");
    process.env.CLAUDE_STUB_EXT_ELICIT_FILE = file;
    const t = await idleTask("busy-card").finally(() => delete process.env.CLAUDE_STUB_EXT_ELICIT_FILE);
    const pid = await hostPidOf(t.hostId);
    writeFileSync(`${file}.tmp`, JSON.stringify({ mcp_server_name: "api", message: "Which project?", mode: "form", requested_schema: { type: "object", properties: { project: { type: "string" } } } }));
    renameSync(`${file}.tmp`, file);
    await until(async () => driver.parkedAsksOf(t.id).length === 1, 20_000, "the form, with no run to own a card");
    const [form] = driver.parkedAsksOf(t.id);
    // The next message's run gets the card, and its turn ends with the form still open: from here only the card says so.
    await orchestrator.sendInput(t.runId, "say hello again");
    await until(async () => (await runsOf(t.id)).filter((r) => r.status === "succeeded").length === 2, 20_000, "the second turn");
    await until(async () => !orchestrator.liveRunTaskIds().includes(t.id), 10_000, "the second run to be over");
    expect(driver.sdkSendGate(t.id)).toBe("card");
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ...BUSY, notReady: true });
    expect(pidAlive(pid)).toBe(true);
    await driver.answerParkedAsk(t.id, form!.id, { action: "decline" });
    await until(async () => driver.sdkSendGate(t.id) === "ok", 10_000, "the card to go");
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ok: true });
    expect(pidAlive(pid)).toBe(false);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("R4-S23: a host that died by itself is no reason to refuse", async () => {
    const t = await idleTask("restart-dead");
    process.kill(await hostPidOf(t.hostId), "SIGKILL");
    await until(async () => driver.__sdkSessionForTest(t.id)?.ended !== false, 20_000, "the end of the host");
    expect(await orchestrator.restartClaudeSession(t.id)).toEqual({ ok: true });
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});
