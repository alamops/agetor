// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// The HTTP boundary of Antigravity (docs/architecture/harness-antigravity.md,
// security.md), against a real `Bun.serve` with both tokens and the `agy acp`
// stub: the CLI token drives a Google-account harness like any other (create,
// start, send, answer, profile writes, bundle import, the clone explainer and a
// pipeline), every mode and model is accepted on every sign-in class, and the
// secrets rules stay: the CLI caller never writes a key, changes a sign-in
// class, reads an env value or takes a key-holding harness's shell env.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-agy-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// Turns here run the stub on real agent hosts: HOME and the other agents' folders are this file's own (S40).
const restorePins = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
if (!AGETOR_WINDOWS_SKIP) {
  process.env.HOME = path.join(DATA_DIR, "pinned-home");
  process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "pinned-claude");
  process.env.CODEX_HOME = path.join(DATA_DIR, "pinned-codex");
  for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]) mkdirSync(d, { recursive: true });
}
const PORT = 4790;
const BASE = `http://127.0.0.1:${PORT}`;
const savedPort = process.env.AGETOR_API_PORT;

let master = "";
let cli = "";
let server: { stop: (close?: boolean) => void };
let mods: { db: typeof import("./db.ts"); interactions: typeof import("./interactions.ts") };
let restoreHarnesses: () => void = () => {};

const KEY_HOME = path.join(DATA_DIR, "key-home");
const ENT_HOME = path.join(DATA_DIR, "ent-home");
const GOOGLE2_HOME = path.join(DATA_DIR, "google-2-home");

/** One harness per sign-in class: the built-in row is the Google account. */
const CLASSES = ["antigravity", "agy-key", "agy-ent"] as const;

// Every turn started here must reach the stub `agy acp`, never a real `agy`
// signed in to a personal Google account (src/test-preload.ts pins
// AGETOR_ANTIGRAVITY_BIN to a nonexistent path).
const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const WRAPPER = path.join(DATA_DIR, "agy");
writeFileSync(WRAPPER, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
chmodSync(WRAPPER, 0o755);
let savedBin: string | undefined;
let savedDriver: string | undefined;

/** What the stub says at the end of an ordinary turn. */
const STUB_REPLY = "Hello from the stub";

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

async function waitFor<T>(fn: () => T | null | undefined | false, what: string, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(15);
  }
}

/** Wait for `runId` to settle as succeeded with the stub's reply in its events:
 *  proof the turn reached an `agy acp` child, not only that a route said 200. */
async function expectStubTurn(runId: string): Promise<void> {
  const run = await waitFor(() => {
    const r = mods.db.runs.get(runId);
    return r && r.status !== "running" ? r : null;
  }, `run ${runId} to settle`);
  const text = mods.db.runs.events(runId).map((e) => e.data).join("\n");
  expect({ status: run.status, text }).toMatchObject({ status: "succeeded" });
  expect(text).toContain(STUB_REPLY);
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

function insertProfile(name: string, harness: string, model = "gemini-4-neon") {
  return mods.db.agentProfiles.insert({
    name, harness, model, effort: null, mode: null, speed: "off", maxMode: false, instructions: "", skills: [],
  });
}

function freshDir(label: string): string {
  return mkdtempSync(path.join(DATA_DIR, `${label}-`));
}

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  // These tests drive the real ACP driver against the stub. `bun test` runs
  // every file in one process, and another file may leave the fake driver on.
  savedDriver = process.env.AGETOR_ANTIGRAVITY_DRIVER;
  delete process.env.AGETOR_ANTIGRAVITY_DRIVER;
  savedBin = process.env.AGETOR_ANTIGRAVITY_BIN;
  process.env.AGETOR_ANTIGRAVITY_BIN = WRAPPER;
  const db = await import("./db.ts");
  const interactions = await import("./interactions.ts");
  mods = { db, interactions };
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  const { startApiServer } = await import("./server.ts");
  const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");
  // The pipeline rows below need the runner listening for settles, as the
  // app's boot does.
  (await import("./pipeline-runner.ts")).initPipelineRunner();
  master = API_TOKEN;
  cli = CLI_TOKEN;
  process.env.AGETOR_API_PORT = String(PORT);
  server = startApiServer() as unknown as typeof server;
  db.harnesses.setEnabled("antigravity", true);
  mkdirSync(KEY_HOME, { recursive: true });
  mkdirSync(ENT_HOME, { recursive: true });
  db.harnesses.insert({ id: "agy-key", kind: "antigravity", label: "Antigravity key", home: KEY_HOME, env: { GEMINI_API_KEY: "sk-super-secret-1" } });
  db.harnesses.setEnabled("agy-key", true);
  db.harnesses.insert({ id: "agy-ent", kind: "antigravity", label: "Antigravity enterprise", home: ENT_HOME, env: { AGY_ADC_AUTH: "true" } });
  db.harnesses.setEnabled("agy-ent", true);
  // A second Google account: its own home, no key, so its default asks too.
  mkdirSync(GOOGLE2_HOME, { recursive: true });
  db.harnesses.insert({ id: "agy-google-2", kind: "antigravity", label: "Antigravity second Google", home: GOOGLE2_HOME, env: {} });
  db.harnesses.setEnabled("agy-google-2", true);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  server.stop(true);
  restoreHarnesses();
  mods.db.db.run(`DELETE FROM harnesses WHERE id IN ('agy-key', 'agy-ent', 'agy-google-2')`);
  if (savedDriver !== undefined) process.env.AGETOR_ANTIGRAVITY_DRIVER = savedDriver;
  if (savedBin === undefined) delete process.env.AGETOR_ANTIGRAVITY_BIN;
  else process.env.AGETOR_ANTIGRAVITY_BIN = savedBin;
  if (savedPort === undefined) delete process.env.AGETOR_API_PORT;
  else process.env.AGETOR_API_PORT = savedPort;
  restorePins();
  rmTestDataDir(DATA_DIR);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token drives a Google-account Antigravity harness", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /tasks by agent and by agent profile (padded ids included)", async () => {
    const base = { title: "t", prompt: "p", isolation: "none", workdir: tmpdir() };
    const byAgent = await call(cli, "POST", "/tasks", { ...base, agent: "antigravity" });
    expect(byAgent.status).toBe(200);
    expect(mods.db.tasks.get(byAgent.json.id)!.agent).toBe("antigravity");

    const p = insertProfile("agy-google-profile", "antigravity");
    for (const id of [p.id, ` ${p.id}`, `\t${p.id}\n`]) {
      const byProfile = await call(cli, "POST", "/tasks", { ...base, agentProfileId: id });
      expect(byProfile.status).toBe(200);
      expect(mods.db.tasks.get(byProfile.json.id)!.agent).toBe("antigravity");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("create, start, answer a permission card and send a follow-up: each turn runs on the stub", async () => {
    const created = await call(cli, "POST", "/tasks", {
      title: "agy cli flow", prompt: "__stub_permission__ go", agent: "antigravity", isolation: "none", workdir: freshDir("flow"),
    });
    expect(created.status).toBe(200);
    const taskId = created.json.id as string;

    const started = await call(cli, "POST", `/tasks/${taskId}/start`);
    expect(started.status).toBe(200);
    const runId = started.json.runId as string;

    const card = await waitFor(
      () => mods.interactions.listPendingForTask(taskId).find((r) => mods.interactions.findFxPermissionById(r.id) !== null),
      "the permission card",
    );
    const answered = await call(cli, "POST", `/fx-permissions/${card.id}/answer`, { optionId: "allow_once" });
    expect(answered.status).toBe(200);
    expect(answered.json.ok).toBe(true);
    expect(mods.interactions.findFxPermissionById(card.id)).toBeNull();
    await expectStubTurn(runId);

    const sent = await call(cli, "POST", `/runs/${runId}/input`, { line: "and again" });
    expect(sent.status).toBe(200);
    expect(sent.json.delivered).toBe(true);
    expect(sent.json.runId).not.toBe(runId);
    await expectStubTurn(sent.json.runId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /tasks/:id/start on a never-run task bound to a profile that now sits on Google Antigravity runs there", async () => {
    // The row still says `codex`; the live profile says Antigravity, and the
    // start copies that down before it spawns.
    const p = insertProfile("agy-moved-profile", "antigravity");
    insertTask("agy-bound-never-run", "codex", { agentProfileId: p.id, workdir: freshDir("bound") });
    const started = await call(cli, "POST", "/tasks/agy-bound-never-run/start");
    expect(started.status).toBe(200);
    expect(mods.db.runs.get(started.json.runId)!.agent).toBe("antigravity");
    await expectStubTurn(started.json.runId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /ask-questions/:id/answer", async () => {
    insertTask("agy-ask", "antigravity");
    mods.db.runs.insert({
      id: "agy-ask-run", taskId: "agy-ask", agent: "antigravity", status: "succeeded", startedAt: 1, endedAt: 2, exitCode: 0,
      tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
      antigravitySessionId: "stub-1",
    });
    const field = { key: "q1", question: "Which?", multiple: false, custom: false, options: [{ value: "a", label: "A" }] };
    const card = mods.interactions.registerOpencodeAskQuestions({
      taskId: "agy-ask", runId: "agy-ask-run", sessionId: "ses_x", formId: "form-google", fields: [field],
    });
    const byCli = await call(cli, "POST", `/ask-questions/${card.id}/answer`, { skip: true });
    expect(byCli.status).toBe(200);
    expect(byCli.json.ok).toBe(true);
    expect(await card.answer).toEqual({ outcome: "skipped" });

    // The card is gone now: a second Skip is not an invalid request.
    const late = await call(cli, "POST", `/ask-questions/${card.id}/answer`, { skip: true });
    expect(late.status).toBe(200);
    expect(late.json.ok).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("agent profiles: create, move onto it with PATCH, and duplicate", async () => {
    const created = await call(cli, "POST", "/agent-profiles", {
      name: "agy-cli-profile", harness: "antigravity", model: "gemini-4-neon", instructions: "",
    });
    expect(created.status).toBe(200);
    expect(created.json.harness).toBe("antigravity");

    const codex = await call(cli, "POST", "/agent-profiles", { name: "cli-move-me", harness: "codex", model: "gpt-5.2", instructions: "" });
    expect(codex.status).toBe(200);
    const moved = await call(cli, "PATCH", `/agent-profiles/${codex.json.id}`, { harness: "antigravity", model: "gemini-4-neon" });
    expect(moved.status).toBe(200);
    expect(moved.json.harness).toBe("antigravity");

    const copy = await call(cli, "POST", `/agent-profiles/${codex.json.id}/duplicate`, { name: "agy-copy" });
    expect(copy.status).toBe(201);
    expect(copy.json.profile.harness).toBe("antigravity");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id moves a task onto it", async () => {
    insertTask("patch-target", "codex");
    const moved = await call(cli, "PATCH", "/tasks/patch-target", { agent: "antigravity" });
    expect(moved.status).toBe(200);
    expect(mods.db.tasks.get("patch-target")!.agent).toBe("antigravity");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /bundle/import of a pipeline whose step runs on it, with no warning about the account", async () => {
    const { newStep } = await import("../shared/pipeline.ts");
    const profile = insertProfile("bundle-agy-google", "antigravity");
    const step = newStep({ name: "A", agentProfileId: profile.id, instructions: "Do A." } as Parameters<typeof newStep>[0]);
    const pipeline = mods.db.pipelines.insert({
      name: "bundle-agy-pipeline", graph: { steps: [step], edges: [], startStepId: step.id }, maxSteps: 25,
    });
    const exported = await call(cli, "POST", "/bundle/export", { pipelineIds: [pipeline.id] });
    expect(exported.status).toBe(200);
    const text = exported.json.text as string;

    const preview = await call(cli, "POST", "/bundle/import/preview", { text });
    expect(preview.status).toBe(200);
    expect(preview.json.agents.map((a: { harnessId: string }) => a.harnessId)).toEqual(["antigravity"]);
    expect(preview.json.warnings.map((w: { code: string }) => w.code).filter((c: string) => c.includes("antigravity"))).toEqual([]);

    const imported = await call(cli, "POST", "/bundle/import", { text });
    expect(imported.status).toBe(201);
    expect(imported.json.agents.map((a: { harness: string }) => a.harness)).toEqual(["antigravity"]);
    expect(imported.json.pipelines).toHaveLength(1);

    // A file for an account this machine doesn't have falls back to the
    // built-in row, and that binding imports too.
    const renamed = JSON.parse(text);
    renamed.agents[0].harness.id = "agy-not-here";
    const fallback = await call(cli, "POST", "/bundle/import", { text: JSON.stringify(renamed) });
    expect(fallback.status).toBe(201);
    expect(fallback.json.agents.map((a: { harness: string }) => a.harness)).toEqual(["antigravity"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /projects/clone with the explainer on it creates and starts the explainer task", async () => {
    const source = freshDir("clone-source");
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
      const cloned = await call(cli, "POST", "/projects/clone", {
        url: "someowner/agy-cli-clone", dest: path.join(DATA_DIR, "clone-cli"), eli5: true, agent: "antigravity",
      });
      expect(cloned.status).toBe(200);
      expect(readFileSync(path.join(DATA_DIR, "clone-cli", "README.md"), "utf8")).toContain("fixture");
      expect(cloned.json.eli5Error).toBeNull();
      expect(cloned.json.eli5TaskId).toBeTruthy();
      const task = mods.db.tasks.get(cloned.json.eli5TaskId)!;
      expect(task.agent).toBe("antigravity");
      await expectStubTurn(mods.db.runs.listForTask(task.id)[0]!.id);
    } finally {
      if (savedOverride === undefined) delete process.env.AGETOR_CLONE_SOURCE_OVERRIDE;
      else process.env.AGETOR_CLONE_SOURCE_OVERRIDE = savedOverride;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pipeline whose step runs on it: start runs the step to done, and restart runs it again", async () => {
    const { newStep } = await import("../shared/pipeline.ts");
    const profile = insertProfile("agy-pipeline-step", "antigravity");
    const step = newStep({
      name: "A", agentProfileId: profile.id, instructions: "Do A. __stub_handoff__",
    } as Parameters<typeof newStep>[0]);
    const pipeline = mods.db.pipelines.insert({
      name: "agy-pipeline-http", graph: { steps: [step], edges: [], startStepId: step.id }, maxSteps: 25,
    });
    const parent = await call(cli, "POST", "/tasks", {
      title: "agy pipeline", prompt: "goal", workdir: freshDir("pipeline"), isolation: "none", pipelineId: pipeline.id,
    });
    expect(parent.status).toBe(200);
    const parentId = parent.json.id as string;
    const done = () =>
      waitFor(() => {
        const t = mods.db.tasks.get(parentId);
        const busy = mods.db.tasks.stepsForParent(parentId).some((s) => s.column === "running");
        return t?.pipelineRun?.status === "done" && !busy ? t : null;
      }, "the pipeline to finish");
    const stepRuns = () =>
      mods.db.tasks.stepsForParent(parentId).flatMap((s) => mods.db.runs.listForTask(s.id).map((r) => ({ ...r, step: s })));

    const started = await call(cli, "POST", `/tasks/${parentId}/start`);
    expect(started.status).toBe(200);
    await done();
    expect(stepRuns().map((r) => [r.agent, r.status])).toEqual([["antigravity", "succeeded"]]);
    const firstStepId = stepRuns()[0]!.step.id;

    const restarted = await call(cli, "POST", `/tasks/${parentId}/pipeline/restart`);
    expect(restarted.status).toBe(200);
    await waitFor(
      () => stepRuns().find((r) => r.step.id !== firstStepId && r.status === "succeeded"),
      "the restarted step to succeed",
    );
    await done();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("every mode and model is accepted on every sign-in class", () => {
  const WRITES = [{ mode: "auto" }, { mode: "yolo" }, { model: "claude-opus-5-5" }] as const;

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST and PATCH /tasks", async () => {
    for (const agent of CLASSES) {
      for (const token of [cli, master]) {
        const base = { title: "t", prompt: "p", agent, isolation: "none", workdir: tmpdir() };
        for (const write of WRITES) {
          const created = await call(token, "POST", "/tasks", { ...base, ...write });
          expect({ agent, write, status: created.status }).toEqual({ agent, write, status: 200 });
          const plain = await call(token, "POST", "/tasks", base);
          const patched = await call(token, "PATCH", `/tasks/${plain.json.id}`, write);
          expect({ agent, write, status: patched.status }).toEqual({ agent, write, status: 200 });
          expect(mods.db.tasks.get(plain.json.id)).toMatchObject(write);
        }
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST, PATCH and duplicate /agent-profiles", async () => {
    let n = 0;
    for (const harness of CLASSES) {
      for (const write of WRITES) {
        n += 1;
        const body = { name: `agy-write-${n}`, harness, model: "gemini-4-neon", instructions: "", ...write };
        const created = await call(cli, "POST", "/agent-profiles", body);
        expect({ harness, write, status: created.status }).toEqual({ harness, write, status: 200 });
        expect(created.json).toMatchObject(write);
        const plain = await call(cli, "POST", "/agent-profiles", { name: `agy-plain-${n}`, harness, model: "gemini-4-neon", instructions: "" });
        const patched = await call(cli, "PATCH", `/agent-profiles/${plain.json.id}`, write);
        expect({ harness, write, status: patched.status }).toEqual({ harness, write, status: 200 });
        expect(patched.json).toMatchObject(write);
        const copy = await call(cli, "POST", `/agent-profiles/${created.json.id}/duplicate`, { name: `agy-write-copy-${n}` });
        expect(copy.status).toBe(201);
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Google-account task on Auto with a non-Gemini model starts and runs", async () => {
    // The stub offers this non-Gemini id as is (effort is part of the id).
    insertTask("agy-auto-claude", "antigravity", {
      mode: "auto", model: "claude-opus-5-5-high", workdir: freshDir("auto-claude"),
    });
    const started = await call(cli, "POST", "/tasks/agy-auto-claude/start");
    expect(started.status).toBe(200);
    await expectStubTurn(started.json.runId);
  });
});

// A key account's default is `yolo`; a Google account's asks. A move that names
// no mode never carries the first onto the second, and never raises one.
describe.skipIf(AGETOR_WINDOWS_SKIP)("a move between accounts never carries a default `yolo` onto a Google account", () => {
  let n = 0;

  /** `PATCH /tasks/:id` of a task on `from`; the mode the reply and the row hold. */
  async function moveTask(from: string, mode: string | null, body: Record<string, unknown>): Promise<string | null> {
    const id = `move-task-${++n}`;
    insertTask(id, from, { mode });
    const res = await call(cli, "PATCH", `/tasks/${id}`, body);
    expect([res.status, res.status === 200 ? null : res.json]).toEqual([200, null]);
    // The reply already holds it: nothing is left to a write after the response,
    // so a Run sent right after the PATCH reads the same mode.
    expect(mods.db.tasks.get(id)!.mode).toBe(res.json.mode);
    return res.json.mode;
  }

  async function profileOn(harness: string, mode: string | null): Promise<string> {
    const res = await call(cli, "POST", "/agent-profiles", {
      name: `move-profile-${++n}`, harness, model: "gemini-4-neon", instructions: "", ...(mode ? { mode } : {}),
    });
    expect(res.status).toBe(200);
    expect(res.json.mode).toBe(mode);
    return res.json.id;
  }

  const CASES: [from: string, to: string, mode: string | null, expected: string | null][] = [
    ["agy-key", "antigravity", "yolo", "auto"],
    ["agy-ent", "antigravity", "yolo", "auto"],
    // A mode that is not the old account's default is the user's pick.
    ["agy-key", "antigravity", "ask", "ask"],
    ["agy-key", "antigravity", "plan", "plan"],
    // No move raises to `yolo`.
    ["antigravity", "agy-key", "auto", "auto"],
    // A Google account's hand-picked `yolo` was never a default there.
    ["antigravity", "agy-key", "yolo", "yolo"],
    ["agy-key", "agy-ent", "yolo", "yolo"],
    // Unset stays unset and resolves per account at spawn.
    ["agy-key", "antigravity", null, null],
    // Every Google account asks by default, not only the built-in row; and a
    // `yolo` set on one Google account was a pick, so it follows to another.
    ["agy-key", "agy-google-2", "yolo", "auto"],
    ["antigravity", "agy-google-2", "yolo", "yolo"],
  ];
  // An Agent changes kind with no reset of its own: fx's default `yolo` is
  // tightened like a key account's, and stays where the destination's default
  // is `yolo` too.
  const PROFILE_CASES: typeof CASES = [
    ["fx", "antigravity", "yolo", "auto"],
    ["fx", "agy-google-2", "yolo", "auto"],
    ["fx", "agy-key", "yolo", "yolo"],
  ];

  test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id", async () => {
    for (const [from, to, mode, expected] of CASES) {
      expect({ from, to, mode, got: await moveTask(from, mode, { agent: to }) }).toEqual({ from, to, mode, got: expected });
    }
    // A mode named in the body wins, a resend of the stored `yolo` included.
    expect(await moveTask("agy-key", "yolo", { agent: "antigravity", mode: "yolo" })).toBe("yolo");
    expect(await moveTask("agy-key", "yolo", { agent: "antigravity", mode: "plan" })).toBe("plan");
    // No move, no change.
    expect(await moveTask("agy-key", "yolo", { title: "renamed" })).toBe("yolo");
  });

  // From another kind no pick carries over, and the reply already says so.
  test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id from another agent kind writes the destination account's defaults, keeping what the body names", async () => {
    expect(await moveTask("claude-code", null, { agent: "agy-key" })).toBe("yolo");
    expect(await moveTask("claude-code", "plan", { agent: "agy-ent" })).toBe("yolo");
    expect(await moveTask("fx", "yolo", { agent: "antigravity" })).toBe("auto");
    expect(await moveTask("claude-code", "plan", { agent: "agy-key", mode: "askAll" })).toBe("askAll");

    insertTask("move-task-model", "claude-code", { model: "sonnet-4.6", effort: "high" });
    const named = await call(cli, "PATCH", "/tasks/move-task-model", { agent: "agy-key", model: "gemini-4-neon" });
    expect([named.status, named.json.model, named.json.effort, named.json.mode]).toEqual([200, "gemini-4-neon", null, "yolo"]);
    // Nothing is left for the reconcile after the response to undo.
    await (await import("./orchestrator.ts")).__testing.reconcilesSettledForTest();
    expect(mods.db.tasks.get("move-task-model")!.model).toBe("gemini-4-neon");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /agent-profiles/:id", async () => {
    for (const [from, to, mode, expected] of [...CASES, ...PROFILE_CASES]) {
      const id = await profileOn(from, mode);
      const res = await call(cli, "PATCH", `/agent-profiles/${id}`, { harness: to });
      expect({ from, to, mode, status: res.status, got: res.json.mode }).toEqual({ from, to, mode, status: 200, got: expected });
      expect(mods.db.agentProfiles.get(id)!.mode).toBe(expected);
    }
    const kept = await profileOn("agy-key", "yolo");
    expect((await call(cli, "PATCH", `/agent-profiles/${kept}`, { harness: "antigravity", mode: "yolo" })).json.mode).toBe("yolo");
    const renamed = await profileOn("agy-key", "yolo");
    expect((await call(cli, "PATCH", `/agent-profiles/${renamed}`, { name: `move-renamed-${n}` })).json.mode).toBe("yolo");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /agent-profiles/:id/duplicate", async () => {
    const source = await profileOn("agy-key", "yolo");
    const copy = async (body: Record<string, unknown>): Promise<string | null> => {
      const res = await call(cli, "POST", `/agent-profiles/${source}/duplicate`, { name: `move-copy-${++n}`, ...body });
      expect(res.status).toBe(201);
      return res.json.profile.mode;
    };
    expect(await copy({ harness: "antigravity" })).toBe("auto");
    expect(await copy({ harness: "antigravity", mode: "yolo" })).toBe("yolo");
    expect(await copy({ harness: "agy-ent" })).toBe("yolo");
    expect(await copy({})).toBe("yolo");
    expect(mods.db.agentProfiles.get(source)!.mode).toBe("yolo");
  });

  // The copy follows the PATCH rule on every row, and leaves its source alone.
  test.skipIf(AGETOR_WINDOWS_SKIP)("POST /agent-profiles/:id/duplicate onto another account, row by row", async () => {
    for (const [from, to, mode, expected] of [...CASES, ...PROFILE_CASES]) {
      const source = await profileOn(from, mode);
      const res = await call(cli, "POST", `/agent-profiles/${source}/duplicate`, { name: `move-copy-${++n}`, harness: to });
      expect({ from, to, mode, status: res.status, got: res.json.profile?.mode }).toEqual({ from, to, mode, status: 201, got: expected });
      expect(mods.db.agentProfiles.get(res.json.profile.id)!.mode).toBe(expected);
      expect(mods.db.agentProfiles.get(source)!.mode).toBe(mode);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("what the CLI token still can't do: the secrets rules", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("GET /harnesses: the CLI sees every env value redacted with the keys kept; the app sees values; Antigravity rows carry the class", async () => {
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
  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI's own POST and PATCH /harnesses replies carry redacted env values (config edit and toggle alike); the app's carry values", async () => {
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI may add an Antigravity account that stays on a Google account (the refusal is about the class, not the kind)", async () => {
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("a PATCH whose env value is the redacted placeholder is a 400", async () => {
    const r = await call(master, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: "••••" } });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("redacted-env");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token can't add or edit an Antigravity account into a key class (desktop-only)", async () => {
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
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token never writes a key on an Antigravity account, even where the class stays the same", async () => {
    const refused = (r: { status: number; json: any }) => expect([r.status, r.json?.code]).toEqual([403, "desktop-only"]);
    const keyEnv = () => mods.db.harnesses.get("agy-key")!.env;
    const before = keyEnv();
    const secret = before.GEMINI_API_KEY!;
    // Another key of the same class, and a second key variable beside it.
    refused(await call(cli, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: "k2" } }));
    refused(await call(cli, "PATCH", "/harnesses/agy-key", { env: { GEMINI_API_KEY: secret, GOOGLE_API_KEY: "g" } }));
    expect(keyEnv()).toEqual(before);

    // On a Google account neither key variable decides the class by itself.
    const home = path.join(DATA_DIR, "key-write-home");
    mkdirSync(home, { recursive: true });
    refused(await call(cli, "POST", "/harnesses", { id: "agy-key-write", kind: "antigravity", label: "g", home, env: { GOOGLE_API_KEY: "g" } }));
    refused(await call(cli, "POST", "/harnesses", { id: "agy-key-write", kind: "antigravity", label: "g", env: { GEMINI_API_KEY: "k" } }));
    expect(mods.db.harnesses.get("agy-key-write")).toBeNull();
    expect((await call(cli, "POST", "/harnesses", { id: "agy-key-write", kind: "antigravity", label: "g", home, env: {} })).status).toBe(200);
    try {
      refused(await call(cli, "PATCH", "/harnesses/agy-key-write", { env: { GOOGLE_API_KEY: "g" } }));
      expect(mods.db.harnesses.get("agy-key-write")!.env).toEqual({});
      // The app writes it; the CLI may then keep it, edit around it and remove it.
      expect((await call(master, "PATCH", "/harnesses/agy-key-write", { env: { GOOGLE_API_KEY: "g" } })).status).toBe(200);
      refused(await call(cli, "PATCH", "/harnesses/agy-key-write", { env: { GOOGLE_API_KEY: "g2" } }));
      expect((await call(cli, "PATCH", "/harnesses/agy-key-write", { env: { GOOGLE_API_KEY: "g", FOO: "1" } })).status).toBe(200);
      expect(mods.db.harnesses.get("agy-key-write")!.env).toEqual({ GOOGLE_API_KEY: "g", FOO: "1" });
      expect((await call(cli, "PATCH", "/harnesses/agy-key-write", { env: { FOO: "2" } })).status).toBe(200);
      expect(mods.db.harnesses.get("agy-key-write")!.env).toEqual({ FOO: "2" });
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-key-write'`);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token never sets an ADC variable on an Antigravity account that has no home of its own", async () => {
    const refused = (r: { status: number; json: any }) => expect([r.status, r.json?.code]).toEqual([403, "desktop-only"]);
    // With no `home` the class stays `google-account`, yet `agy` gets the env.
    for (const env of [{ AGY_ADC_AUTH: "true" }, { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json" }]) {
      refused(await call(cli, "POST", "/harnesses", { id: "agy-adc", kind: "antigravity", label: "adc", env }));
    }
    expect(mods.db.harnesses.get("agy-adc")).toBeNull();
    expect((await call(cli, "POST", "/harnesses", { id: "agy-adc", kind: "antigravity", label: "adc", env: {} })).status).toBe(200);
    try {
      refused(await call(cli, "PATCH", "/harnesses/agy-adc", { env: { AGY_ADC_AUTH: "true" } }));
      refused(await call(cli, "PATCH", "/harnesses/agy-adc", { env: { GOOGLE_APPLICATION_CREDENTIALS: "/tmp/sa.json" } }));
      expect(mods.db.harnesses.get("agy-adc")!.env).toEqual({});
      // The app sets it; the CLI may then edit around it and remove it.
      expect((await call(master, "PATCH", "/harnesses/agy-adc", { env: { AGY_ADC_AUTH: "true" } })).status).toBe(200);
      expect((await call(cli, "PATCH", "/harnesses/agy-adc", { env: { AGY_ADC_AUTH: "true", FOO: "1" } })).status).toBe(200);
      expect((await call(cli, "PATCH", "/harnesses/agy-adc", { env: { FOO: "2" } })).status).toBe(200);
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-adc'`);
    }
  });

  // Each of these picks which credential a turn spends without writing one.
  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token never points a credential-holding Antigravity account somewhere else", async () => {
    const home = path.join(DATA_DIR, "repoint-home");
    const other = path.join(DATA_DIR, "repoint-other");
    mkdirSync(home, { recursive: true });
    mkdirSync(other, { recursive: true });
    const env = { AGY_ADC_AUTH: "true", GOOGLE_APPLICATION_CREDENTIALS: path.join(home, "sa.json") };
    mods.db.harnesses.insert({ id: "agy-repoint", kind: "antigravity", label: "r", home, env });
    try {
      const changes: Record<string, unknown>[] = [
        { home: other },
        { env: { ...env, CLOUDSDK_CONFIG: other } },
        { env: { ...env, HOME: other } },
        { env: { ...env, XDG_CONFIG_HOME: other } },
        // The lookup would fall to whatever the home holds.
        { env: { AGY_ADC_AUTH: "true" } },
      ];
      for (const body of changes) {
        const r = await call(cli, "PATCH", "/harnesses/agy-repoint", body);
        expect({ body, got: [r.status, r.json?.code] }).toEqual({ body, got: [403, "desktop-only"] });
      }
      expect(mods.db.harnesses.get("agy-repoint")!.env).toEqual(env);
      expect(mods.db.harnesses.get("agy-repoint")!.home).toBe(home);
      // Anything else stays editable, and the app may repoint it.
      expect((await call(cli, "PATCH", "/harnesses/agy-repoint", { label: "r2", env: { ...env, FOO: "1" } })).status).toBe(200);
      expect((await call(master, "PATCH", "/harnesses/agy-repoint", { home: other })).status).toBe(200);
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-repoint'`);
    }
  });

  // The repoint rule is about an account that holds a credential: one that
  // holds none has nothing to point elsewhere, so its home and the location
  // variables stay the CLI's to edit.
  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token may repoint the home of an Antigravity account that holds no credential", async () => {
    const home = path.join(DATA_DIR, "plain-home");
    const other = path.join(DATA_DIR, "plain-other");
    mkdirSync(home, { recursive: true });
    mkdirSync(other, { recursive: true });
    mods.db.harnesses.insert({ id: "agy-plain", kind: "antigravity", label: "p", home, env: { FOO: "1" } });
    try {
      const changes: Record<string, unknown>[] = [
        { home: other },
        { env: { FOO: "1", CLOUDSDK_CONFIG: other } },
        { env: { FOO: "1", HOME: other } },
        { env: { FOO: "1", XDG_CONFIG_HOME: other } },
      ];
      for (const body of changes) {
        const r = await call(cli, "PATCH", "/harnesses/agy-plain", body);
        expect({ body, status: r.status, signIn: r.json?.antigravitySignIn }).toEqual({ body, status: 200, signIn: "google-account" });
      }
      expect(mods.db.harnesses.get("agy-plain")).toMatchObject({ home: other, env: { FOO: "1", XDG_CONFIG_HOME: other } });
    } finally {
      mods.db.db.run(`DELETE FROM harnesses WHERE id = 'agy-plain'`);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("GET /harnesses/:id/shell-env: CLI refused for an Antigravity harness holding a key; other harnesses unchanged", async () => {
    const denied = await call(cli, "GET", "/harnesses/agy-key/shell-env");
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("desktop-only");
    expect((await call(master, "GET", "/harnesses/agy-key/shell-env")).status).toBe(200);
    expect((await call(cli, "GET", "/harnesses/antigravity/shell-env")).status).toBe(200);
    expect((await call(cli, "GET", "/harnesses/codex/shell-env")).status).toBe(200);
  });

  // `agetor harness shell` turns exactly this error (status 403, code
  // desktop-only) into its "open its terminal from Settings" message; the
  // command itself needs a TTY, so the call it makes is driven here.
  test.skipIf(AGETOR_WINDOWS_SKIP)("agetor harness shell's client call on a key harness is a 403 desktop-only that carries no key", async () => {
    const { AgetorClient, ApiError } = await import("../cli/api-client.ts");
    const client = new AgetorClient({ port: PORT, token: cli });
    const refused = await client.harnessShellEnv("agy-key").then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ApiError);
    const err = refused as InstanceType<typeof ApiError>;
    expect(err.status).toBe(403);
    expect(err.code).toBe("desktop-only");
    const secret = mods.db.harnesses.get("agy-key")!.env.GEMINI_API_KEY!;
    expect(secret.length).toBeGreaterThan(0);
    expect(JSON.stringify(err.body)).not.toContain(secret);
    // The same call on the Google-account row, which holds no key, answers.
    expect((await client.harnessShellEnv("antigravity")).env).toBeDefined();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("no caller-based Antigravity refusal exists (source scan)", () => {
  // Spelled in pieces so a repository-wide search for the retired names stays
  // empty.
  const RETIRED = [["antigravityCli", "Refusal"], ["personOnly", "Refusal"], ["antigravity", "-person-only"]].map((p) => p.join(""));

  test.skipIf(AGETOR_WINDOWS_SKIP)("no handler in server.ts, and no other source file, references the retired refusal", () => {
    const root = path.resolve(import.meta.dir, "..");
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(
      (f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f),
    );
    expect(files).toContain(path.join("bun", "server.ts"));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.flatMap((f) => {
      const src = readFileSync(path.join(root, f), "utf8");
      return RETIRED.filter((name) => src.includes(name)).map((name) => `${f}: ${name}`);
    });
    expect(offenders).toEqual([]);
  });
});
