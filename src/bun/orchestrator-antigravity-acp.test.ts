import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/*
 * Assembled flow for Antigravity over ACP (docs/plans/antigravity-acp-compliance.md
 * C1, C2, C9): the production entry points (`startTask`, `sendInput`,
 * `reconcileOrphans`, `cancelRun`) drive the REAL `antigravity-acp` driver
 * against the stub `agy acp` child process. No fake driver.
 */

const DATA_DIR = mkdtempSync("/tmp/agt-agy-orch-");
process.env.AGETOR_DATA_DIR = DATA_DIR;
const WORK = mkdtempSync("/tmp/agt-agy-orch-work-");

const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const WRAPPER = path.join(WORK, "agy");
writeFileSync(WRAPPER, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
chmodSync(WRAPPER, 0o755);
const TMUX_LOG = path.join(WORK, "tmux.log");
const TMUX_STUB = path.join(WORK, "tmux");
writeFileSync(TMUX_STUB, `#!/bin/sh\necho "$@" >> "${TMUX_LOG}"\nexit 0\n`);
chmodSync(TMUX_STUB, 0o755);

const ENV: Record<string, string | undefined> = {
  AGETOR_ANTIGRAVITY_BIN: WRAPPER,
  AGETOR_ANTIGRAVITY_DRIVER: undefined,
  AGETOR_TMUX_BIN: TMUX_STUB,
};
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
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

afterAll(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

const created: string[] = [];
afterEach(async () => {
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

async function settled(taskId: string, runId: string, status = "succeeded") {
  const { runs } = await import("./db.ts");
  return await waitFor(() => {
    const r = runs.get(runId);
    return r && r.status === status ? r : undefined;
  });
}

describe("start → follow-up → queue (C1)", () => {
  test("a Google-account task runs a real ACP turn, persists its events, stamps the session id and lands in review; a follow-up resumes it", async () => {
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
    // The turn ran as Accept edits on the class default model.
    const calls = log.calls();
    expect(calls.find((c) => c.method === "session/set_mode")!.params.modeId).toBe("accept-edits");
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

  test("a line sent while a turn is in flight is queued and runs after it", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { runs } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    expect(card).toMatchObject({ harness: "antigravity", mode: "askAll" });
    const queued = await sendInput(started.runId, "after this");
    expect(queued.delivered).toBe(true);
    expect(answerFxPermission(card.id, { optionId: "allow_once" })).toBe(true);
    await settled(taskId, started.runId);
    // The queued line becomes its own run once the first settles.
    await waitFor(() => runs.listForTask(taskId).length >= 2);
    const second = runs.listForTask(taskId).find((r) => r.id !== started.runId)!;
    await settled(taskId, second.id);
    const prompts = log.calls().filter((c) => c.method === "session/prompt").map((c) => c.params.prompt[0].text);
    expect(prompts).toEqual(["__stub_permission__", "after this"]);
  });

  test("Stop with a permission card open cancels the card and tells agy (C3)", async () => {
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

describe("the compliance gate at the spawn points (C2, C5)", () => {
  test("a pipeline-step task on a Google account is refused with antigravity-person-only and mints no run; the same task on an API-key harness runs", async () => {
    stubLog();
    const { startTask } = await import("./orchestrator.ts");
    const { db, harnesses, runs } = await import("./db.ts");
    const parent = await newTask({ prompt: "parent" });
    const step = await newTask({ prompt: "a step" });
    db.run(`UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?`, [parent, step]);
    const refused = await startTask(step);
    expect(refused).toMatchObject({ code: "antigravity-person-only" });
    expect(runs.listForTask(step)).toHaveLength(0);

    // A handoff reminder to such a step (an idle-only send) is refused the same way, and queues nothing.
    const priorRun = randomUUID();
    runs.insert({
      id: priorRun, taskId: step, agent: "antigravity", status: "succeeded", startedAt: Date.now() - 2000, endedAt: Date.now() - 1000,
      exitCode: 0, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null,
      fxSessionId: null, antigravitySessionId: "stub-old",
    });
    const { sendInput } = await import("./orchestrator.ts");
    expect(await sendInput(priorRun, "please emit the handoff", { onlyIfIdle: true })).toMatchObject({
      delivered: false,
      code: "antigravity-person-only",
    });
    expect(runs.listForTask(step)).toHaveLength(1);

    harnesses.insert({
      id: "agy-key",
      kind: "antigravity",
      label: "Antigravity key",
      home: path.join(WORK, "key-home"),
      env: { GEMINI_API_KEY: "k-test" },
    });
    harnesses.setEnabled("agy-key", true);
    mkdirSync(path.join(WORK, "key-home"), { recursive: true });
    const keyStep = await newTask({ agent: "agy-key", prompt: "a step" });
    db.run(`UPDATE tasks SET pipeline_parent_id = ? WHERE id = ?`, [parent, keyStep]);
    const ok = await startTask(keyStep);
    if ("error" in ok) throw new Error(ok.error);
    await settled(keyStep, ok.runId);
  });

  test("a task drifted onto `auto` or a non-Gemini model on a Google account is refused at start and at send", async () => {
    stubLog();
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { db, runs } = await import("./db.ts");
    const taskId = await newTask();
    const first = await startTask(taskId);
    if ("error" in first) throw new Error(first.error);
    await settled(taskId, first.runId);

    db.run(`UPDATE tasks SET mode = 'auto' WHERE id = ?`, [taskId]);
    const sent = await sendInput(first.runId, "go");
    expect(sent).toMatchObject({ delivered: false, code: "antigravity-no-auto" });
    expect(runs.listForTask(taskId)).toHaveLength(1);
    const started = await startTask(taskId);
    expect(started).toMatchObject({ code: "antigravity-no-auto" });

    db.run(`UPDATE tasks SET mode = NULL, model = 'claude-opus-5-5' WHERE id = ?`, [taskId]);
    expect(await sendInput(first.runId, "go")).toMatchObject({ delivered: false, code: "antigravity-gemini-only" });
  });

  test("a line queued mid-turn is dropped with a status line, not run, when the task can no longer run by the time it drains", async () => {
    const log = stubLog();
    const taskId = await newTask({ prompt: "__stub_permission__", mode: "askAll" });
    const { startTask, sendInput } = await import("./orchestrator.ts");
    const { listPendingForTask, answerFxPermission } = await import("./interactions.ts");
    const { db, runs } = await import("./db.ts");
    const started = await startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    const card = await waitFor(() => listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
    // Accepted while the turn runs: queued, its bubble recorded on the live run.
    expect(await sendInput(started.runId, "after this")).toMatchObject({ delivered: true, runId: started.runId });
    // The task drifts onto a mode a Google account can't run before the turn ends.
    db.run(`UPDATE tasks SET mode = 'auto' WHERE id = ?`, [taskId]);
    expect(answerFxPermission(card.id, { optionId: "allow_once" })).toBe(true);
    await settled(taskId, started.runId);
    const dropped = await waitFor(() =>
      runs.events(started.runId).find((e) => e.stream === "status" && e.data.startsWith("queued message not sent:")),
    );
    expect(dropped.data).toContain("Auto");
    // Nothing was spawned for it: one run, one prompt.
    expect(runs.listForTask(taskId)).toHaveLength(1);
    expect(log.calls().filter((c) => c.method === "session/prompt")).toHaveLength(1);
  });

  test("createTask refuses a blocked mode or model on a Google account with the gate's code", async () => {
    const { createTask } = await import("./orchestrator.ts");
    const base = { title: "x", prompt: "p", agent: "antigravity", workdir: WORK, isolation: "none" as const, taskType: "task" as const };
    expect(await createTask({ ...base, mode: "yolo" })).toMatchObject({ code: "antigravity-no-auto" });
    expect(await createTask({ ...base, mode: "auto" })).toMatchObject({ code: "antigravity-no-auto" });
    expect(await createTask({ ...base, model: "claude-opus-5-5" })).toMatchObject({ code: "antigravity-gemini-only" });
  });
});

describe("reconcile and the boot sweep (C9)", () => {
  test("a leftover `agy -p` tmux session is killed by task id and its run orphaned; the logs directory is swept", async () => {
    const taskId = await newTask();
    const { db, tasks, runs } = await import("./db.ts");
    const { reconcileOrphans } = await import("./orchestrator.ts");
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
    writeFileSync(TMUX_LOG, "");

    await reconcileOrphans();

    expect(runs.get(runId)!.status).toBe("orphaned");
    expect(tasks.get(taskId)!.column).toBe("ready");
    const tmuxCalls = readFileSync(TMUX_LOG, "utf8");
    expect(tmuxCalls).toContain("kill-session");
    expect(tmuxCalls).toContain(`=agetor-${taskId.slice(0, 12)}`);
    // Never enumerate-and-kill.
    expect(tmuxCalls).not.toContain("list-sessions");
    await waitFor(() => !existsSync(logsDir));
    void db;
  });
});

// A task that last ran on the retired `agy -p` driver may still have a tmux
// session named after it. Every teardown that leaves Antigravity (delete,
// archive, a switch to another harness) kills it by the task's own name, on
// this instance's socket, and never by enumeration.
describe("teardown kills the leftover session by task id (C9)", () => {
  const killedFor = (taskId: string): boolean =>
    readFileSync(TMUX_LOG, "utf8").split("\n").some((l) => l.includes("kill-session") && l.includes(`=agetor-${taskId.slice(0, 12)}`));

  test("deleteTask", async () => {
    const taskId = await newTask();
    writeFileSync(TMUX_LOG, "");
    const { deleteTask } = await import("./orchestrator.ts");
    await deleteTask(taskId);
    expect(killedFor(taskId)).toBe(true);
    expect(readFileSync(TMUX_LOG, "utf8")).not.toContain("list-sessions");
  });

  test("archiveTask", async () => {
    const taskId = await newTask();
    const { tasks } = await import("./db.ts");
    tasks.update(taskId, { column: "done" });
    writeFileSync(TMUX_LOG, "");
    const { archiveTask } = await import("./orchestrator.ts");
    const archived = await archiveTask(taskId, { awaitTeardown: true });
    expect("error" in archived).toBe(false);
    await waitFor(() => killedFor(taskId));
    expect(readFileSync(TMUX_LOG, "utf8")).not.toContain("list-sessions");
  });

  test("a switch from Antigravity to another harness (reconcileTaskSession)", async () => {
    const taskId = await newTask();
    const { tasks } = await import("./db.ts");
    const { reconcileTaskSession } = await import("./orchestrator.ts");
    const before = tasks.get(taskId)!;
    tasks.update(taskId, { agent: "codex" });
    const after = tasks.get(taskId)!;
    writeFileSync(TMUX_LOG, "");
    await reconcileTaskSession(taskId, before, after);
    expect(killedFor(taskId)).toBe(true);
    expect(readFileSync(TMUX_LOG, "utf8")).not.toContain("list-sessions");
  });
});
