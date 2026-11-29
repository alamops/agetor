// The HTTP boundary of the Antigravity compliance rules (docs/architecture/
// harness-antigravity.md, security.md), against a real `Bun.serve` with both
// tokens: the CLI token gets 403 `antigravity-person-only` on every route that
// creates, starts, sends to or answers an Antigravity task on a Google-account
// harness and the app token does not; an API-key harness opens the CLI path;
// a blocked mode or model is a 400 for every caller; the CLI caller never reads
// an env value; and a source scan pins the refusal into every such handler.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-agy-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const PORT = 4790;
const BASE = `http://127.0.0.1:${PORT}`;
const savedPort = process.env.AGETOR_API_PORT;

let master = "";
let cli = "";
let server: { stop: (close?: boolean) => void };
let mods: { db: typeof import("./db.ts"); interactions: typeof import("./interactions.ts") };
let restoreHarnesses: () => void = () => {};

const KEY_HOME = path.join(DATA_DIR, "key-home");

async function call(
  token: string,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

function insertTask(id: string, agent: string, extra: Record<string, unknown> = {}): void {
  mods.db.tasks.insert({
    id,
    title: id,
    prompt: "p",
    column: "backlog",
    agent,
    workdir: tmpdir(),
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: null,
    effort: null,
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    references: [],
    backlog: [],
    plans: [],
    draft: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...extra,
  } as never);
}

beforeAll(async () => {
  const db = await import("./db.ts");
  const interactions = await import("./interactions.ts");
  mods = { db, interactions };
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  const { startApiServer } = await import("./server.ts");
  const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");
  master = API_TOKEN;
  cli = CLI_TOKEN;
  process.env.AGETOR_API_PORT = String(PORT);
  server = startApiServer() as unknown as typeof server;
  db.harnesses.setEnabled("antigravity", true);
  mkdirSync(KEY_HOME, { recursive: true });
  db.harnesses.insert({ id: "agy-key", kind: "antigravity", label: "Antigravity key", home: KEY_HOME, env: { GEMINI_API_KEY: "sk-super-secret-1" } });
  db.harnesses.setEnabled("agy-key", true);
  insertTask("agy-google", "antigravity");
  insertTask("agy-keyed", "agy-key");
  insertTask("codex-task", "codex");
  db.runs.insert({
    id: "agy-google-run", taskId: "agy-google", agent: "antigravity", status: "succeeded", startedAt: 1, endedAt: 2, exitCode: 0,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    antigravitySessionId: "stub-1",
  });
  db.runs.insert({
    id: "agy-keyed-run", taskId: "agy-keyed", agent: "agy-key", status: "succeeded", startedAt: 1, endedAt: 2, exitCode: 0,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    antigravitySessionId: "stub-2",
  });
});

afterAll(() => {
  server.stop(true);
  restoreHarnesses();
  mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-key'`);
  if (savedPort === undefined) delete process.env.AGETOR_API_PORT;
  else process.env.AGETOR_API_PORT = savedPort;
  rmTestDataDir(DATA_DIR);
});

describe("CLI token vs Google-account Antigravity (R2)", () => {
  test("POST /tasks by agent: CLI 403, app passes; an API-key harness opens it to the CLI", async () => {
    const body = (agent: string) => ({ title: "t", prompt: "p", agent, isolation: "none", workdir: tmpdir() });
    const denied = await call(cli, "POST", "/tasks", body("antigravity"));
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect((await call(master, "POST", "/tasks", body("antigravity"))).status).toBe(200);
    expect((await call(cli, "POST", "/tasks", body("agy-key"))).status).toBe(200);
    expect((await call(cli, "POST", "/tasks", body("codex"))).status).toBe(200);
  });

  test("POST /tasks by agent profile", async () => {
    const p = mods.db.agentProfiles.insert({
      name: "agy-google-profile", harness: "antigravity", model: "gemini-4-neon", effort: "high", mode: null,
      speed: "off", maxMode: false, instructions: "", skills: [],
    });
    const denied = await call(cli, "POST", "/tasks", { title: "t", prompt: "p", agentProfileId: p.id, isolation: "none", workdir: tmpdir() });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
  });

  test("PATCH /tasks/:id that moves a task onto Google-account Antigravity: CLI 403, app 200; other CLI edits stay allowed", async () => {
    insertTask("patch-target", "codex");
    expect((await call(cli, "PATCH", "/tasks/patch-target", { agent: "antigravity" })).json.code).toBe("antigravity-person-only");
    expect((await call(cli, "PATCH", "/tasks/patch-target", { agent: "antigravity" })).status).toBe(403);
    expect((await call(master, "PATCH", "/tasks/patch-target", { agent: "antigravity", model: "gemini-4-neon" })).status).toBe(200);
    // Already on it: a title edit by the CLI is an agent-written task edit (allowed).
    expect((await call(cli, "PATCH", "/tasks/patch-target", { title: "renamed" })).status).toBe(200);
  });

  test("POST /tasks/:id/start: CLI 403 on a Google task, not on an API-key or non-Antigravity one; the app is never 403", async () => {
    const denied = await call(cli, "POST", "/tasks/agy-google/start");
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect((await call(master, "POST", "/tasks/agy-google/start")).status).not.toBe(403);
    expect((await call(cli, "POST", "/tasks/agy-keyed/start")).status).not.toBe(403);
    expect((await call(cli, "POST", "/tasks/codex-task/start")).status).not.toBe(403);
  });

  test("POST /runs/:id/input", async () => {
    const denied = await call(cli, "POST", "/runs/agy-google-run/input", { line: "go" });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect((await call(master, "POST", "/runs/agy-google-run/input", { line: "go" })).status).not.toBe(403);
    expect((await call(cli, "POST", "/runs/agy-keyed-run/input", { line: "go" })).status).not.toBe(403);
  });

  test("POST /fx-permissions/:id/answer on an Antigravity card: CLI 403 (card stays pending), app answers it", async () => {
    const card = mods.interactions.registerFxPermission({
      taskId: "agy-google", runId: "agy-google-run", toolCall: { toolCallId: "t", title: "Run ls" },
      options: [{ optionId: "allow_once", name: "Allow once" }, { optionId: "reject_once", name: "Reject" }],
      mode: "askAll", harness: "antigravity",
    });
    const denied = await call(cli, "POST", `/fx-permissions/${card.id}/answer`, { optionId: "allow_once" });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect(mods.interactions.findFxPermissionById(card.id)).not.toBeNull();
    const ok = await call(master, "POST", `/fx-permissions/${card.id}/answer`, { optionId: "allow_once" });
    expect(ok.status).toBe(200);
    expect(await card.answer).toEqual({ optionId: "allow_once" });
  });
});

describe("R3 / R4 on writes, for every caller", () => {
  test("POST/PATCH /tasks with a blocked mode or model: 400 with the gate's code", async () => {
    const base = { title: "t", prompt: "p", agent: "antigravity", isolation: "none", workdir: tmpdir() };
    for (const token of [master]) {
      expect((await call(token, "POST", "/tasks", { ...base, mode: "yolo" })).json.code).toBe("antigravity-no-auto");
      expect((await call(token, "POST", "/tasks", { ...base, mode: "auto" })).status).toBe(400);
      expect((await call(token, "POST", "/tasks", { ...base, model: "claude-opus-5-5" })).json.code).toBe("antigravity-gemini-only");
    }
    expect((await call(master, "PATCH", "/tasks/agy-google", { mode: "auto" })).json.code).toBe("antigravity-no-auto");
    expect((await call(master, "PATCH", "/tasks/agy-google", { model: "gpt-oss-120b" })).status).toBe(400);
    // An API-key harness takes both.
    expect((await call(master, "PATCH", "/tasks/agy-keyed", { mode: "yolo", model: "claude-opus-5-5" })).status).toBe(200);
  });

  test("/agent-profiles POST and PATCH refuse a blocked mode or model", async () => {
    const body = { name: "agy-bad-mode", harness: "antigravity", model: "gemini-4-neon", mode: "yolo", instructions: "" };
    const created = await call(master, "POST", "/agent-profiles", body);
    expect(created.status).toBe(400);
    expect(created.json.code).toBe("antigravity-no-auto");
    const good = await call(master, "POST", "/agent-profiles", { ...body, name: "agy-good", mode: "ask" });
    expect(good.status).toBe(200);
    const patched = await call(master, "PATCH", `/agent-profiles/${good.json.id}`, { model: "claude-opus-5-5" });
    expect(patched.status).toBe(400);
    expect(patched.json.code).toBe("antigravity-gemini-only");
    const keyed = await call(master, "POST", "/agent-profiles", { ...body, name: "agy-key-profile", harness: "agy-key", mode: "yolo", model: "claude-opus-5-5" });
    expect(keyed.status).toBe(200);
  });
});

describe("env redaction and shell-env (C8)", () => {
  test("GET /harnesses: the CLI sees every env value redacted with the keys kept; the app sees values; Antigravity rows carry the class", async () => {
    const asCli = (await call(cli, "GET", "/harnesses")).json.harnesses as Array<any>;
    const asApp = (await call(master, "GET", "/harnesses")).json.harnesses as Array<any>;
    const cliKey = asCli.find((h) => h.id === "agy-key");
    const appKey = asApp.find((h) => h.id === "agy-key");
    expect(cliKey.env).toEqual({ GEMINI_API_KEY: "••••" });
    expect(appKey.env).toEqual({ GEMINI_API_KEY: "sk-super-secret-1" });
    expect(cliKey.antigravitySignIn).toBe("api-key");
    expect(asCli.find((h) => h.id === "antigravity").antigravitySignIn).toBe("google-account");
    expect(JSON.stringify(asCli)).not.toContain("sk-super-secret-1");
    // Another kind with env: keys stay, values go.
    mods.db.harnesses.insert({ id: "codex-envy", kind: "codex", label: "c", env: { FOO: "bar-secret" } });
    try {
      const r = (await call(cli, "GET", "/harnesses/codex-envy")).json;
      expect(r.env).toEqual({ FOO: "••••" });
      expect((await call(master, "GET", "/harnesses/codex-envy")).json.env).toEqual({ FOO: "bar-secret" });
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'codex-envy'`);
    }
    expect((await call(cli, "GET", "/harnesses/agy-key")).json.env).toEqual({ GEMINI_API_KEY: "••••" });
    expect((await call(master, "GET", "/harnesses/agy-key")).json.antigravitySignIn).toBe("api-key");
  });

  test("a PATCH whose env value is the redacted placeholder is a 400", async () => {
    const r = await call(master, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: "••••" } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("redacted-env");
  });

  test("the CLI token can't add or edit an Antigravity account into a key class (desktop-only)", async () => {
    const add = await call(cli, "POST", "/harnesses", {
      id: "agy-cli-added", kind: "antigravity", label: "x", home: path.join(DATA_DIR, "cli-home"), env: { GEMINI_API_KEY: "k" },
    });
    expect(add.status).toBe(403);
    expect(add.json.code).toBe("desktop-only");
    const edit = await call(cli, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: "k2", AGY_ADC_AUTH: "true" } });
    expect(edit.status).toBe(403);
    expect(edit.json.code).toBe("desktop-only");
    // Leaving the class alone (a different key of the same class) is allowed.
    expect((await call(cli, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: "k2" } })).status).toBe(200);
  });

  test("GET /harnesses/:id/shell-env: CLI refused for an Antigravity harness holding a key; other harnesses unchanged", async () => {
    const denied = await call(cli, "GET", "/harnesses/agy-key/shell-env");
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("desktop-only");
    expect((await call(master, "GET", "/harnesses/agy-key/shell-env")).status).toBe(200);
    expect((await call(cli, "GET", "/harnesses/antigravity/shell-env")).status).toBe(200);
    expect((await call(cli, "GET", "/harnesses/codex/shell-env")).status).toBe(200);
  });
});

describe("the refusal is pinned into every handler (source scan)", () => {
  // Handlers that start or continue a turn, or answer a card, must call one of
  // the `antigravityCliRefusal*` helpers; the few that can't reach an
  // Antigravity task say why.
  const EXEMPT: Record<string, string> = {
    "/tasks/:id/plans/:planId/approve": "plan approval is only for cursor and Copilot tasks (planKindGuard) — an Antigravity task is refused 400 before any send",
  };

  test("every route block that calls a start/send/create/answer function carries the CLI refusal", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "server.ts"), "utf8");
    const keyRe = /^      "(\/[^"]*)": \{$/gm;
    const keys: Array<{ path: string; at: number }> = [];
    for (let m = keyRe.exec(src); m; m = keyRe.exec(src)) keys.push({ path: m[1]!, at: m.index });
    expect(keys.length).toBeGreaterThan(50);
    const callRe = /\b(startTask|sendInput|createTask|answerFxPermission|answerOpencodePermission)\(/;
    const offenders: string[] = [];
    let covered = 0;
    keys.forEach((k, i) => {
      const block = src.slice(k.at, i + 1 < keys.length ? keys[i + 1]!.at : src.length);
      if (!callRe.test(block)) return;
      if (EXEMPT[k.path]) return;
      if (/antigravityCliRefusal|personOnlyRefusal\(/.test(block)) covered++;
      else offenders.push(k.path);
    });
    expect(offenders).toEqual([]);
    // POST /tasks, /projects/clone, /tasks/:id/start, /fx-permissions/:id/answer, /runs/:id/input, /ask-questions/:id/answer.
    expect(covered).toBeGreaterThanOrEqual(5);
  });

  test("the helpers exist and wrap personOnlyRefusal", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "server.ts"), "utf8");
    expect(src).toContain("async function antigravityCliRefusal(");
    expect(src).toContain("personOnlyRefusal(caller");
  });
});
