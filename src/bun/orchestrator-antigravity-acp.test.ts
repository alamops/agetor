// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { snapshotTestEnv } from "./test-data-dir.ts";

/*
 * Assembled flow for Antigravity over ACP (docs/architecture/harness-antigravity.md):
 * the production entry points (`startTask`, `sendInput`, `reconcileOrphans`,
 * `reconcileTaskSession`, `cancelRun`) drive the REAL `antigravity-acp` driver
 * against the stub `agy acp` child process. No fake driver.
 */

const DATA_DIR = mkdtempSync("/tmp/agt-agy-orch-");
process.env.AGETOR_DATA_DIR = DATA_DIR;
// The stub agent runs on a real agent host: HOME and the other agents' folders are this file's own (S40).
const restorePins = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
if (!AGETOR_WINDOWS_SKIP) for (const [k, d] of [["HOME", "home"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"]] as const) {
  process.env[k] = path.join(DATA_DIR, "pinned-" + d);
  mkdirSync(process.env[k]!, { recursive: true });
}
const WORK = mkdtempSync(path.join(tmpdir(), "agt-agy-orch-work-")); // the `agy` stub: inside this run's temp folder (N44)

const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const WRAPPER = path.join(WORK, "agy");
writeFileSync(WRAPPER, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
chmodSync(WRAPPER, 0o755);

const ENV: Record<string, string | undefined> = {
  AGETOR_ANTIGRAVITY_BIN: WRAPPER,
  AGETOR_ANTIGRAVITY_DRIVER: undefined,
  // New enough for the end-of-turn `agy usage` read.
  AGY_STUB_VERSION: "1.5.22",
};
const saved: Record<string, string | undefined> = {};

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  saved.AGY_STUB_LOG = process.env.AGY_STUB_LOG;
  saved.AGY_STUB_SCENARIO = process.env.AGY_STUB_SCENARIO;
  const { harnesses } = await import("./db.ts");
  harnesses.setEnabled("antigravity", true);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  restorePins();
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

const created: string[] = [];
if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  const { db } = await import("./db.ts");
  const { harnesses } = await import("./db.ts");
  for (const id of created.splice(0)) db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
  db.run(`DELETE FROM harnesses WHERE id = 'agy-key'`);
  void harnesses;
  delete process.env.AGY_STUB_LOG;
  delete process.env.AGY_STUB_SCENARIO;
});

function stubLog(): { path: string; calls: () => Array<{ method: string; params: any }> } {
  const p = path.join(WORK, `log-${randomUUID()}.jsonl`);
  process.env.AGY_STUB_LOG = p;
  return {
    path: p,
    calls: () =>
      existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [],
  };
}

async function waitFor<T>(fn: () => T | Promise<T | undefined | false> | undefined | false, ms = 8000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function newTask(opts: { agent?: string; prompt?: string; mode?: string | null; model?: string | null } = {}): Promise<string> {
  const { createTask } = await import("./orchestrator.ts");
  const out = await createTask({
    title: "agy-acp",
    prompt: opts.prompt ?? "hello",
    agent: opts.agent ?? "antigravity",
    workdir: WORK,
    isolation: "none",
    taskType: "task",
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.model ? { model: opts.model } : {}),
  });
  if ("error" in out) throw new Error(out.error);
  created.push(out.task.id);
  return out.task.id;
}

/** An Antigravity account with its own key (the `api-key` sign-in class); `afterEach` removes it. */
async function addKeyHarness(): Promise<void> {
  const { harnesses } = await import("./db.ts");
  const home = path.join(WORK, "key-home");
  mkdirSync(home, { recursive: true });
  harnesses.insert({ id: "agy-key", kind: "antigravity", label: "Antigravity key", home, env: { GEMINI_API_KEY: "k-test" } });
  harnesses.setEnabled("agy-key", true);
}

const STEER_DROPPED = "Antigravity didn't take your message into the running turn — sending it as the next turn";

const promptsOf = (log: ReturnType<typeof stubLog>): string[] =>
  log.calls().filter((c) => c.method === "session/prompt").map((c) => c.params.prompt[0].text);

/** Start a task and wait until its prompt is on the wire, i.e. the turn can be steered. */
async function startInFlight(taskId: string, log: ReturnType<typeof stubLog>): Promise<string> {
  const { startTask } = await import("./orchestrator.ts");
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await waitFor(() => log.calls().some((c) => c.method === "session/prompt"));
  return started.runId;
}

/** The run after `firstRunId`, once it exists and has succeeded. */
async function nextRun(taskId: string, ...seen: string[]) {
  const { runs } = await import("./db.ts");
  const next = await waitFor(() => runs.listForTask(taskId).find((r) => !seen.includes(r.id)));
  return await settled(taskId, next.id);
}

async function userLines(runId: string): Promise<string[]> {
  const { runs } = await import("./db.ts");
  return runs.events(runId).filter((e) => e.stream === "user").map((e) => e.data);
}

/** The run that delivered the queued message `text`: the order messages were sent in. */
async function deliveringRun(taskId: string, text: string): Promise<string | null | undefined> {
  const { queuedInputs } = await import("./db.ts");
  return queuedInputs.list(taskId, { includeDelivered: true }).find((m) => m.raw === text)?.deliveredRunId;
}

async function settled(taskId: string, runId: string, status = "succeeded") {
  const { runs } = await import("./db.ts");
  return await waitFor(() => {
    const r = runs.get(runId);
    return r && r.status === status ? r : undefined;
  });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("start → follow-up → queue (C1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a Google-account task runs a real ACP turn, persists its events, stamps the session id and lands in review; a follow-up resumes it", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_tool__ __stub_plan__" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const run = await settled(taskId, started.runId);
    expect(run.exitCode).toBe(0);
    expect(run.antigravitySessionId).toMatch(/^stub-session-/);
    expect(run.tmuxSession ?? null).toBeNull();
    await waitFor(() => tasks.get(taskId)?.column === "review");

    const events = runs.events(started.runId);
    const kinds = events.map((e) => e.stream);
    expect(kinds).toContain("assistant");
    expect(kinds).toContain("thinking");
    expect(kinds.filter((k) => k === "tool_use").length).toBeGreaterThanOrEqual(2); // a tool and the TodoWrite plan
    expect(kinds).toContain("tool_result");
    const todo = events.filter((e) => e.stream === "tool_use").map((e) => JSON.parse(e.data)).find((d) => d.name === "TodoWrite");
    expect(todo.input.todos).toHaveLength(2);
    // The turn ran in the sign-in class default mode, on the default model.
    const calls = log.calls();
    expect(calls.find((c) => c.method === "session/set_mode")!.params.modeId).toBe("auto");
    expect(calls.find((c) => c.method === "session/set_model")!.params.modelId).toBe("gemini-4-neon-high");

    // A follow-up is a new run that resumes the stored session.
    const sent = await sendInput(started.runId, "and more");
    if (!sent.delivered) throw new Error(sent.reason);
    expect(sent.runId).not.toBe(started.runId);
    await settled(taskId, sent.runId);
    const resume = log.calls().filter((c) => c.method === "session/resume");
    expect(resume).toHaveLength(1);
    expect(resume[0]!.params.sessionId).toBe(run.antigravitySessionId);
    void runs;
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop with a permission card open cancels the card and tells agy (C3)", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { startTask, cancelRun } = await import("./orchestrator.ts");
    const { listPendingForTask } = await import("./interactions.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    await cancelRun(started.runId);
    expect(listPendingForTask(taskId).filter((r) => r.kind === "fx_permission")).toHaveLength(0);
    await waitFor(() => log.calls().some((c) => c.method === "session/cancel"));
  });
});

// The built-in row is a Google-account harness (no home, no key). Nothing about
// who sent a turn, its mode or its model family stops it at the spawn points.
describe.skipIf(AGETOR_WINDOWS_SKIP)("a Google-account harness runs every turn it is given", () => {
  const modesSet = (log: ReturnType<typeof stubLog>): string[] =>
    log.calls().filter((c) => c.method === "session/set_mode").map((c) => c.params.modeId);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pipeline step task starts, and a person's send and an idle-only reminder into it spawn", async () => {
    const log = stubLog();
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { db, runs } = await import("./db.ts");
    const parent = await newTask({ prompt: "parent" });
    const step = await newTask({ prompt: "a step" });
    db.run(`UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?`, [parent, step]);

    const started = await startTask(step);
    if ("error" in started) throw new Error(started.error);
    await settled(step, started.runId);

    const sent = await sendInput(started.runId, "from a person");
    if (!sent.delivered) throw new Error(sent.reason);
    await settled(step, sent.runId);

    const reminder = await sendInput(sent.runId, "please emit the handoff", { onlyIfIdle: true });
    if (!reminder.delivered) throw new Error(reminder.reason);
    await settled(step, reminder.runId);

    expect(runs.listForTask(step)).toHaveLength(3);
    expect(promptsOf(log)).toEqual(["a step", "from a person", "please emit the handoff"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task is created and run in `auto` on a non-Gemini model, and a send after it drifts onto `yolo` spawns too", async () => {
    const log = stubLog();
    // The session offers the picked model by its own id.
    process.env.AGY_STUB_SCENARIO = "base-models";
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { db, tasks } = await import("./db.ts");
    const taskId = await newTask({ mode: "auto", model: "claude-opus-5-5" });
    expect(tasks.get(taskId)).toMatchObject({ mode: "auto", model: "claude-opus-5-5" });

    const first = await startTask(taskId);
    if ("error" in first) throw new Error(first.error);
    await settled(taskId, first.runId);
    expect(modesSet(log)).toEqual(["auto"]);
    expect(log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("claude-opus-5-5");

    // Full access has no ACP mode (it is a flag on the child), so no second `set_mode`.
    db.run(`UPDATE tasks SET mode = 'yolo' WHERE id = ?`, [taskId]);
    const sent = await sendInput(first.runId, "go");
    if (!sent.delivered) throw new Error(sent.reason);
    await settled(taskId, sent.runId);
    expect(modesSet(log)).toEqual(["auto"]);
    expect(promptsOf(log)).toEqual(["hello", "go"]);

    const full = await newTask({ mode: "yolo" });
    expect(tasks.get(full)!.mode).toBe("yolo");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a line queued mid-turn runs even when the task's mode changed before it drained", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-error";
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { db, runs } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    expect(await sendInput(started.runId, "after this")).toMatchObject({ delivered: true, runId: started.runId });
    // Refused as a steer, so it waits for the next turn.
    await waitFor(() => runs.events(started.runId).some((e) => e.data === STEER_DROPPED));
    db.run(`UPDATE tasks SET mode = 'auto' WHERE id = ?`, [taskId]);
    expect(answerFxPermission(card.id, { optionId: "allow_once" })).toBe(true);
    await settled(taskId, started.runId);

    await waitFor(() => runs.listForTask(taskId).length >= 2);
    const second = runs.listForTask(taskId).find((r) => r.id !== started.runId)!;
    await settled(taskId, second.id);
    expect(promptsOf(log)).toEqual(["__stub_permission__", "after this", "after this"]);
    expect(modesSet(log)).toEqual(["default", "auto"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a task with no stored mode takes its harness's default", () => {
  /** The `started —` breadcrumb of a task's first run. */
  async function openingLine(taskId: string): Promise<string> {
    const { startTask } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, started.runId);
    const line = await waitFor(() =>
      runs.events(started.runId).find((e) => e.stream === "status" && e.data.startsWith("started — ")),
    );
    return line.data;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("the opening status line names the sign-in class default: `auto` on a Google account, `yolo` on a key account", async () => {
    stubLog();
    await addKeyHarness();
    expect(await openingLine(await newTask())).toEndWith("mode=auto");
    expect(await openingLine(await newTask({ agent: "agy-key" }))).toEndWith("mode=yolo");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("switching a task onto an Antigravity account stores that account's default", async () => {
    await addKeyHarness();
    const { createTask, reconcileTaskSession } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const switched = async (to: string): Promise<string | null> => {
      const out = await createTask({
        title: "switch", prompt: "p", agent: "claude-code", mode: "plan", workdir: WORK, isolation: "none", taskType: "task",
      });
      if ("error" in out) throw new Error(out.error);
      const id = out.task.id;
      created.push(id);
      const before = tasks.get(id)!;
      tasks.update(id, { agent: to });
      await reconcileTaskSession(id, before, tasks.get(id)!);
      return tasks.get(id)!.mode;
    };
    expect(await switched("agy-key")).toBe("yolo");
    expect(await switched("antigravity")).toBe("auto");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("reconcile and the boot sweep (C9)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a run an earlier build left in a terminal session is handed to the follower, never signalled by name, and orphaned when it cannot be followed; the logs directory is swept", async () => {
    const taskId = await newTask();
    const { tasks, runs } = await import("./db.ts");
    const { reconcileOrphans, __testing } = await import("./orchestrator.ts");
    const { dataDir } = await import("./db-path.ts");
    const runId = randomUUID();
    runs.insert({
      id: runId,
      taskId,
      agent: "antigravity",
      status: "running",
      startedAt: Date.now() - 1000,
      endedAt: null,
      exitCode: null,
      tmuxSession: `agetor-${taskId.slice(0, 12)}`,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: "conv-old",
    });
    tasks.update(taskId, { column: "running", runId });
    const logsDir = path.join(dataDir, "antigravity-logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(path.join(logsDir, `${runId}.jsonl`), "{}\n");
    const handed: string[] = [];
    const restore = __testing.setLegacyForTest({
      follow: (async (run: { kind: string; runId: string }) => {
        handed.push(`${run.kind}:${run.runId}`);
        return { kind: "orphan", reason: "retired-driver" };
      }) as never,
    });
    try {
      await reconcileOrphans();
    } finally {
      restore();
    }

    expect(handed).toEqual([`antigravity:${runId}`]);
    expect(runs.get(runId)!.status).toBe("orphaned");
    expect(tasks.get(taskId)!.column).toBe("ready");
    await waitFor(() => !existsSync(logsDir));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a running run with no host and no terminal session (a turn the core lost before it launched) is orphaned, with no second launch", async () => {
    const taskId = await newTask();
    const { tasks, runs } = await import("./db.ts");
    const { reconcileOrphans } = await import("./orchestrator.ts");
    const runId = randomUUID();
    runs.insert({
      id: runId, taskId, agent: "antigravity", status: "running", startedAt: Date.now() - 1000, endedAt: null, exitCode: null,
      tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
      antigravitySessionId: null,
    });
    tasks.update(taskId, { column: "running", runId });
    const log = stubLog();
    await reconcileOrphans();
    expect(runs.get(runId)!.status).toBe("orphaned");
    expect(tasks.get(taskId)!.column).toBe("ready");
    expect(promptsOf(log)).toEqual([]);
  });
});

// A run on an agent host is ended by every teardown that leaves Antigravity (delete, archive, a switch to another
// harness): the host is stopped and confirmed before the worktree goes, .
describe.skipIf(AGETOR_WINDOWS_SKIP)("teardown ends the agent host (C9)", () => {
  const heldTask = async (): Promise<{ taskId: string; runId: string; hostId: string }> => {
    const log = stubLog();
    const { runs } = await import("./db.ts");
    const taskId = await newTask({ prompt: "__stub_permission__ __stub_steerable__[2]", mode: "askAll" });
    const runId = await startInFlight(taskId, log);
    const hostId = await waitFor(() => (runs.get(runId) as { hostId?: string | null } | null)?.hostId ?? undefined);
    return { taskId, runId, hostId };
  };
  const hostGone = async (hostId: string): Promise<boolean> => {
    const { hostLiveness } = await import("./host/registry.ts");
    const { dataDir } = await import("./db-path.ts");
    return (await hostLiveness(dataDir, hostId)).kind === "dead";
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleteTask", async () => {
    const { taskId, hostId } = await heldTask();
    const { deleteTask } = await import("./orchestrator.ts");
    const { listHosts } = await import("./host/registry.ts");
    const { dataDir } = await import("./db-path.ts");
    await deleteTask(taskId);
    expect((await listHosts(dataDir)).map((h) => h.id)).not.toContain(hostId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("archiveTask", async () => {
    const { taskId, runId, hostId } = await heldTask();
    const { tasks, runs } = await import("./db.ts");
    const { archiveTask, cancelRun } = await import("./orchestrator.ts");
    // A task with a live run cannot be archived: Stop ends the run, and the archive's teardown ends what is left of its host.
    await cancelRun(runId);
    await waitFor(() => runs.get(runId)!.status !== "running");
    tasks.update(taskId, { column: "done" });
    const archived = await archiveTask(taskId, { awaitTeardown: true });
    expect("error" in archived).toBe(false);
    expect(await hostGone(hostId)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a switch from Antigravity to another harness (reconcileTaskSession)", async () => {
    const { taskId, runId, hostId } = await heldTask();
    const { tasks, runs } = await import("./db.ts");
    const { reconcileTaskSession } = await import("./orchestrator.ts");
    const before = tasks.get(taskId)!;
    tasks.update(taskId, { agent: "codex" });
    const after = tasks.get(taskId)!;
    await reconcileTaskSession(taskId, before, after);
    expect(await hostGone(hostId)).toBe(true);
    await waitFor(() => runs.get(runId)!.status !== "running");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a follow-up sent mid-turn", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("steers the running turn: one run, both texts on the wire", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_steerable__" });
    const { sendInput } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const runId = await startInFlight(taskId, log);
    expect(await sendInput(runId, "steer me")).toMatchObject({ delivered: true, runId });
    await settled(taskId, runId);
    await waitFor(() => tasks.get(taskId)?.column === "review");
    expect(promptsOf(log)).toEqual(["__stub_steerable__", "steer me"]);
    expect(runs.listForTask(taskId)).toHaveLength(1);
    expect(await userLines(runId)).toEqual(["__stub_steerable__", "steer me"]);
    const events = runs.events(runId);
    expect(events.some((e) => e.stream === "assistant" && e.data.includes("STEERED: steer me"))).toBe(true);
    expect(events.some((e) => e.data === STEER_DROPPED)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a refused steer is queued with a status line and sent as the next turn, with no second bubble", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-error";
    const taskId = await newTask({ prompt: "__stub_steerable__" });
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const runId = await startInFlight(taskId, log);
    expect(await sendInput(runId, "refused")).toMatchObject({ delivered: true, runId });
    await settled(taskId, runId);
    const second = await nextRun(taskId, runId);
    expect(promptsOf(log)).toEqual(["__stub_steerable__", "refused", "refused"]);
    const events = runs.events(runId);
    expect(events.filter((e) => e.data === STEER_DROPPED)).toHaveLength(1);
    // The bubble precedes the line about it.
    expect(events.findIndex((e) => e.stream === "user" && e.data === "refused"))
      .toBeLessThan(events.findIndex((e) => e.data === STEER_DROPPED));
    expect(await userLines(second.id)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a later message never steers past one already waiting; both run in send order", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { sendInput } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const runId = await startInFlight(taskId, log);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    expect(card).toMatchObject({ harness: "antigravity", mode: "askAll" });
    // Over the steering size limit, so the driver declines it.
    const big = "x".repeat(70 * 1024);
    expect(await sendInput(runId, big)).toMatchObject({ delivered: true, runId });
    expect(await sendInput(runId, "small")).toMatchObject({ delivered: true, runId });
    expect(answerFxPermission(card.id, { optionId: "allow_once" })).toBe(true);
    await settled(taskId, runId);
    const second = await nextRun(taskId, runId);
    const third = await nextRun(taskId, runId, second.id);
    expect(promptsOf(log)).toEqual(["__stub_permission__", big, "small"]);
    // "small" never was a steer: an ordinary queued line. Both bubbles are written once, on the run they were typed on; the
    // turns that send them write none, and the queue rows name the order they went in.
    expect(await userLines(runId)).toEqual(["__stub_permission__", big, "small"]);
    expect(await userLines(second.id)).toEqual([]);
    expect(await userLines(third.id)).toEqual([]);
    expect(await deliveringRun(taskId, big)).toBe(second.id);
    expect(await deliveringRun(taskId, "small")).toBe(third.id);
  });

  /** A turn that has taken "also commit and push" and not finished it: the
   *  card holds the turn while the steer goes in, and the tool result agy sends
   *  after the card proves its acknowledgement was read. */
  async function acceptedSteer(log: ReturnType<typeof stubLog>, taskId: string): Promise<string> {
    const { sendInput } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { runs } = await import("./db.ts");
    const runId = await startInFlight(taskId, log);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    expect(await sendInput(runId, TAKEN)).toMatchObject({ delivered: true, runId });
    await waitFor(() => promptsOf(log).includes(TAKEN));
    answerFxPermission(card.id, { optionId: "allow_once" });
    await waitFor(() => runs.events(runId).some((e) => e.stream === "tool_result"));
    return runId;
  }
  const TAKEN = "also commit and push";
  // Two prompts are awaited, so the one steer leaves the turn open.
  const heldTurn = { prompt: "__stub_permission__ __stub_steerable__[2]", mode: "askAll" };
  const savedLines = async (runId: string): Promise<string[]> => {
    const { runs } = await import("./db.ts");
    return runs.events(runId).filter((e) => e.stream === "status" && e.data.startsWith("Antigravity took your message"))
      .map((e) => e.data);
  };
  async function expectSavedNotResent(log: ReturnType<typeof stubLog>, taskId: string, runId: string): Promise<void> {
    const { runs, tasks } = await import("./db.ts");
    await waitFor(() => runs.events(runId).some((e) => /^(cancelled \()?exit:/.test(e.data)));
    await waitFor(() => tasks.get(taskId)!.column !== "running");
    expect(tasks.get(taskId)!.backlog.map((b) => b.text)).toEqual([TAKEN]);
    expect(await savedLines(runId)).toEqual([
      "Antigravity took your message into a turn that ended before finishing — not sent again, "
        + "because part of it may already have run; saved to your backlog, resend from the tray",
    ]);
    expect(runs.listForTask(taskId)).toHaveLength(1);
    expect(promptsOf(log).filter((p) => p === TAKEN)).toHaveLength(1);
    expect(runs.events(runId).some((e) => e.data === STEER_DROPPED)).toBe(false);
  }

  for (const [name, scenario] of [["the child exits", "steer-exit"], ["agy fails the turn", "steer-late-error"]] as const) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`a taken steer is saved to the backlog, not sent again, when ${name}`, async () => {
      const log = stubLog();
      process.env.AGY_STUB_SCENARIO = scenario;
      const taskId = await newTask({ prompt: "__stub_steerable__" });
      const { sendInput } = await import("./orchestrator.ts");
      const runId = await startInFlight(taskId, log);
      expect(await sendInput(runId, TAKEN)).toMatchObject({ delivered: true, runId });
      await settled(taskId, runId, "failed");
      await expectSavedNotResent(log, taskId, runId);
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop saves a taken steer to the backlog, on an ordinary task and on a pipeline step", async () => {
    const log = stubLog();
    const { cancelRun } = await import("./orchestrator.ts");
    const { db } = await import("./db.ts");
    const taskId = await newTask(heldTurn);
    const runId = await acceptedSteer(log, taskId);
    await cancelRun(runId);
    await expectSavedNotResent(log, taskId, runId);

    const stepLog = stubLog();
    const parent = await newTask({ prompt: "parent" });
    const step = await newTask(heldTurn);
    db.run(`UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?`, [parent, step]);
    const stepRun = await acceptedSteer(stepLog, step);
    await cancelRun(stepRun);
    await expectSavedNotResent(stepLog, step, stepRun);
  });

  // agy acknowledges the steer only as the Stop's `session/cancel` arrives: it
  // took the text, so part of it may have run. It is never sent again.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a Stop that crosses agy's acknowledgement of a steer saves it to the backlog on an ordinary task", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-ack-at-cancel";
    const { sendInput, cancelRun } = await import("./orchestrator.ts");
    const taskId = await newTask({ prompt: "__stub_hang__" });
    const runId = await startInFlight(taskId, log);
    expect(await sendInput(runId, TAKEN)).toMatchObject({ delivered: true, runId });
    await waitFor(() => promptsOf(log).includes(TAKEN));
    await cancelRun(runId);
    await expectSavedNotResent(log, taskId, runId);
  });

  // The turn ends on its own with the steer unanswered: agy is told to drop it,
  // so it can't run as a turn of its own while agetor sends it as the next one.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a steer agy never answered is cancelled when the turn ends, then runs once as the next turn", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-ignore";
    const { sendInput } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const taskId = await newTask({ prompt: "__stub_steerable__" });
    const runId = await startInFlight(taskId, log);
    expect(await sendInput(runId, "unread")).toMatchObject({ delivered: true, runId });
    const first = await settled(taskId, runId);
    const second = await nextRun(taskId, runId);
    const cancel = await waitFor(() => log.calls().find((c) => c.method === "session/cancel"), 3000);
    expect(cancel.params.sessionId).toBe(first.antigravitySessionId);
    const methods = log.calls().map((c) => (c.method === "session/prompt" ? `prompt:${c.params.prompt[0].text}` : c.method));
    expect(methods.indexOf("session/cancel")).toBeGreaterThan(methods.indexOf("prompt:unread"));
    expect(log.calls().filter((c) => c.method === "session/cancel")).toHaveLength(1);
    expect(promptsOf(log)).toEqual(["__stub_steerable__", "unread", "unread"]);
    expect(runs.events(runId).filter((e) => e.data === STEER_DROPPED)).toHaveLength(1);
    expect(await userLines(second.id)).toEqual([]);
    expect(tasks.get(taskId)!.backlog).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an archived task keeps nothing of a taken steer, and nothing brings it back", async () => {
    const log = stubLog();
    const { cancelRun } = await import("./orchestrator.ts");
    const { db, runs, tasks } = await import("./db.ts");
    const taskId = await newTask(heldTurn);
    const runId = await acceptedSteer(log, taskId);
    const archivedAt = Date.now();
    db.run(`UPDATE tasks SET archived_at = ? WHERE id = ?`, [archivedAt, taskId]);
    await cancelRun(runId);
    await waitFor(() => runs.events(runId).some((e) => /exit:/.test(e.data)));
    expect(tasks.get(taskId)).toMatchObject({ archivedAt, backlog: [] });
    expect(await savedLines(runId)).toEqual([]);
    expect(runs.listForTask(taskId)).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task being torn down keeps nothing of a taken steer", async () => {
    const log = stubLog();
    const { cancelRun, __enqueueTeardownForTest } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const taskId = await newTask(heldTurn);
    const runId = await acceptedSteer(log, taskId);
    // A delete or archive that has started, with the row still there.
    const held = Promise.withResolvers<void>();
    const teardown = __enqueueTeardownForTest(taskId, taskId, () => held.promise);
    try {
      await cancelRun(runId);
      await waitFor(() => runs.events(runId).some((e) => /exit:/.test(e.data)));
      expect(tasks.get(taskId)!.backlog).toEqual([]);
      expect(await savedLines(runId)).toEqual([]);
    } finally {
      held.resolve();
      await teardown;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleting a task with a taken steer in flight drops it without error", async () => {
    const log = stubLog();
    const { deleteTask } = await import("./orchestrator.ts");
    const { runs, tasks } = await import("./db.ts");
    const taskId = await newTask(heldTurn);
    await acceptedSteer(log, taskId);
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
    try {
      await deleteTask(taskId);
    } finally {
      console.warn = warn;
    }
    expect(tasks.get(taskId)).toBeNull();
    expect(runs.listForTask(taskId)).toHaveLength(0);
    expect(warnings.filter((w) => w.includes("unfinished antigravity steers"))).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a queued line survives a drain that finds the start already claimed", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-error";
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { sendInput, __setScheduledSwitchHooksForTest, __testing } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { runs, tasks } = await import("./db.ts");
    const runId = await startInFlight(taskId, log);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    await sendInput(runId, "waiting");
    await waitFor(() => runs.events(runId).some((e) => e.data === STEER_DROPPED));
    let drained = false;
    // Stands in for a send that claimed the start as this turn was settling.
    const previous = __setScheduledSwitchHooksForTest({
      turnDrain: (id) => {
        if (id === taskId) drained = __testing.holdSwitchClaimForTest(id);
      },
    });
    try {
      answerFxPermission(card.id, { optionId: "allow_once" });
      await settled(taskId, runId);
      await waitFor(() => drained && tasks.get(taskId)!.column === "review");
      // The drain runs on microtasks after the hook; let them all finish.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      __setScheduledSwitchHooksForTest(previous);
      __testing.releaseSwitchClaimForTest(taskId);
    }
    expect(runs.listForTask(taskId)).toHaveLength(1);
    // The claimer's turn: the held line follows it.
    delete process.env.AGY_STUB_SCENARIO;
    const sent = await sendInput(runId, "the claimer");
    if (!sent.delivered) throw new Error(sent.reason);
    await settled(taskId, sent.runId);
    await nextRun(taskId, runId, sent.runId);
    expect(promptsOf(log)).toEqual(["__stub_permission__", "waiting", "the claimer", "waiting"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop on a pipeline step keeps a pending steer in the backlog instead of sending it", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "steer-ignore";
    const parent = await newTask({ prompt: "parent" });
    const step = await newTask({ prompt: "__stub_steerable__" });
    const { sendInput, cancelRun } = await import("./orchestrator.ts");
    const { db, runs, tasks } = await import("./db.ts");
    db.run(`UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?`, [parent, step]);
    const runId = await startInFlight(step, log);
    expect(await sendInput(runId, "held")).toMatchObject({ delivered: true, runId });
    await waitFor(() => promptsOf(log).includes("held"));
    await cancelRun(runId);
    await waitFor(() => tasks.get(step)!.backlog.some((b) => b.text === "held"));
    await waitFor(() => runs.events(runId).some((e) => e.data.startsWith("queued message not sent")));
    expect(runs.listForTask(step)).toHaveLength(1);
    expect(runs.events(runId).some((e) => e.data === STEER_DROPPED)).toBe(false);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("an agy question form", () => {
  const replies = (log: ReturnType<typeof stubLog>): any[] =>
    log.calls().filter((c) => c.method === "client-reply:elicitation/create").map((c) => (c.params as any).result);
  const askCard = async (taskId: string) => {
    const { listPendingForTask } = await import("./interactions.ts");
    return await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "ask_questions"));
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("becomes a card whose answer reaches agy, on the first turn and on a follow-up", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_elicit__" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { answerAntigravityAsk, listPendingForTask } = await import("./interactions.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const card = await askCard(taskId);
    expect(card).toMatchObject({ source: "antigravity", runId: started.runId });
    expect(answerAntigravityAsk(card.id, { answers: [{ selected: ["Blue"] }] })).toEqual({ ok: true });
    await settled(taskId, started.runId);
    expect(replies(log)).toEqual([{ action: "accept", content: { q1: "2" } }]);

    const sent = await sendInput(started.runId, "again __stub_elicit__");
    if (!sent.delivered) throw new Error(sent.reason);
    const second = await askCard(taskId);
    expect(second.runId).toBe(sent.runId);
    expect(answerAntigravityAsk(second.id, { skip: true })).toEqual({ ok: true });
    await settled(taskId, sent.runId);
    expect(replies(log)[1]).toEqual({ action: "cancel" });
    expect(listPendingForTask(taskId)).toHaveLength(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop clears the card and tells agy it was cancelled", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_elicit__" });
    const { startTask, cancelRun } = await import("./orchestrator.ts");
    const { listPendingForTask } = await import("./interactions.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await askCard(taskId);
    await cancelRun(started.runId);
    expect(listPendingForTask(taskId)).toHaveLength(0);
    await waitFor(() => replies(log).length === 1);
    expect(replies(log)).toEqual([{ action: "cancel" }]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("agy's own subagents", () => {
  async function insertRunningRow(id: string, taskId: string, runId: string): Promise<void> {
    const { subagents } = await import("./db.ts");
    subagents.insertIfAbsent({
      id, taskId, runId, parentKind: "antigravity_subagent", agentType: "File Reader", description: "File Reader",
      spawnDepth: 1, sourcePath: "", toolUseId: id, status: "running", startedAt: Date.now(), endedAt: null,
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("each launch is a subagent tab holding its prompt, settled with the turn, on every turn", async () => {
    stubLog();
    const taskId = await newTask({ prompt: "__stub_subagent__" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { subagents, runs, tasks } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, started.runId);
    const id = `ag-${started.runId}-tc-sub`;
    await waitFor(() => subagents.get(id)?.status === "completed");
    expect(subagents.get(id)).toMatchObject({
      taskId, runId: started.runId, parentKind: "antigravity_subagent", description: "File Reader", toolUseId: "tc-sub",
    });
    const own = runs.events(started.runId).filter((e) => e.stream === "user" && e.data.startsWith("Read note.txt"));
    expect(own).toHaveLength(1);
    await waitFor(() => tasks.get(taskId)?.column === "review");

    const sent = await sendInput(started.runId, "again __stub_subagent_fail__");
    if (!sent.delivered) throw new Error(sent.reason);
    await settled(taskId, sent.runId);
    await waitFor(() => subagents.get(`ag-${sent.runId}-tc-sub`)?.status === "failed");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a row the turn left open is orphaned at its end, so the card is not held", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { subagents, tasks } = await import("./db.ts");
    const runId = await startInFlight(taskId, log);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    await insertRunningRow(`ag-${runId}-stray`, taskId, runId);
    answerFxPermission(card.id, { optionId: "allow_once" });
    await settled(taskId, runId);
    await waitFor(() => subagents.get(`ag-${runId}-stray`)?.status === "orphaned");
    await waitFor(() => tasks.get(taskId)?.column === "review");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot orphans a row left running and releases the held card; a switch away does too", async () => {
    const { reconcileOrphans, reconcileTaskSession } = await import("./orchestrator.ts");
    const { subagents, tasks, runs } = await import("./db.ts");
    const held = await newTask();
    const runId = randomUUID();
    runs.insert({
      id: runId, taskId: held, agent: "antigravity", status: "succeeded", startedAt: Date.now() - 1000, endedAt: Date.now(),
      exitCode: 0, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null,
      geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
    });
    tasks.update(held, { column: "running", runId });
    await insertRunningRow(`ag-${runId}-boot`, held, runId);
    await reconcileOrphans();
    expect(subagents.get(`ag-${runId}-boot`)!.status).toBe("orphaned");
    await waitFor(() => tasks.get(held)?.column === "review");

    const switching = await newTask();
    await insertRunningRow("ag-none-switch", switching, runId);
    const before = tasks.get(switching)!;
    const after = tasks.update(switching, { agent: "codex" })!;
    await reconcileTaskSession(switching, before, after);
    expect(subagents.get("ag-none-switch")!.status).toBe("orphaned");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the default model, the tier and the usage read", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("only a model the task did not store falls back to the session's own, on both spawn paths", async () => {
    const log = stubLog();
    process.env.AGY_STUB_SCENARIO = "models=claude-opus-5-5";
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { db, runs } = await import("./db.ts");
    const taskId = await newTask();
    // A row with no model of its own (an agent profile that names none).
    db.run(`UPDATE tasks SET model = NULL WHERE id = ?`, [taskId]);
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, started.runId);
    const fellBack = (runId: string) =>
      runs.events(runId).some((e) => e.stream === "status" && e.data.includes("running the session's current model"));
    expect(fellBack(started.runId)).toBe(true);
    const sent = await sendInput(started.runId, "more");
    if (!sent.delivered) throw new Error(sent.reason);
    await settled(taskId, sent.runId);
    expect(fellBack(sent.runId)).toBe(true);

    const before = promptsOf(log).length;
    const picked = await newTask({ model: "gemini-4-neon" });
    const refused = await startTask(picked);
    if ("error" in refused) throw new Error(refused.error);
    await settled(picked, refused.runId, "failed");
    expect(promptsOf(log)).toHaveLength(before);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the session's tier name becomes the plan on the usage read after the turn", async () => {
    stubLog();
    process.env.AGY_STUB_SCENARIO = "tier=Google AI Pro";
    const { startTask } = await import("./orchestrator.ts");
    const { db, harnessUsage } = await import("./db.ts");
    db.run(`DELETE FROM harness_usage`);
    const taskId = await newTask();
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, started.runId);
    const quota = await waitFor(() => {
      const q = harnessUsage.get("antigravity");
      return q?.status === "ok" ? q : undefined;
    });
    expect(quota.planType).toBe("Google AI Pro");
    expect(quota.meters.length).toBeGreaterThan(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("each settled turn asks for usage once, within the freshness floor", async () => {
    stubLog();
    const { __setUsageProviderForTest, refreshOne } = await import("./usage/poller.ts");
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { db, tasks } = await import("./db.ts");
    db.run(`DELETE FROM harness_usage`);
    let reads = 0;
    let fetchedAtMs = 0; // stale: the next ask reads again
    __setUsageProviderForTest("antigravity", async (h) => {
      reads++;
      return { harnessId: h.id, kind: h.kind, planType: null, status: "ok", source: "api", fetchedAtMs, meters: [], reason: null };
    });
    try {
      const taskId = await newTask();
      const started = await startTask(taskId);
      if ("error" in started) throw new Error(started.error);
      let runId = started.runId;
      const turn = async () => {
        const sent = await sendInput(runId, "more");
        if (!sent.delivered) throw new Error(sent.reason);
        runId = sent.runId;
        await settled(taskId, runId);
      };
      await settled(taskId, runId);
      await waitFor(() => reads === 1);
      fetchedAtMs = Date.now();
      await turn();
      await waitFor(() => reads === 2);
      // The snapshot is fresh now, so an unforced ask is answered from it.
      await turn();
      // The turn's own ask precedes the card's move; ours queues behind it.
      await waitFor(() => tasks.get(taskId)?.column === "review");
      await refreshOne("antigravity", { force: false });
      expect(reads).toBe(2);
    } finally {
      __setUsageProviderForTest("antigravity", null);
      db.run(`DELETE FROM harness_usage`);
    }
  });
});
