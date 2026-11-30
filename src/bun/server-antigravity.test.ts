// The HTTP boundary of the Antigravity compliance rules (docs/architecture/
// harness-antigravity.md, security.md), against a real `Bun.serve` with both
// tokens: the CLI token gets 403 `antigravity-person-only` on every route that
// creates, starts, sends to or answers an Antigravity task on a Google-account
// harness and the app token does not; an API-key harness opens the CLI path;
// a blocked mode or model is a 400 for every caller; the CLI caller never reads
// an env value; and a source scan pins the refusal into every such handler.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

// The built-in row is started by the app-token cases below. They must reach the
// stub `agy acp`, never a real `agy` signed in to a personal Google account
// (src/test-preload.ts pins AGETOR_ANTIGRAVITY_BIN to a nonexistent path).
const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const WRAPPER = path.join(DATA_DIR, "agy");
writeFileSync(WRAPPER, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
chmodSync(WRAPPER, 0o755);
let savedBin: string | undefined;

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
  savedBin = process.env.AGETOR_ANTIGRAVITY_BIN;
  process.env.AGETOR_ANTIGRAVITY_BIN = WRAPPER;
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
  if (savedBin === undefined) delete process.env.AGETOR_ANTIGRAVITY_BIN;
  else process.env.AGETOR_ANTIGRAVITY_BIN = savedBin;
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
    // `createTask` trims the id before it resolves; the refusal must judge the
    // same profile, or padding walks past it and still binds.
    for (const padded of [` ${p.id}`, `${p.id} `, `\t${p.id}\n`]) {
      const r = await call(cli, "POST", "/tasks", { title: "t", prompt: "p", agentProfileId: padded, isolation: "none", workdir: tmpdir() });
      expect(r.status).toBe(403);
      expect(r.json.code).toBe("antigravity-person-only");
    }
    // A blank id is "no profile": it falls through to the `agent` check.
    expect((await call(cli, "POST", "/tasks", { title: "t", prompt: "p", agent: "codex", agentProfileId: "  ", isolation: "none", workdir: tmpdir() })).status).toBe(200);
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

  test("POST /tasks/:id/start judges the harness the start will use: a never-run task bound to a profile that now sits on Google Antigravity", async () => {
    // The row still says `codex`; the live profile (moved by a PATCH) says
    // Antigravity, and startTaskInner copies that down before it spawns.
    const p = mods.db.agentProfiles.insert({
      name: "agy-moved-profile", harness: "antigravity", model: "gemini-4-neon", effort: "high", mode: null,
      speed: "off", maxMode: false, instructions: "", skills: [],
    });
    insertTask("agy-bound-never-run", "codex", { agentProfileId: p.id });
    const denied = await call(cli, "POST", "/tasks/agy-bound-never-run/start");
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    // A task that already ran keeps its snapshot: the row's own agent decides.
    insertTask("agy-bound-ran", "codex", { agentProfileId: p.id });
    mods.db.runs.insert({
      id: "agy-bound-ran-run", taskId: "agy-bound-ran", agent: "codex", status: "succeeded", startedAt: 1, endedAt: 2, exitCode: 0,
      tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
      antigravitySessionId: null,
    });
    expect((await call(cli, "POST", "/tasks/agy-bound-ran/start")).status).not.toBe(403);
  });

  test("agent profiles: the CLI token can't create, copy or move a profile onto a Google-account harness; a person can, and key accounts stay open", async () => {
    const body = { name: "agy-cli-profile", harness: "antigravity", model: "gemini-4-neon", mode: "ask", instructions: "" };
    const created = await call(cli, "POST", "/agent-profiles", body);
    expect(created.status).toBe(403);
    expect(created.json.code).toBe("antigravity-person-only");
    expect((await call(cli, "POST", "/agent-profiles", { ...body, name: "agy-cli-key-profile", harness: "agy-key" })).status).toBe(200);

    const codexProfile = await call(master, "POST", "/agent-profiles", { name: "cli-move-me", harness: "codex", model: "gpt-5.2", instructions: "" });
    expect(codexProfile.status).toBe(200);
    const moved = await call(cli, "PATCH", `/agent-profiles/${codexProfile.json.id}`, { harness: "antigravity", model: "gemini-4-neon", mode: "ask" });
    expect(moved.status).toBe(403);
    expect(moved.json.code).toBe("antigravity-person-only");
    expect((await call(cli, "PATCH", `/agent-profiles/${codexProfile.json.id}`, { instructions: "still allowed" })).status).toBe(200);
    expect((await call(master, "PATCH", `/agent-profiles/${codexProfile.json.id}`, { harness: "antigravity", model: "gemini-4-neon", mode: "ask" })).status).toBe(200);

    // Already on it: other CLI edits stay allowed, a copy is a new profile (a person's call).
    expect((await call(cli, "PATCH", `/agent-profiles/${codexProfile.json.id}`, { instructions: "edited" })).status).toBe(200);
    const copy = await call(cli, "POST", `/agent-profiles/${codexProfile.json.id}/duplicate`, { name: "agy-copy" });
    expect(copy.status).toBe(403);
    expect(copy.json.code).toBe("antigravity-person-only");
    expect((await call(master, "POST", `/agent-profiles/${codexProfile.json.id}/duplicate`, { name: "agy-copy-app" })).status).toBe(201);
  });

  test("POST /bundle/import: the CLI token can't commit an Agent bound to Google-account Antigravity; the preview, the app and key accounts stay open", async () => {
    const mk = (name: string, harness: string, model: string) =>
      mods.db.agentProfiles.insert({ name, harness, model, effort: null, mode: null, speed: "off", maxMode: false, instructions: "", skills: [] });
    const google = mk("bundle-agy-google", "antigravity", "gemini-4-neon");
    const keyed = mk("bundle-agy-key", "agy-key", "gemini-4-neon");
    const plain = mk("bundle-codex", "codex", "gpt-5.2");
    const exportText = async (ids: string[]): Promise<string> => {
      const r = await call(master, "POST", "/bundle/export", { agentIds: ids });
      expect(r.status).toBe(200);
      return r.json.text as string;
    };
    const googleText = await exportText([google.id]);
    const mixedText = await exportText([plain.id, google.id]);
    const countProfiles = () => mods.db.agentProfiles.list().length;

    const before = countProfiles();
    for (const text of [googleText, mixedText]) {
      const denied = await call(cli, "POST", "/bundle/import", { text });
      expect(denied.status).toBe(403);
      expect(denied.json.code).toBe("antigravity-person-only");
    }
    // All-or-nothing: the refusal wrote nothing, not even the codex Agent in the mixed file.
    expect(countProfiles()).toBe(before);

    // A preview writes nothing, so the CLI may plan it.
    expect((await call(cli, "POST", "/bundle/import/preview", { text: googleText })).status).toBe(200);
    // A file for a harness that isn't on this machine falls back to the built-in
    // Antigravity row (a Google account): judged on the plan, not the file's id.
    const renamed = JSON.parse(googleText);
    renamed.agents[0].harness.id = "agy-not-here";
    expect((await call(cli, "POST", "/bundle/import", { text: JSON.stringify(renamed) })).status).toBe(403);

    // Open paths: a non-Antigravity Agent and an API-key Agent for the CLI.
    expect((await call(cli, "POST", "/bundle/import", { text: await exportText([plain.id]) })).status).toBe(201);
    expect((await call(cli, "POST", "/bundle/import", { text: await exportText([keyed.id]) })).status).toBe(201);
    // And the person (the app token) can import the Google-account one.
    expect((await call(master, "POST", "/bundle/import", { text: googleText })).status).toBe(201);
  });

  // The CLI check runs inside the bundle.commitImport op, on the plan that
  // transaction commits. A caller-side check on an earlier plan would miss a
  // harness removed in between: the exact API-key binding then falls back to
  // the built-in Google-account row.
  test("bundle.commitImport op: personOnly is judged on the plan the transaction commits (a vanished key harness falls back to the Google account)", async () => {
    const { op } = await import("./db-async.ts");
    const { parseBundleText } = await import("../shared/bundle.ts");
    mkdirSync(`${KEY_HOME}-race`, { recursive: true });
    mods.db.harnesses.insert({ id: "agy-key-race", kind: "antigravity", label: "Race key", home: `${KEY_HOME}-race`, env: { GEMINI_API_KEY: "sk-race" } });
    mods.db.harnesses.setEnabled("agy-key-race", true);
    const profile = mods.db.agentProfiles.insert({
      name: "bundle-race", harness: "agy-key-race", model: "gemini-4-neon", effort: null, mode: null, speed: "off", maxMode: false, instructions: "", skills: [],
    });
    const exported = await call(master, "POST", "/bundle/export", { agentIds: [profile.id] });
    expect(exported.status).toBe(200);
    const parsed = parseBundleText(exported.json.text as string);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    mods.db.agentProfiles.delete(profile.id);
    // The key harness disappears after the caller looked (the CLI's own DELETE /harnesses/:id).
    mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-key-race'`);

    const options = { renames: {}, harnessOverrides: {} } as never;
    const before = mods.db.agentProfiles.list().length;
    const refused = await op("bundle.commitImport", [parsed.bundle, options, null, {}, {}, true]);
    expect(refused.kind).toBe("person-only");
    expect(mods.db.agentProfiles.list().length).toBe(before);
    // The person is not held to it: the same op for the app caller imports.
    const allowed = await op("bundle.commitImport", [parsed.bundle, options, null, {}, {}, false]);
    expect(allowed.kind).toBe("ok");
    expect(mods.db.agentProfiles.list().length).toBe(before + 1);
  });

  test("POST /runs/:id/input", async () => {
    const denied = await call(cli, "POST", "/runs/agy-google-run/input", { line: "go" });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect((await call(master, "POST", "/runs/agy-google-run/input", { line: "go" })).status).not.toBe(403);
    expect((await call(cli, "POST", "/runs/agy-keyed-run/input", { line: "go" })).status).not.toBe(403);
  });

  test("POST /ask-questions/:id/answer on a Google-account Antigravity task: CLI 403 (card stays pending); the app answers it, and the CLI answers a key-account card", async () => {
    // The refusal is keyed to the card's task, before the per-source dispatch,
    // so whatever card the task holds is a person's to answer.
    const field = { key: "q1", question: "Which?", multiple: false, custom: false, options: [{ value: "a", label: "A" }] };
    const register = (taskId: string, runId: string, formId: string) =>
      mods.interactions.registerOpencodeAskQuestions({ taskId, runId, sessionId: "ses_x", formId, fields: [field] });
    const google = register("agy-google", "agy-google-run", "form-google");
    const denied = await call(cli, "POST", `/ask-questions/${google.id}/answer`, { skip: true });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("antigravity-person-only");
    expect(mods.interactions.getAskQuestionsById(google.id)).not.toBeNull();
    const byApp = await call(master, "POST", `/ask-questions/${google.id}/answer`, { skip: true });
    expect(byApp.status).toBe(200);
    expect(byApp.json.ok).toBe(true);
    expect(await google.answer).toEqual({ outcome: "skipped" });

    const keyed = register("agy-keyed", "agy-keyed-run", "form-keyed");
    const byCli = await call(cli, "POST", `/ask-questions/${keyed.id}/answer`, { skip: true });
    expect(byCli.status).toBe(200);
    expect(byCli.json.ok).toBe(true);
    expect(await keyed.answer).toEqual({ outcome: "skipped" });
  });

  test("PATCH /tasks/:id can't bind a task to a Google-account profile through agentProfileId (server-managed: the patch filter and the store both drop it)", async () => {
    const p = mods.db.agentProfiles.insert({
      name: "agy-patch-bind", harness: "antigravity", model: "gemini-4-neon", effort: "high", mode: null,
      speed: "off", maxMode: false, instructions: "", skills: [],
    });
    insertTask("patch-bind-target", "codex");
    const r = await call(cli, "PATCH", "/tasks/patch-bind-target", { agentProfileId: p.id, title: "bind attempt" });
    expect(r.status).toBe(200);
    const after = mods.db.tasks.get("patch-bind-target")!;
    expect(after.title).toBe("bind attempt");
    expect(after.agentProfileId ?? null).toBeNull();
    expect(after.agent).toBe("codex");
    // And the start the CLI could then ask for still runs on codex, not the profile's harness.
    expect((await call(cli, "POST", "/tasks/patch-bind-target/start")).status).not.toBe(403);
  });

  test("POST /projects/clone with the explainer: the CLI token clones but gets no Google-account Antigravity explainer task (eli5Code); the app gets one", async () => {
    const source = path.join(DATA_DIR, "clone-source");
    mkdirSync(source, { recursive: true });
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: source });
      if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString()}`);
    };
    git("init", "-q");
    git("config", "user.email", "test@test");
    git("config", "user.name", "test");
    writeFileSync(path.join(source, "README.md"), "# fixture\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const savedOverride = process.env.AGETOR_CLONE_SOURCE_OVERRIDE;
    process.env.AGETOR_CLONE_SOURCE_OVERRIDE = source;
    try {
      const tasksBefore = mods.db.tasks.list().length;
      const byCli = await call(cli, "POST", "/projects/clone", {
        url: "someowner/agy-cli-clone", dest: path.join(DATA_DIR, "clone-cli"), eli5: true, agent: "antigravity",
      });
      expect(byCli.status).toBe(200);
      expect(byCli.json.project).toBeTruthy();
      expect(byCli.json.eli5TaskId).toBeNull();
      expect(byCli.json.eli5Code).toBe("antigravity-person-only");
      expect(byCli.json.eli5Error).toContain("can only be driven by a person");
      // The clone itself landed; only the explainer was refused, and no task row exists for it.
      expect(readFileSync(path.join(DATA_DIR, "clone-cli", "README.md"), "utf8")).toContain("fixture");
      expect(mods.db.tasks.list().length).toBe(tasksBefore);

      const byApp = await call(master, "POST", "/projects/clone", {
        url: "someowner/agy-app-clone", dest: path.join(DATA_DIR, "clone-app"), eli5: true, agent: "antigravity",
      });
      expect(byApp.status).toBe(200);
      expect(byApp.json.eli5Code).toBeUndefined();
      expect(byApp.json.eli5TaskId).toBeTruthy();
      expect(mods.db.tasks.get(byApp.json.eli5TaskId)!.agent).toBe("antigravity");
    } finally {
      if (savedOverride === undefined) delete process.env.AGETOR_CLONE_SOURCE_OVERRIDE;
      else process.env.AGETOR_CLONE_SOURCE_OVERRIDE = savedOverride;
    }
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

// A refusal the core returns (orchestrator or pipeline runner) keeps its code
// over HTTP, and its status: person-only is a 403, the other two are 400s.
describe("core refusal codes over HTTP", () => {
  test("POST /tasks/:id/start by the app on a task drifted onto a blocked mode or model: 400 with the gate's code, no run", async () => {
    insertTask("agy-drift-mode", "antigravity", { mode: "auto" });
    const mode = await call(master, "POST", "/tasks/agy-drift-mode/start");
    expect(mode.status).toBe(400);
    expect(mode.json.code).toBe("antigravity-no-auto");
    insertTask("agy-drift-model", "antigravity", { model: "claude-opus-5-5" });
    const model = await call(master, "POST", "/tasks/agy-drift-model/start");
    expect(model.status).toBe(400);
    expect(model.json.code).toBe("antigravity-gemini-only");
    expect(mods.db.runs.listForTask("agy-drift-mode")).toHaveLength(0);
    expect(mods.db.runs.listForTask("agy-drift-model")).toHaveLength(0);
  });

  // A pipeline parent whose one step runs on the built-in (Google-account) row.
  async function googleStepPipelineParent(name: string): Promise<string> {
    const { newStep } = await import("../shared/pipeline.ts");
    const profile = mods.db.agentProfiles.insert({
      name: `${name}-step`, harness: "antigravity", model: "gemini-4-neon", effort: "high", mode: null,
      speed: "off", maxMode: false, instructions: "", skills: [],
    });
    const A = newStep({ name: "A", agentProfileId: profile.id, instructions: "Do A." } as Parameters<typeof newStep>[0]);
    const pipeline = mods.db.pipelines.insert({ name, graph: { steps: [A], edges: [], startStepId: A.id }, maxSteps: 25 });
    const parent = await call(master, "POST", "/tasks", { title: name, prompt: "goal", workdir: tmpdir(), isolation: "none", pipelineId: pipeline.id });
    expect(parent.status).toBe(200);
    return parent.json.id as string;
  }

  test("a pipeline whose step runs on Google-account Antigravity: the app's start is a 403 antigravity-person-only and no step runs", async () => {
    const parentId = await googleStepPipelineParent("agy-pipeline-http");
    const started = await call(master, "POST", `/tasks/${parentId}/start`);
    expect(started.status).toBe(403);
    expect(started.json.code).toBe("antigravity-person-only");
    expect(started.json.error).toContain('step "A"');
    expect(mods.db.tasks.get(parentId)!.pipelineRun?.active ?? []).toHaveLength(0);
  });

  // "Run it again from the top" builds the same snapshot and must refuse the
  // same way: plan T09 (5) ("the code propagates through the start/retry/restart
  // results") and T14 ("runner codes map antigravity-person-only → 403").
  test("POST /tasks/:id/pipeline/restart on such a pipeline keeps the runner's code and answers 403, like start", async () => {
    const parentId = await googleStepPipelineParent("agy-pipeline-http-restart");
    const restarted = await call(master, "POST", `/tasks/${parentId}/pipeline/restart`);
    expect(restarted.json.error).toContain('step "A"');
    expect(mods.db.tasks.get(parentId)!.pipelineRun?.active ?? []).toHaveLength(0);
    expect(restarted.json.code).toBe("antigravity-person-only");
    expect(restarted.status).toBe(403);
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

  // Every response that serializes a harness goes through harnessForCaller,
  // not only the reads: a CLI write must not hand the key back in its reply.
  test("the CLI's own POST and PATCH /harnesses replies carry redacted env values (config edit and toggle alike); the app's carry values", async () => {
    // A codex account (its model probe runs /usr/bin/true, never a real CLI).
    const added = await call(cli, "POST", "/harnesses", {
      id: "codex-cli-redact", kind: "codex", label: "c", bin: "/usr/bin/true", env: { FOO: "bar-secret-2" },
    });
    try {
      expect(added.status).toBe(200);
      expect(added.json.env).toEqual({ FOO: "••••" });
      expect(JSON.stringify(added.json)).not.toContain("bar-secret-2");
      const edited = await call(cli, "PATCH", "/harnesses/codex-cli-redact", { label: "c2" });
      expect(edited.status).toBe(200);
      expect(edited.json.label).toBe("c2");
      expect(edited.json.env).toEqual({ FOO: "••••" });
      expect((await call(master, "PATCH", "/harnesses/codex-cli-redact", { label: "c3" })).json.env).toEqual({ FOO: "bar-secret-2" });
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'codex-cli-redact'`);
    }

    // The Antigravity key account: a config edit and a behavior toggle (no config) both answer redacted.
    const secret = (await call(master, "GET", "/harnesses/agy-key")).json.env.GEMINI_API_KEY as string;
    expect(secret.length).toBeGreaterThan(0);
    const label = await call(cli, "PATCH", "/harnesses/agy-key", { label: "Antigravity key (renamed)" });
    expect(label.status).toBe(200);
    expect(label.json.env).toEqual({ GEMINI_API_KEY: "••••" });
    expect(label.json.antigravitySignIn).toBe("api-key");
    const toggled = await call(cli, "PATCH", "/harnesses/agy-key", { profileMcpServers: true });
    expect(toggled.status).toBe(200);
    expect(toggled.json.env).toEqual({ GEMINI_API_KEY: "••••" });
    expect(toggled.json.antigravitySignIn).toBe("api-key");
    expect(JSON.stringify([label.json, toggled.json])).not.toContain(secret);
    expect((await call(master, "PATCH", "/harnesses/agy-key", { profileMcpServers: true })).json.env).toEqual({ GEMINI_API_KEY: secret });
  });

  test("the CLI may add an Antigravity account that stays on a Google account (the refusal is about the class, not the kind)", async () => {
    const home = path.join(DATA_DIR, "cli-google-home");
    mkdirSync(home, { recursive: true });
    const added = await call(cli, "POST", "/harnesses", { id: "agy-cli-google", kind: "antigravity", label: "g", home, env: {} });
    try {
      expect(added.status).toBe(200);
      expect(added.json.antigravitySignIn).toBe("google-account");
      // An Enterprise switch by env alone is a class change too.
      const ent = await call(cli, "PATCH", "/harnesses/agy-cli-google", { env: { AGY_ADC_AUTH: "true" } });
      expect(ent.status).toBe(403);
      expect(ent.json.code).toBe("desktop-only");
      expect((await call(master, "GET", "/harnesses/agy-cli-google")).json.antigravitySignIn).toBe("google-account");
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-cli-google'`);
    }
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
    // The class reads the home too: a home-only PATCH that clears it flips the class.
    const homeOnly = await call(cli, "PATCH", "/harnesses/agy-key", { home: null });
    expect(homeOnly.status).toBe(403);
    expect(homeOnly.json.code).toBe("desktop-only");
    expect((await call(master, "GET", "/harnesses/agy-key")).json.home).toBe(KEY_HOME);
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
