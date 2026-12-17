import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { plainEncodedProjectPath } from "../shared/claude-session-meta.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-cs-routes-"));
process.env.AGETOR_DATA_DIR ??= DATA_DIR;
process.env.AGETOR_CLAUDE_DRIVER ??= "fake";
process.env.AGETOR_CLAUDE_BIN ??= "/bin/echo";

const BASE = "http://127.0.0.1:4648";
const home = mkdtempSync(path.join(tmpdir(), "cc-http-home-"));
const stub = path.join(home, "agents.json");
writeFileSync(stub, "[]");

let token = "";
let cliToken = "";
let stop: (() => void) | null = null;
let tasks: typeof import("./db.ts").tasks;

beforeAll(async () => {
  ({ tasks } = await import("./db.ts"));
  const server = await import("./server.ts");
  token = server.API_TOKEN;
  cliToken = (await import("./api-config.ts")).CLI_TOKEN;
  process.env.AGETOR_API_PORT = "4648";
  const started = server.startApiServer() as unknown as { stop: () => void };
  stop = () => started.stop();
});

afterAll(() => {
  stop?.();
  rmSync(home, { recursive: true, force: true });
  rmTestDataDir(DATA_DIR);
});

function plant(sessionId: string, cwd: string): void {
  expect(plainEncodedProjectPath(cwd).length).toBeLessThanOrEqual(200);
  mkdirSync(cwd, { recursive: true });
  const dir = path.join(home, ".claude", "projects", plainEncodedProjectPath(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), JSON.stringify({
    type: "user",
    uuid: `${sessionId}-u`,
    cwd,
    timestamp: "2026-10-02T00:00:00.000Z",
    message: { role: "user", content: "imported over http" },
  }) + "\n");
}

async function withHome<T>(fn: () => Promise<T>): Promise<T> {
  const prevHome = process.env.HOME;
  const prevConfig = process.env.CLAUDE_CONFIG_DIR;
  const prevStub = process.env.AGETOR_CLAUDE_AGENTS_JSON;
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.AGETOR_CLAUDE_AGENTS_JSON = stub;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    if (prevStub === undefined) delete process.env.AGETOR_CLAUDE_AGENTS_JSON;
    else process.env.AGETOR_CLAUDE_AGENTS_JSON = prevStub;
  }
}

function get(p: string) {
  return fetch(`${BASE}${p}`, { headers: { authorization: `Bearer ${token}` } });
}
function post(p: string, body: unknown, as = token) {
  return fetch(`${BASE}${p}`, {
    method: "POST",
    headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("list, recheck, import, and the imported-session start refusal", async () => {
  const cwd = path.join(home, "repo");
  plant("http-idle", cwd);
  plant("http-live", path.join(home, "live-repo"));
  await withHome(async () => {
    const listed = await get("/claude-sessions");
    expect(listed.status).toBe(200);
    const first = await listed.json() as {
      sessions: { sessionId: string; jsonlPath?: string }[];
      livenessCheckedAt: number | null;
    };
    expect(first.sessions.some((s) => s.sessionId === "http-idle")).toBe(true);
    expect(first.sessions.every((s) => s.jsonlPath === undefined)).toBe(true);
    // No probe of this config dir yet: the client is told to re-check.
    expect(first.livenessCheckedAt).toBeNull();

    writeFileSync(stub, "[]");
    const before = Date.now();
    const rechecked = await post("/claude-sessions/recheck", {});
    expect(rechecked.status).toBe(200);
    const recheckedBody = (await rechecked.json()) as {
      sessions: { sessionId: string; importable: boolean }[];
      livenessCheckedAt: number | null;
    };
    const idle = recheckedBody.sessions.find((s) => s.sessionId === "http-idle");
    expect(idle?.importable).toBe(true);
    expect(recheckedBody.livenessCheckedAt).toBeGreaterThanOrEqual(before);

    const bad = await post("/claude-sessions/import", { ids: "nope" });
    expect(bad.status).toBe(400);

    writeFileSync(stub, JSON.stringify([{ sessionId: "http-live" }]));
    const live = await post("/claude-sessions/import", { ids: ["http-live"] });
    expect(live.status).toBe(200);
    const liveBody = await live.json() as { results: { id: string; error?: string; taskId?: string }[] };
    expect(liveBody.results[0]?.taskId).toBeUndefined();
    expect(liveBody.results[0]?.error).toBeTruthy();

    writeFileSync(stub, "[]");
    const imported = await post("/claude-sessions/import", { ids: ["http-idle"] });
    expect(imported.status).toBe(200);
    const body = await imported.json() as { results: { taskId?: string; error?: string }[] };
    expect(body.results[0]?.error).toBeUndefined();
    const task = tasks.get(body.results[0]!.taskId!);
    expect(task?.column).toBe("review");
    expect(task?.importedClaude?.sessionId).toBe("http-idle");

    const started = await post(`/tasks/${task!.id}/start`, {});
    expect(started.status).toBe(409);
    const startBody = await started.json() as { code?: string };
    expect(startBody.code).toBe("imported-session");

    const again = await get("/claude-sessions");
    expect(again.status).toBe(200);
    const listedAgain = (await again.json() as { sessions: { sessionId: string }[] }).sessions;
    expect(listedAgain.some((s) => s.sessionId === "http-idle")).toBe(false);
    expect(listedAgain.some((s) => s.sessionId === "http-live")).toBe(true);
  });
});

test("an import the CLI token asked for is not an attended task; the app's is", async () => {
  plant("http-by-cli", path.join(home, "cli-repo"));
  plant("http-by-app", path.join(home, "app-repo"));
  await withHome(async () => {
    writeFileSync(stub, "[]");
    const attended = async (id: string, as: string): Promise<boolean> => {
      const { results } = await (await post("/claude-sessions/import", { ids: [id] }, as)).json() as { results: { taskId?: string; error?: string }[] };
      expect(results[0]?.error).toBeUndefined();
      return tasks.attended(results[0]!.taskId!);
    };
    expect(await attended("http-by-cli", cliToken)).toBe(false);
    expect(await attended("http-by-app", token)).toBe(true);
  });
});

test("retry on a missing task is 404", async () => {
  const res = await post(`/tasks/${randomUUID()}/claude-session/retry`, {});
  expect(res.status).toBe(404);
});

test("checkout rejects a branch that is not a non-empty string", async () => {
  const res = await post("/claude-sessions/checkout", { sessionId: "anything", branch: 5 });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "branch must be a non-empty string" });
});

test.skipIf(process.platform === "win32")("review N41: Run on a task an old session still works on is a conflict, not a bad request", async () => {
  const orchestrator = await import("./orchestrator.ts");
  const legacy = await import("./legacy-tmux/index.ts");
  const { FakeProcs } = await import("./legacy-tmux/test-table.ts");
  const created = await orchestrator.createTask({ title: "n41", prompt: "p", agent: "claude-code", workdir: home, isolation: "none" });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  const session = randomUUID();
  const procs = new FakeProcs();
  procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude"); // the legacy server
  procs.add(200, 100, `claude --session-id ${session}`);
  procs.add(300, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 99'");
  await legacy.sweepLegacyTmux({
    process: procs.deps([]), dataDirPath: DATA_DIR, hasRunningSubagents: async () => false,
    taskIdsForSession: async (sid) => (sid === session ? [taskId] : []), runLineUuids: async () => new Set(), transcriptsOf: async () => [],
  });
  try {
    const res = await post(`/tasks/${taskId}/start`, {});
    expect({ status: res.status, code: ((await res.json()) as { code?: string }).code }).toEqual({ status: 409, code: "legacy-session" });
  } finally {
    await legacy.dropLegacyTask(taskId);
    await legacy.whenLegacyGone(taskId);
    tasks.delete(taskId);
  }
});
