// T62: `POST /tasks/:id/subagents/:subId/stop` against a real agent host (the T24 `claude` stub).
// The subagent stop is the same mechanism as `POST /tasks/:id/background-tasks/:bgId/stop` (T42): the host's `stop-task`, the
// answer after the host confirmed. The stub runs one background command; a subagent row names it (by id, or by description
// and type) the way the transcript reader would record a subagent the host lists.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "sas-")));
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_API_PORT", "AGETOR_CLAUDE_BIN", "CODEX_HOME"];
const SAVED_ENV = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const CONFIG = path.join(ROOT, "claude-config");
mkdirSync(path.join(ROOT, "data"), { recursive: true });
mkdirSync(CONFIG, { recursive: true });
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.HOME = path.join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CONFIG;
process.env.CODEX_HOME = path.join(ROOT, "codex");
mkdirSync(process.env.CODEX_HOME, { recursive: true });
writeFileSync(path.join(CONFIG, ".claude.json"), "{}");
process.env.CLAUDE_STUB_LOG = path.join(ROOT, "stub.log");
process.env.CLAUDE_STUB_STEP_MS = "60";
delete process.env.AGETOR_CLAUDE_DRIVER;
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_API_PORT = "4468";

const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const [k, v] of OURS) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const { claudeStubPath } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
OURS.set("AGETOR_CLAUDE_BIN", process.env.AGETOR_CLAUDE_BIN);

const { dataDir: DATA } = await import("./db-path.ts");
OURS.set("AGETOR_DATA_DIR", DATA);
const { tasks, runs } = await import("./db-async.ts");
const { trust: trustSync, subagents } = await import("./db.ts");
const { startApiServer, API_TOKEN } = await import("./server.ts");
const orchestrator = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

let server: { stop: () => void } | null = null;
const BASE = "http://127.0.0.1:4468";
function call(method: string, p: string): Promise<Response> {
  server ??= startApiServer() as unknown as { stop: () => void };
  return fetch(`${BASE}${p}`, { method, headers: { authorization: `Bearer ${API_TOKEN}` } });
}

afterAll(async () => {
  server?.stop();
  driver.__disposeSdkDriverForTest();
  for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
    await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
  }
  for (const [k, v] of SAVED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  const removed = rmTestDataDir(DATA);
  const dataRoot = realpathSync(path.dirname(DATA)) === ROOT ? DATA : null;
  for (const entry of readdirSync(ROOT)) {
    if (!removed && dataRoot !== null && path.join(ROOT, entry) === dataRoot) continue;
    rmSync(path.join(ROOT, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(ROOT, { recursive: true, force: true });
});

function workdir(name: string): string {
  const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  trustSync.add([d], "test");
  return d;
}

async function newTask(title: string, prompt: string): Promise<string> {
  const created = await orchestrator.createTask({ title, prompt, agent: "claude-code", workdir: workdir("w"), isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** A task whose turn ended with one background command still running on its host. */
async function taskWithCommand(title: string): Promise<{ id: string; runId: string; cmd: { taskId: string; description?: string } }> {
  const id = await newTask(title, "start a long job __stub_bg_300000__");
  const res = await orchestrator.startTask(id);
  if ("error" in res) throw new Error(res.error);
  await until(async () => (await runs.get(res.runId))?.status === "succeeded", 30_000, "the turn to end");
  let cmd: { taskId: string; description?: string } | undefined;
  await until(async () => {
    cmd = driver.__sdkSessionForTest(id)?.tasksNow.find((t) => t.ambient !== true) as typeof cmd;
    return cmd !== undefined;
  }, 20_000, "the host to list the command");
  return { id, runId: res.runId, cmd: cmd! };
}

function subagentRow(taskId: string, over: Record<string, unknown> = {}) {
  return {
    id: crypto.randomUUID(), taskId, runId: null, parentKind: "subagent" as const, agentType: null, description: "bg", spawnDepth: 1,
    sourcePath: "/tmp/agent.jsonl", status: "running" as const, startedAt: Date.now(), endedAt: null, ...over,
  } as never;
}

describe.skipIf(WINDOWS_SKIP)("POST /tasks/:id/subagents/:subId/stop", () => {
  test("404 for an unknown task and for a subagent neither recorded nor listed by the host", async () => {
    const { id } = await taskWithCommand("sub-404");
    expect((await call("POST", "/tasks/no-such-task/subagents/whatever/stop")).status).toBe(404);
    const res = await call("POST", `/tasks/${id}/subagents/never-heard-of/stop`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error?: string }).error).toBeTruthy();
    await orchestrator.cancelRun((await runs.listForTask(id))[0]!.id);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("409 when the subagent is not running, when its harness cannot stop one item, and when it is not on the host", async () => {
    const { id, cmd } = await taskWithCommand("sub-409");
    const done = subagentRow(id, { status: "completed", endedAt: Date.now(), description: cmd.description ?? "x" });
    subagents.insertIfAbsent(done);
    expect((await call("POST", `/tasks/${id}/subagents/${(done as { id: string }).id}/stop`)).status).toBe(409);

    const other = subagentRow(id, { parentKind: "opencode_subagent" });
    subagents.insertIfAbsent(other);
    expect((await call("POST", `/tasks/${id}/subagents/${(other as { id: string }).id}/stop`)).status).toBe(409);

    const stray = subagentRow(id, { description: "a description the host does not list" });
    subagents.insertIfAbsent(stray);
    const res = await call("POST", `/tasks/${id}/subagents/${(stray as { id: string }).id}/stop`);
    expect(res.status).toBe(409);
    // nothing was stopped: the command is still listed
    expect(driver.__sdkSessionForTest(id)!.tasksNow.some((t) => t.taskId === cmd.taskId)).toBe(true);
    await orchestrator.cancelRun((await runs.listForTask(id))[0]!.id);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("409 for a running row of a task no host of this core serves", async () => {
    const id = await newTask("sub-nohost", "never started");
    const row = subagentRow(id);
    subagents.insertIfAbsent(row);
    const res = await call("POST", `/tasks/${id}/subagents/${(row as { id: string }).id}/stop`);
    expect(res.status).toBe(409);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("an ambient item of the host is never stopped from here (409)", async () => {
    const { id, cmd } = await taskWithCommand("sub-ambient");
    const session = driver.__sdkSessionForTest(id)!;
    session.tasksNow = session.tasksNow.map((t) => (t.taskId === cmd.taskId ? { ...t, ambient: true } : t));
    const res = await call("POST", `/tasks/${id}/subagents/${encodeURIComponent(cmd.taskId)}/stop`);
    expect(res.status).toBe(409);
    await orchestrator.cancelRun((await runs.listForTask(id))[0]!.id);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("200 once the host confirmed: named by the host's own id, and the host no longer lists it; a second stop is refused, not repeated", async () => {
    const { id, cmd } = await taskWithCommand("sub-200");
    const res = await call("POST", `/tasks/${id}/subagents/${encodeURIComponent(cmd.taskId)}/stop`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(driver.__sdkSessionForTest(id)?.tasksNow.some((t) => t.taskId === cmd.taskId) ?? false).toBe(false);
    const again = await call("POST", `/tasks/${id}/subagents/${encodeURIComponent(cmd.taskId)}/stop`);
    expect(again.status).toBe(404);
    await until(async () => (await tasks.get(id))?.column === "review", 20_000, "the card to be released");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("200 for a recorded row the host lists under another id: matched by description and type, only when exactly one item fits", async () => {
    const { id, cmd } = await taskWithCommand("sub-match");
    const row = subagentRow(id, { description: cmd.description ?? "", agentType: null });
    subagents.insertIfAbsent(row);
    const res = await call("POST", `/tasks/${id}/subagents/${(row as { id: string }).id}/stop`);
    expect(res.status).toBe(200);
    expect(driver.__sdkSessionForTest(id)?.tasksNow.some((t) => t.taskId === cmd.taskId) ?? false).toBe(false);
    await until(async () => (await tasks.get(id))?.column === "review", 20_000, "the card to be released");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("two items that fit the description: nothing is guessed (409)", async () => {
    const { id, cmd } = await taskWithCommand("sub-ambiguous");
    const session = driver.__sdkSessionForTest(id)!;
    session.tasksNow = [...session.tasksNow, { ...(session.tasksNow.find((t) => t.taskId === cmd.taskId)!), taskId: "twin-of-the-command" }];
    const row = subagentRow(id, { description: cmd.description ?? "", agentType: null });
    subagents.insertIfAbsent(row);
    const res = await call("POST", `/tasks/${id}/subagents/${(row as { id: string }).id}/stop`);
    expect(res.status).toBe(409);
    expect(driver.__sdkSessionForTest(id)!.tasksNow.some((t) => t.taskId === cmd.taskId)).toBe(true);
    session.tasksNow = session.tasksNow.filter((t) => t.taskId !== "twin-of-the-command");
    await orchestrator.cancelRun((await runs.listForTask(id))[0]!.id);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("wrong owner: task A's routes never stop task B's work, by B's item id or by B's subagent row (404); both keep running", async () => {
    // Two tasks, each with one background command on its own host. The stub gives both the same description and type, so a
    // lookup that found B's row anywhere would match A's own command by description and stop it.
    const a = await taskWithCommand("owner-a");
    const b = await taskWithCommand("owner-b");
    expect(a.cmd.taskId).not.toBe(b.cmd.taskId);
    const bRow = subagentRow(b.id, { description: b.cmd.description ?? "", agentType: null });
    subagents.insertIfAbsent(bRow);
    const listed = (taskId: string, itemId: string): boolean => driver.__sdkSessionForTest(taskId)?.tasksNow.some((t) => t.taskId === itemId) ?? false;

    expect((await call("POST", `/tasks/${a.id}/background-tasks/${encodeURIComponent(b.cmd.taskId)}/stop`)).status).toBe(404);
    expect((await call("POST", `/tasks/${a.id}/subagents/${encodeURIComponent(b.cmd.taskId)}/stop`)).status).toBe(404);
    expect((await call("POST", `/tasks/${a.id}/subagents/${(bRow as { id: string }).id}/stop`)).status).toBe(404);
    // Every answer above came back before anything was sent: nothing left either host's list.
    expect({ a: listed(a.id, a.cmd.taskId), b: listed(b.id, b.cmd.taskId) }).toEqual({ a: true, b: true });

    // The same item through its owner's route is stopped (the ids are real).
    expect((await call("POST", `/tasks/${b.id}/background-tasks/${encodeURIComponent(b.cmd.taskId)}/stop`)).status).toBe(200);
    expect({ a: listed(a.id, a.cmd.taskId), b: listed(b.id, b.cmd.taskId) }).toEqual({ a: true, b: false });
    for (const id of [a.id, b.id]) {
      await orchestrator.cancelRun((await runs.listForTask(id))[0]!.id);
      await orchestrator.deleteTask(id);
    }
  }, 120_000);
});

// S49: an OpenCode turn that runs through `opencode run` (1.x, or AGETOR_OPENCODE_TRANSPORT=run) has no server, ever. Its
// subagent rows are written by the real writers of each transport, so the two kinds differ exactly as they do in production.
describe.skipIf(WINDOWS_SKIP)("POST /tasks/:id/subagents/:subId/stop for an OpenCode subagent", () => {
  test("a subagent of an `opencode run` turn answers 409 with the real reason, never the 503 of a reconnecting server", async () => {
    const { registerOpencodeSubagent, registerOpencodeChildSession, opencodeSubagentId } = await import("./opencode-subagents.ts");
    const created = await orchestrator.createTask({ title: "oc-sub", prompt: "p", agent: "opencode", workdir: workdir("w"), isolation: "none" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const runId = crypto.randomUUID();
    await runs.insert({ id: runId, taskId: id, agent: "opencode", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, pid: null } as never);

    const fromRun = `ses_run_${crypto.randomUUID().slice(0, 8)}`;
    await registerOpencodeSubagent({ taskId: id, runId, notice: { childSessionId: fromRun, description: "look", agentType: "explore", toolUseId: "call_1", background: false } });
    const res = await call("POST", `/tasks/${id}/subagents/${opencodeSubagentId(fromRun)}/stop`);
    const body = (await res.json()) as { error?: string };
    expect(res.status).toBe(409);
    expect(body.error).toContain("opencode run");

    // Control: a child of the agetor-owned server, with no server registered in this core, is still "being reconnected".
    const fromServer = `ses_srv_${crypto.randomUUID().slice(0, 8)}`;
    await registerOpencodeChildSession({ taskId: id, runId, parentSessionId: "ses_parent", childSessionId: fromServer, depth: 1 });
    expect((await call("POST", `/tasks/${id}/subagents/${opencodeSubagentId(fromServer)}/stop`)).status).toBe(503);
    await runs.update(runId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("GET /app/quit-info", () => {
  test("is gone: no dialog or command consumed its counts, so the route is not served (and not left in the policy table)", async () => {
    const res = await call("GET", "/app/quit-info");
    expect(res.status).toBe(404);
  });
});
