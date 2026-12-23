// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts opens on import (the driver rewrites tool rows through db-async), so
// the data dir exists before any import that touches it.
const dataRoot = mkdtempSync(path.join(tmpdir(), "agt-agy-acp-data-"));
process.env.AGETOR_DATA_DIR = dataRoot;

const { rmTestDataDir, snapshotTestEnv } = await import("./test-data-dir.ts");
// The `spawnAgent` case runs the stub on a real agent host: HOME and the other agents' folders are this file's own (S40).
const restorePins = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
if (!AGETOR_WINDOWS_SKIP) {
  process.env.HOME = path.join(dataRoot, "pinned-home");
  process.env.CLAUDE_CONFIG_DIR = path.join(dataRoot, "pinned-claude");
  process.env.CODEX_HOME = path.join(dataRoot, "pinned-codex");
  for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]) mkdirSync(d, { recursive: true });
}
const acp = await import("./antigravity-acp.ts");
const interactions = await import("./interactions.ts");
const { AGY_INTERNAL_FLAGS } = await import("../shared/antigravity-gate.ts");
const { parseHandoff } = await import("../shared/pipeline.ts");
const { FX_USAGE_STATUS_PREFIX } = await import("../shared/types.ts");

const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const work = mkdtempSync(path.join(tmpdir(), "agt-agy-acp-work-"));
const wrapper = path.join(work, process.platform === "win32" ? "agy.cmd" : "agy");
writeFileSync(
  wrapper,
  process.platform === "win32"
    ? `@echo off\r\n"${process.execPath}" "${STUB}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`,
);
if (process.platform !== "win32") chmodSync(wrapper, 0o755);

const restoreGrace = acp.__testing.setGraceMs(150, 150);
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  restoreGrace();
  restorePins();
  rmSync(work, { recursive: true, force: true });
  rmTestDataDir(dataRoot);
});

type Chunk = { stream: string; data: string; uuid?: string };
let seq = 0;

function stubLog(): { path: string; calls: () => Array<{ method: string; params: any }> } {
  const p = path.join(work, `log-${seq++}.jsonl`);
  return {
    path: p,
    calls: () =>
      existsSync(p)
        ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [],
  };
}

interface TurnOpts {
  scenario?: string;
  prompt?: string;
  mode?: string;
  acpMode?: "default" | "accept-edits" | "plan" | "auto" | null;
  cls?: "google-account" | "api-key" | "enterprise";
  modelId?: string;
  baseModel?: string;
  effort?: string | null;
  resume?: string;
  env?: Record<string, string>;
  argv?: string[];
  /** The driver's optional launch hooks and flags. */
  extra?: Partial<import("./antigravity-acp.ts").AntigravityAcpLaunch>;
}

function launch(o: TurnOpts = {}) {
  const log = stubLog();
  const chunks: Chunk[] = [];
  const sessionIds: string[] = [];
  const taskId = `t-${seq++}`;
  const runId = `r-${seq++}`;
  const agent = acp.spawnAntigravityViaAcp({
    taskId,
    runId,
    argv: o.argv ?? [wrapper, "acp"],
    env: { AGY_STUB_LOG: log.path, AGY_STUB_SCENARIO: o.scenario ?? "", ...(o.env ?? {}) },
    cwd: work,
    promptText: o.prompt ?? "hello",
    mode: o.mode ?? "ask",
    acpMode: o.acpMode === undefined ? "accept-edits" : o.acpMode,
    signInClass: o.cls ?? "google-account",
    modelId: o.modelId ?? "gemini-4-neon-high",
    baseModel: o.baseModel ?? "gemini-4-neon",
    effort: o.effort === undefined ? "high" : o.effort,
    ...(o.resume ? { resumeSessionId: o.resume } : {}),
    onChunk: (stream, data, uuid) => chunks.push({ stream, data, ...(uuid ? { uuid } : {}) }),
    onSessionId: (id) => sessionIds.push(id),
    ...o.extra,
  });
  return { agent, chunks, sessionIds, log, taskId, runId };
}

async function runTurn(o: TurnOpts = {}) {
  const r = launch(o);
  const code = await r.agent.done;
  return { ...r, code, methods: r.log.calls().map((c) => c.method) };
}

const text = (chunks: Chunk[], stream: string) => chunks.filter((c) => c.stream === stream).map((c) => c.data);

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("handshake order and capabilities (C1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("initialize (no elicitation without a question handler) → session/new → set_mode → set_model → prompt, then exit 0", async () => {
    const r = await runTurn();
    expect(r.code).toBe(0);
    expect(r.methods).toEqual(["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]);
    const init = r.log.calls()[0]!.params;
    expect(init.clientInfo.name).toBe("agetor");
    expect(init.clientInfo.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(JSON.stringify(init.clientCapabilities)).not.toContain("elicitation");
    expect(init.clientCapabilities.terminal).toBe(false);
    const calls = r.log.calls();
    expect(calls[2]!.params.modeId).toBe("accept-edits");
    expect(calls[3]!.params.modelId).toBe("gemini-4-neon-high");
    expect(calls[4]!.params.prompt).toEqual([{ type: "text", text: "hello" }]);
    expect(r.sessionIds).toHaveLength(1);
    expect(text(r.chunks, "assistant").join("")).toContain("Hello from the stub");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the version floor refuses an old agy before anything else", async () => {
    const r = await runTurn({ scenario: "version=1.5.10" });
    expect(r.code).toBe(1);
    expect(r.methods).toEqual(["initialize"]);
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/update agy/i);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an argv with a Google-internal flag never starts a child, bare or with a value", async () => {
    for (const flag of AGY_INTERNAL_FLAGS) {
      for (const arg of [flag, `${flag}=x`]) {
        const r = await runTurn({ argv: [wrapper, "acp", arg] });
        expect(r.code).toBe(1);
        expect(r.methods).toEqual([]);
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Google account runs a non-Gemini model the session offers", async () => {
    const r = await runTurn({ baseModel: "claude-opus-5-5", modelId: "claude-opus-5-5-high" });
    expect(r.code).toBe(0);
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("claude-opus-5-5-high");
    expect(r.methods).toContain("session/prompt");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Google account runs Auto and Full access", async () => {
    const auto = await runTurn({ mode: "auto", acpMode: "auto" });
    expect(auto.code).toBe(0);
    expect(auto.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("auto");
    const yolo = await runTurn({ mode: "yolo", acpMode: null, argv: [wrapper, "acp", "--dangerously-skip-permissions"] });
    expect(yolo.code).toBe(0);
    expect(yolo.methods).not.toContain("session/set_mode");
    expect(yolo.methods).toContain("session/prompt");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("sign-in (C5)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("Google account: no authenticate call; an auth-shaped session/new error gives the sign-in hint and no prompt", async () => {
    const ok = await runTurn();
    expect(ok.methods).not.toContain("authenticate");
    const r = await runTurn({ scenario: "unauth" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("authenticate");
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toContain("agy acp --login");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an API-key or Enterprise account that is rejected is never told to run `agy acp --login`", async () => {
    const key = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, scenario: "unauth", env: { GEMINI_API_KEY: "k-1" } });
    expect(key.code).toBe(1);
    const keyErr = text(key.chunks, "stderr").join("\n");
    expect(keyErr).toContain("GEMINI_API_KEY");
    expect(keyErr).not.toContain("--login");
    const ent = await runTurn({ cls: "enterprise", mode: "yolo", acpMode: null, scenario: "unauth" });
    expect(ent.code).toBe(1);
    const entErr = text(ent.chunks, "stderr").join("\n");
    expect(entErr).toContain("Enterprise");
    expect(entErr).not.toContain("--login");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("api-key: authenticate gemini-api-key before session/new; never oauth-personal", async () => {
    const r = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, env: { GEMINI_API_KEY: "k-1" } });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "authenticate", "session/new"]);
    const auth = r.log.calls().filter((c) => c.method === "authenticate");
    expect(auth.map((a) => a.params.methodId)).toEqual(["gemini-api-key"]);
    expect(r.methods).not.toContain("session/set_mode");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("api-key without a key fails before session/new", async () => {
    const r = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, env: { GEMINI_API_KEY: "  " } });
    expect(r.code).toBe(1);
    expect(r.methods).toEqual(["initialize"]);
    expect(text(r.chunks, "stderr").join("\n")).toContain("GEMINI_API_KEY");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("api-key with gemini-api-key absent from authMethods, or an authenticate error, fails before session/new", async () => {
    const a = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, scenario: "no-auth-methods", env: { GEMINI_API_KEY: "k" } });
    expect(a.code).toBe(1);
    expect(a.methods).toEqual(["initialize"]);
    const b = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, scenario: "auth-fail", env: { GEMINI_API_KEY: "k" } });
    expect(b.code).toBe(1);
    expect(b.methods).toEqual(["initialize", "authenticate"]);
    expect(b.methods).not.toContain("session/new");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("enterprise authenticates with agent-platform", async () => {
    const r = await runTurn({ cls: "enterprise", mode: "yolo", acpMode: null, env: { AGY_ADC_AUTH: "true" } });
    expect(r.code).toBe(0);
    const auth = r.log.calls().filter((c) => c.method === "authenticate");
    expect(auth.map((a) => a.params.methodId)).toEqual(["agent-platform"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("session continuity", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a stored id resumes with session/resume (no load, no new)", async () => {
    const r = await runTurn({ resume: "stub-old-1" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "session/resume", "session/set_mode"]);
    expect(r.methods).not.toContain("session/new");
    expect(r.sessionIds).toEqual(["stub-old-1"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("resume failing falls to session/load and drops the replayed transcript", async () => {
    const r = await runTurn({ resume: "stub-old-2", scenario: "no-resume" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "session/resume", "session/load"]);
    expect(text(r.chunks, "assistant").join("")).not.toContain("REPLAYED");
    expect(text(r.chunks, "assistant").join("")).toContain("Hello from the stub");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("resume and load both failing starts fresh with a status line", async () => {
    const r = await runTurn({ resume: "gone", scenario: "no-load" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 4)).toEqual(["initialize", "session/resume", "session/load", "session/new"]);
    expect(text(r.chunks, "status").join("\n")).toContain("previous Antigravity conversation not found");
    expect(r.sessionIds[0]).toMatch(/^stub-session-/);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a mode agy does not offer fails closed", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a mode agy doesn't list refuses before the prompt", async () => {
    const r = await runTurn({ scenario: "modes=default,plan", acpMode: "accept-edits" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(r.methods).not.toContain("session/set_mode");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Auto on a session that doesn't list it ends with the fix-it line", async () => {
    const r = await runTurn({ scenario: "modes=default,plan", mode: "auto", acpMode: "auto" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    const line = `Antigravity doesn't offer the "auto" mode (offered: default, plan); the run was not started. Pick another mode in the task settings.`;
    expect(text(r.chunks, "status")).toContain(line);
    expect(text(r.chunks, "stderr")).toContain(line);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a set_mode error refuses before the prompt", async () => {
    const r = await runTurn({ scenario: "set-mode-fail" });
    expect(r.code).toBe(1);
    expect(r.methods).toContain("session/set_mode");
    expect(r.methods).not.toContain("session/prompt");
    expect(r.methods).not.toContain("session/set_model");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("askAll and plan map to the agy mode ids", async () => {
    const a = await runTurn({ mode: "askAll", acpMode: "default" });
    expect(a.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("default");
    const b = await runTurn({ mode: "plan", acpMode: "plan" });
    expect(b.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("plan");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("model rules", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a suffixed id the session offers is set as is", async () => {
    const r = await runTurn({ modelId: "gemini-4-neon-low", effort: "low" });
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("gemini-4-neon-low");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the base id offered: set the base, then the thought-level option when present", async () => {
    const r = await runTurn({ scenario: "base-models" });
    expect(r.code).toBe(0);
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("gemini-4-neon");
    const c = await runTurn({ scenario: "config-models,models=gemini-4-neon", modelId: "gemini-4-neon-high" });
    expect(c.code).toBe(0);
    const cfg = c.log.calls().filter((x) => x.method === "session/set_config_option");
    expect(cfg.map((x) => [x.params.configId, x.params.value])).toEqual([
      ["model", "gemini-4-neon"],
      ["thought_level", "high"],
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the stub offers every entry of a `models=` list, and a flag after it still applies", async () => {
    const r = await runTurn({ scenario: "models=gemini-3.1-pro-high,gemini-4-neon-high,set-model-fail" });
    expect(r.code).toBe(1);
    // The second entry was offered (so it was requested), and the flag was read.
    expect(r.methods).toContain("session/set_model");
    expect(text(r.chunks, "stderr").join("\n")).toContain("Antigravity refused the model");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("models offered only through configOptions are set through set_config_option", async () => {
    const r = await runTurn({ scenario: "config-models,models=gemini-4-neon-high,gemini-3.1-pro-high" });
    expect(r.code).toBe(0);
    expect(r.methods).not.toContain("session/set_model");
    expect(r.log.calls().find((c) => c.method === "session/set_config_option")!.params).toMatchObject({
      configId: "model",
      value: "gemini-4-neon-high",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a model the session doesn't offer refuses with a fix-it line before the prompt", async () => {
    const r = await runTurn({ scenario: "models=gemini-3.1-pro-high" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/doesn't offer the model "gemini-4-neon-high"/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing model list: the model is still requested, and an accepted request runs", async () => {
    const r = await runTurn({ scenario: "no-models" });
    expect(r.code).toBe(0);
    expect(r.methods).toContain("session/prompt");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a model refusal with no model list to check against fails the run with a fix-it line (never a silent default)", async () => {
    const r = await runTurn({ scenario: "no-models,set-model-fail" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/didn't accept the model "gemini-4-neon-high".*offered no model list/);
    expect(text(r.chunks, "status").join("\n")).not.toMatch(/using its default/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an API-key harness runs a non-Gemini model the session offers", async () => {
    const r = await runTurn({
      cls: "api-key",
      mode: "ask",
      env: { GEMINI_API_KEY: "k" },
      baseModel: "claude-opus-5-5",
      modelId: "claude-opus-5-5-high",
    });
    expect(r.code).toBe(0);
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("claude-opus-5-5-high");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("event mapping", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("deltas and whole chunks both give one assistant row; thinking is separate; ids are <kind>:<run>:<record seq>:<index>", async () => {
    for (const scenario of ["", "deltas"]) {
      const r = await runTurn({ scenario });
      const a = r.chunks.filter((c) => c.stream === "assistant");
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toBe("Hello from the stub. You said: hello");
      const t = r.chunks.filter((c) => c.stream === "thinking");
      expect(t.map((x) => x.data)).toEqual(["thinking about it"]);
      expect(a[0]!.uuid).toMatch(new RegExp(`^assistant:${r.runId}:\\d+:0$`));
      expect(t[0]!.uuid).toMatch(new RegExp(`^thinking:${r.runId}:\\d+:0$`));
      expect(new Set([...a, ...t].map((c) => c.uuid)).size).toBe(2);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("tool_call + updates → one tool_use (rewritten in place) and one tool_result", async () => {
    const r = await runTurn({ prompt: "__stub_tool__" });
    const uses = r.chunks.filter((c) => c.stream === "tool_use");
    expect(uses.length).toBeGreaterThanOrEqual(1);
    expect(new Set(uses.map((u) => u.uuid))).toEqual(new Set([`tool_call:${r.runId}:tc-1:started`]));
    expect(JSON.parse(uses[uses.length - 1]!.data)).toMatchObject({ id: "tc-1", name: "Run ls", input: { command: "ls -la" } });
    const results = r.chunks.filter((c) => c.stream === "tool_result");
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0]!.data)).toMatchObject({ toolUseId: "tc-1", isError: false });
    expect(results[0]!.uuid).toBe(`tool_call:${r.runId}:tc-1:completed`);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a growing tool call, rewritten in place, drops its own task's cached todo rows", async () => {
    const { hasTodoRows, todoRowsEntry, forgetTodoRows } = await import("./todo-rows-cache.ts");
    const { runs } = await import("./db.ts");
    const real = runs.replaceMainEventDataByLineUuid;
    const rewritten: string[] = [];
    // An earlier test's run can still rewrite a row after it returned: only this run's rewrites are counted and stubbed.
    let mine: string | undefined;
    runs.replaceMainEventDataByLineUuid = (runId, ...rest) => {
      if (runId !== mine) return real(runId, ...rest);
      rewritten.push(runId);
      return true;
    };
    try {
      const r = launch({ prompt: "__stub_tool__" });
      mine = r.runId;
      todoRowsEntry(r.taskId);
      todoRowsEntry("agy-other-task");
      expect(await r.agent.done).toBe(0);
      const deadline = Date.now() + 4000;
      while (hasTodoRows(r.taskId) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 10));
      expect(rewritten).toEqual([r.runId]);
      expect(hasTodoRows(r.taskId)).toBe(false);
      expect(hasTodoRows("agy-other-task")).toBe(true);
    } finally {
      runs.replaceMainEventDataByLineUuid = real;
      forgetTodoRows("agy-other-task");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a plan update becomes a synthetic TodoWrite tool_use", async () => {
    const r = await runTurn({ prompt: "__stub_plan__" });
    const todo = r.chunks.filter((c) => c.stream === "tool_use").map((c) => JSON.parse(c.data)).find((d) => d.name === "TodoWrite");
    expect(todo.input.todos).toEqual([
      { content: "Read the code", status: "completed", activeForm: "Read the code" },
      { content: "Write the fix", status: "in_progress", activeForm: "Write the fix" },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("usage_update becomes one context-chip row (`used: 0` draws none); unknown updates produce nothing", async () => {
    const r = await runTurn({ prompt: "__stub_noise__" });
    expect(r.chunks.map((c) => c.stream).sort()).toEqual(["assistant", "status", "thinking"]);
    const row = r.chunks.find((c) => c.stream === "status")!;
    expect(row.data.startsWith(FX_USAGE_STATUS_PREFIX)).toBe(true);
    expect(JSON.parse(row.data.slice(FX_USAGE_STATUS_PREFIX.length))).toEqual({ used: 10, size: 1000 });
    expect(row.uuid).toMatch(new RegExp(`^status:${r.runId}:\\d+:0$`));
    // The row doesn't split the message around it.
    expect(r.chunks.filter((c) => c.stream === "assistant")).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the stub's handoff, split mid-token across chunks, lands as one assistant row naming the next step", async () => {
    const r = await runTurn({ prompt: "goal __stub_handoff__[Other]\nstep __stub_handoff__[Review the change]" });
    expect(r.code).toBe(0);
    // The stub really did split it: no single chunk holds the tag or the name.
    const pieces = r.log.calls().find((c) => c.method === "stub:handoff-chunks")!.params.pieces as string[];
    expect(pieces.length).toBeGreaterThan(10);
    expect(pieces.some((p) => p.includes("<handoff>") || p.includes("Review the change"))).toBe(false);

    const rows = text(r.chunks, "assistant");
    expect(rows).toHaveLength(1);
    // Parsed code-aware, as one segment per row: a row per chunk would break it.
    const parsed = parseHandoff(rows, { codeAware: true });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.handoff.next).toBe("Review the change");
    expect(parsed.handoff.status).toBe("done");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the stub's handoff without a name has a null next", async () => {
    for (const prompt of ["__stub_handoff__", "__stub_handoff__[]"]) {
      const r = await runTurn({ prompt });
      const parsed = parseHandoff(text(r.chunks, "assistant"), { codeAware: true });
      expect(parsed.ok && parsed.handoff.next === null).toBe(true);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("any other agent→client request is answered -32601", async () => {
    // Elicitation too, when no question handler is wired.
    const asked = await runTurn({ prompt: "__stub_elicit__" });
    expect(asked.code).toBe(0);
    expect(asked.log.calls().find((c) => c.method === "client-reply:elicitation/create")!.params.error.code).toBe(-32601);
    const r = await runTurn({ prompt: "__stub_request__" });
    expect(r.code).toBe(0);
    const reply = r.log.calls().find((c) => c.method === "client-reply:fs/read_text_file")!.params;
    expect(reply.error.code).toBe(-32601);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an update agy sends after the turn settled belongs to no turn and is never mapped", async () => {
    const r = launch({ scenario: "late-update" });
    expect(await r.agent.done).toBe(0);
    const settledAt = r.chunks.length;
    // Positive control: the stub sent its late updates, and the driver still
    // reads the child's output (its stderr line arrives after them).
    await waitFor(() => r.chunks.some((c) => c.stream === "stderr" && c.data === "late updates sent"));
    expect(r.log.calls().some((c) => c.method === "stub:late-update")).toBe(true);
    expect(r.chunks.slice(settledAt)).toEqual([{ stream: "stderr", data: "late updates sent", uuid: expect.stringMatching(new RegExp(`^stderr:${r.runId}:\\d+:0$`)) }]);
    expect(r.chunks.some((c) => c.data.includes("LATE AFTER SETTLE") || c.data.includes("777") || c.data.includes("Run late"))).toBe(false);
  });
});

// S31: a child with no host in front of it has only the driver's own pass over the joined text.
describe.skipIf(AGETOR_WINDOWS_SKIP)("a key the model quotes back in two chunks (no host)", () => {
  test("is redacted once the chunks are joined", async () => {
    const key = "AIzaSyTEST-key-0123456789abcdef";
    const r = await runTurn({ prompt: "__stub_split_key__", cls: "api-key", env: { GEMINI_API_KEY: key } });
    expect(r.code).toBe(0);
    const said = text(r.chunks, "assistant").join("");
    expect(said).toContain("the key is [redacted] and that is all");
    for (const c of r.chunks) expect(c.data).not.toContain(key);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("stop reasons and Stop", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("cancelled, refusal and max_tokens fail the run with a message", async () => {
    for (const stop of ["cancelled", "refusal", "max_tokens"]) {
      const r = await runTurn({ scenario: `stop=${stop}` });
      expect(r.code).toBe(1);
      expect(text(r.chunks, "status").concat(text(r.chunks, "stderr")).join("\n").length).toBeGreaterThan(0);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop sends session/cancel and the child is reaped", async () => {
    const r = launch({ prompt: "__stub_hang__" });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop on a child that ignores session/cancel still settles, then terminates it", async () => {
    const r = launch({ prompt: "__stub_hang__", scenario: "ignore-cancel" });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    await waitFor(() => !acp.__testing.isLive(r.taskId));
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("permission cards", () => {
  async function pendingCard(taskId: string) {
    return await waitFor(() => interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission"));
  }

  // The timers the driver itself has armed and not yet cleared or fired, told
  // apart from this file's own polling by the calling frame. A timer of any
  // length shows here the moment it is armed, so the check needs no waiting.
  function spyDriverTimers(): { live: () => number[]; restore: () => void } {
    const real = { setTimeout, clearTimeout, setInterval, clearInterval };
    const live = new Map<unknown, number>();
    const fromDriver = () => /\/antigravity-acp\.ts:\d+/.test(new Error().stack ?? "");
    const arm = (make: typeof setTimeout, once: boolean) =>
      ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
        if (!fromDriver()) return make(fn as never, ms, ...args);
        const handle: unknown = make(((...a: unknown[]) => {
          if (once) live.delete(handle);
          fn(...a);
        }) as never, ms, ...args);
        live.set(handle, Number(ms ?? 0));
        return handle;
      }) as unknown as typeof setTimeout;
    globalThis.setTimeout = arm(real.setTimeout, true);
    globalThis.setInterval = arm(real.setInterval as unknown as typeof setTimeout, false) as unknown as typeof setInterval;
    globalThis.clearTimeout = ((h: unknown) => { live.delete(h); real.clearTimeout(h as never); }) as typeof clearTimeout;
    globalThis.clearInterval = ((h: unknown) => { live.delete(h); real.clearInterval(h as never); }) as typeof clearInterval;
    return {
      live: () => [...live.values()],
      restore: () => Object.assign(globalThis, real),
    };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a request becomes an Antigravity card; Allow continues the turn with the offered option id", async () => {
    const timers = spyDriverTimers();
    let r: ReturnType<typeof launch>;
    let card: Awaited<ReturnType<typeof pendingCard>>;
    try {
      r = launch({ prompt: "__stub_permission__", mode: "askAll", acpMode: "default" });
      card = await pendingCard(r.taskId);
      // The turn is blocked on the card: no reply went out, and no clock is
      // running that could answer, cancel or end it (the setup timeouts were cleared).
      expect(r.log.calls().some((c) => c.method === "client-reply:session/request_permission")).toBe(false);
      expect(timers.live()).toEqual([]);
    } finally {
      timers.restore();
    }
    expect(card).toMatchObject({ harness: "antigravity", mode: "askAll" });
    expect((card as { options: Array<{ optionId: string }> }).options.map((o) => o.optionId)).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(interactions.answerFxPermission(card.id, { optionId: "allow_once" })).toBe(true);
    expect(await r.agent.done).toBe(0);
    const reply = r.log.calls().find((c) => c.method === "client-reply:session/request_permission")!.params;
    expect(reply.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });
    expect(JSON.parse(r.chunks.filter((c) => c.stream === "tool_result").pop()!.data).isError).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Deny answers with the reject option and the tool is skipped", async () => {
    const r = launch({ prompt: "__stub_permission__" });
    const card = await pendingCard(r.taskId);
    interactions.answerFxPermission(card.id, { optionId: "reject_once" });
    expect(await r.agent.done).toBe(0);
    const reply = r.log.calls().find((c) => c.method === "client-reply:session/request_permission")!.params;
    expect(reply.result.outcome.optionId).toBe("reject_once");
    expect(JSON.parse(r.chunks.filter((c) => c.stream === "tool_result").pop()!.data).isError).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop with a card open cancels the card and sends session/cancel", async () => {
    const r = launch({ prompt: "__stub_permission__" });
    const card = await pendingCard(r.taskId);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(interactions.findFxPermissionById(card.id)).toBeNull();
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a card that can't be registered is answered cancelled, never allowed", async () => {
    const prev = interactions.setBroadcaster(() => {
      throw new Error("no listener");
    });
    try {
      const r = await runTurn({ prompt: "__stub_permission__" });
      const reply = r.log.calls().find((c) => c.method === "client-reply:session/request_permission")!.params;
      expect(reply.result).toEqual({ outcome: { outcome: "cancelled" } });
    } finally {
      interactions.setBroadcaster(prev);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("there is no timer or auto-allow in the permission path", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "antigravity-acp.ts"), "utf8");
    const start = src.indexOf("async function handlePermission");
    const end = src.indexOf("function handleRequest");
    const body = src.slice(start, end);
    expect(body.length).toBeGreaterThan(200);
    expect(body).not.toMatch(/setTimeout|setInterval/);
    expect(body).not.toMatch(/allow_once|allow_always|optionId:\s*"/);
  });
});

type Launch = import("./antigravity-acp.ts").AntigravityAcpLaunch;
type Elicitation = import("./antigravity-acp.ts").AntigravityElicitation;
type ElicitationReply = import("./antigravity-acp.ts").AntigravityElicitationReply;
type SubagentEvent = import("./antigravity-acp.ts").AntigravitySubagentEvent;

const elicitReply = (r: { log: ReturnType<typeof stubLog> }) =>
  r.log.calls().find((c) => c.method === "client-reply:elicitation/create")?.params;

/** A question handler that answers with `reply` and keeps what it was asked. */
function answering(reply: ElicitationReply) {
  const asked: Elicitation[] = [];
  const onQuestion = async (q: Elicitation): Promise<ElicitationReply> => {
    asked.push(q);
    return reply;
  };
  return { asked, onQuestion };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("elicitation (question forms)", () => {
  const yesNo = [
    { value: "true", label: "Yes" },
    { value: "false", label: "No" },
  ];

  test.skipIf(AGETOR_WINDOWS_SKIP)("an enum, a boolean and a string become three fields; an accept is replied with its content", async () => {
    const content = { color: "blue", tests: true, name: "x" };
    const q = answering({ action: "accept", content });
    const r = await runTurn({ prompt: "__stub_elicit_mixed__", extra: { onQuestion: q.onQuestion } });
    expect(r.code).toBe(0);
    expect(r.log.calls()[0]!.params.clientCapabilities.elicitation).toEqual({ form: {} });
    expect(q.asked).toHaveLength(1);
    expect(q.asked[0]!.message).toBe("The agent has a question.");
    expect(typeof q.asked[0]!.requestId).toBe("string");
    expect(q.asked[0]!.fields).toEqual([
      {
        key: "color",
        question: "Which color should I use?",
        multiple: false,
        custom: false,
        options: [
          { value: "red", label: "red" },
          { value: "blue", label: "blue" },
        ],
        type: "string",
      },
      { key: "tests", question: "Write tests?", multiple: false, custom: false, options: yesNo, type: "boolean" },
      { key: "name", question: "name", multiple: false, custom: true, options: [], type: "string" },
    ]);
    expect(elicitReply(r)!.result).toEqual({ action: "accept", content });
    // The turn went on with the answer.
    expect(text(r.chunks, "assistant").join("")).toContain('"color":"blue"');
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("agy's shape: oneOf / items.anyOf give the options, and each `<q>_other` folds into its question", async () => {
    const q = answering({ action: "accept", content: { q1: ["1"], q2: "1" } });
    const r = await runTurn({ prompt: "__stub_elicit_multi__", extra: { onQuestion: q.onQuestion } });
    expect(r.code).toBe(0);
    expect(q.asked[0]!.fields).toEqual([
      {
        key: "q1",
        question: "Which colors do you like?",
        otherKey: "q1_other",
        multiple: true,
        custom: true,
        options: [
          { value: "1", label: "Red" },
          { value: "2", label: "Blue" },
        ],
        type: "array",
      },
      {
        key: "q2",
        question: "Which size?",
        otherKey: "q2_other",
        multiple: false,
        custom: true,
        options: [
          { value: "1", label: "Small" },
          { value: "2", label: "Large" },
        ],
        type: "string",
      },
    ]);
    expect(elicitReply(r)!.result).toEqual({ action: "accept", content: { q1: ["1"], q2: "1" } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a dismissed card replies cancel and a refusal replies decline; the turn goes on either way", async () => {
    for (const action of ["cancel", "decline"] as const) {
      const r = await runTurn({ prompt: "__stub_elicit__", extra: { onQuestion: answering({ action }).onQuestion } });
      expect(r.code).toBe(0);
      expect(elicitReply(r)!.result).toEqual({ action });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a form that can't be shown is declined with a status line, and no card is asked for", async () => {
    const q = answering({ action: "cancel" });
    const r = await runTurn({ prompt: "__stub_elicit_nested__", extra: { onQuestion: q.onQuestion } });
    expect(r.code).toBe(0);
    expect(q.asked).toHaveLength(0);
    expect(elicitReply(r)!.result).toEqual({ action: "decline" });
    expect(text(r.chunks, "status")).toContain(
      "Antigravity asked a question in a form that can't be shown here; it was declined.",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a message over the cap declines the form with a status line", async () => {
    const q = answering({ action: "cancel" });
    const r = await runTurn({ prompt: "__stub_elicit_long_message__", extra: { onQuestion: q.onQuestion } });
    expect(r.code).toBe(0);
    expect(q.asked).toHaveLength(0);
    expect(elicitReply(r)!.result).toEqual({ action: "decline" });
    expect(text(r.chunks, "status")).toContain(
      "Antigravity asked a question in a form that can't be shown here; it was declined.",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("each part of a form is shown at its cap and refused one past it", () => {
    const s = (n: number) => "x".repeat(n);
    const shown = (properties: Record<string, unknown>) =>
      acp.__testing.elicitationFields({ type: "object", properties }) !== null;
    const one = (option: Record<string, unknown>) => ({ q: { type: "string", oneOf: [option] } });
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ const: `v${i}`, title: `l${i}` }));
    const parts: Array<[string, number, (n: number) => Record<string, unknown>]> = [
      ["options", 50, (n) => ({ q: { type: "string", oneOf: many(n) } })],
      ["multi-select options", 50, (n) => ({ q: { type: "array", items: { anyOf: many(n) } } })],
      ["enum values", 500, (n) => ({ q: { type: "string", enum: [s(n)] } })],
      ["option value", 500, (n) => one({ const: s(n), title: "l" })],
      ["option label", 500, (n) => one({ const: "v", title: s(n) })],
      ["option description", 4_000, (n) => one({ const: "v", title: "l", description: s(n) })],
      ["question title", 4_000, (n) => ({ q: { type: "string", title: s(n) } })],
      ["key", 500, (n) => ({ [s(n)]: { type: "string", title: "t" } })],
    ];
    for (const [part, cap, build] of parts) {
      expect({ part, atCap: shown(build(cap)), past: shown(build(cap + 1)) }).toEqual({ part, atCap: true, past: false });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a handler that throws or rejects cancels the question with a status line", async () => {
    const handlers: Array<NonNullable<Launch["onQuestion"]>> = [
      () => {
        throw new Error("no card");
      },
      () => Promise.reject(new Error("no card")),
    ];
    for (const onQuestion of handlers) {
      const r = await runTurn({ prompt: "__stub_elicit__", extra: { onQuestion } });
      expect(r.code).toBe(0);
      expect(elicitReply(r)!.result).toEqual({ action: "cancel" });
      expect(text(r.chunks, "status").join("\n")).toContain("the card could not be shown");
    }
  });

  /** The real card registry, so ending the turn has a card to clear. */
  function cardHandler(taskIdOf: () => string) {
    const ids: string[] = [];
    const onQuestion: NonNullable<Launch["onQuestion"]> = (elicitation) => {
      const card = interactions.registerAntigravityAskQuestions({ taskId: taskIdOf(), runId: "r-card", elicitation });
      ids.push(card.id);
      return card.answer;
    };
    return { ids, onQuestion };
  }
  const openCards = (taskId: string) => interactions.listPendingForTask(taskId).filter((c) => c.kind === "ask_questions");

  test.skipIf(AGETOR_WINDOWS_SKIP)("a card answered through the registry reaches agy as an accept", async () => {
    let taskId = "";
    const h = cardHandler(() => taskId);
    const r = launch({ prompt: "__stub_elicit__", extra: { onQuestion: h.onQuestion } });
    taskId = r.taskId;
    await waitFor(() => openCards(r.taskId).length === 1);
    expect(interactions.answerAntigravityAsk(h.ids[0]!, { answers: [{ selected: ["Blue"] }] })).toEqual({ ok: true });
    expect(await r.agent.done).toBe(0);
    expect(elicitReply(r)!.result).toEqual({ action: "accept", content: { q1: "2" } });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop while a card waits replies cancel, clears the card and ends the turn", async () => {
    let taskId = "";
    const h = cardHandler(() => taskId);
    const r = launch({ prompt: "__stub_elicit__", extra: { onQuestion: h.onQuestion } });
    taskId = r.taskId;
    await waitFor(() => openCards(r.taskId).length === 1);
    r.agent.kill();
    expect(openCards(r.taskId)).toHaveLength(0);
    expect(await r.agent.done).toBe(1);
    await waitFor(() => elicitReply(r));
    expect(elicitReply(r)!.result).toEqual({ action: "cancel" });
    // Replied before the cancel notification, which the stub logs a moment later, and only once.
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
    const methods = r.log.calls().map((c) => c.method);
    expect(methods.filter((m) => m === "client-reply:elicitation/create")).toHaveLength(1);
    expect(methods).toContain("session/cancel");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a turn that fails while a card waits replies cancel even if the handler never settles", async () => {
    // The second prompt is acknowledged and then errors: the turn fails with
    // the question still open, without any Stop.
    const r = launch({
      prompt: "__stub_elicit__",
      scenario: "steer-late-error",
      extra: { onQuestion: () => new Promise<ElicitationReply>(() => {}) },
    });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    await waitFor(() => r.chunks.some((c) => c.stream === "tool_use"));
    expect(await r.agent.steer("never mind")).toBe(true);
    expect(await r.agent.done).toBe(1);
    await waitFor(() => elicitReply(r));
    expect(elicitReply(r)!.result).toEqual({ action: "cancel" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("which schemas map to a form, and which don't", () => {
    const fields = acp.__testing.elicitationFields;
    const choice = { type: "string", oneOf: [{ const: "1", title: "A", description: "first" }] };
    const form = (properties: Record<string, unknown>) => fields({ type: "object", properties });
    // The limit counts questions: eight with their `_other` strings fit, nine don't.
    const questions = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [
          [`q${i}`, choice],
          [`q${i}_other`, { type: "string" }],
        ]).flat(),
      );
    expect(form(questions(8))).toHaveLength(8);
    expect(form(questions(9))).toBeNull();
    expect(form({ q1: choice })![0]!.options).toEqual([{ value: "1", label: "A", description: "first" }]);
    expect(form({ n: { type: "integer" } })).toEqual([
      { key: "n", question: "n", multiple: false, custom: true, options: [], type: "integer" },
    ]);
    // `_other` with no choice question beside it is a question of its own.
    expect(form({ reason_other: { type: "string" } })!.map((f) => f.key)).toEqual(["reason_other"]);
    expect(form({ a: { type: "string" }, a_other: { type: "string" } })!.map((f) => f.key)).toEqual(["a", "a_other"]);
    for (const bad of [
      { type: "object", properties: {} },
      { type: "array", properties: { q1: choice } },
      { type: "object" },
      { type: "object", properties: { q: { type: "object" } } },
      { type: "object", properties: { q: { type: "array", items: { type: "string" } } } },
      { type: "object", properties: { q: { type: "array" } } },
      { type: "object", properties: { q: {} } },
      { type: "object", properties: { q: { type: "string", enum: [] } } },
      { type: "object", properties: { q: { type: "string", anyOf: [{ type: "string" }, { type: "null" }] } } },
      { type: "object", properties: { q: "string" } },
      null,
    ]) {
      expect({ bad, fields: fields(bad) }).toEqual({ bad, fields: null });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("steering", () => {
  const prompts = (r: { log: ReturnType<typeof stubLog> }) =>
    r.log.calls().filter((c) => c.method === "session/prompt").map((c) => c.params.prompt[0].text as string);

  /** A turn waiting in the stub for a follow-up, with its dropped steers. */
  async function steerable(o: { prompt?: string; scenario?: string } = {}) {
    const dropped: string[][] = [];
    const order: string[] = [];
    const r = launch({
      prompt: o.prompt ?? "__stub_steerable__",
      scenario: o.scenario,
      extra: {
        onSteerDropped: (texts) => {
          dropped.push(texts);
          order.push("dropped");
        },
      },
    });
    void r.agent.done.then(() => order.push("done"));
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    return { ...r, dropped, order };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a follow-up mid-turn is acknowledged, and the turn ends once with both outputs", async () => {
    const r = await steerable();
    expect(await r.agent.steer("stop counting")).toBe(true);
    expect(await r.agent.done).toBe(0);
    expect(prompts(r)).toEqual(["__stub_steerable__", "stop counting"]);
    // One message: the acknowledging reply neither ended nor split it.
    expect(text(r.chunks, "assistant")).toEqual(["counting 1 2 3 done counting\n\nSTEERED: stop counting"]);
    expect(r.dropped).toEqual([]);
    for (const m of r.log.calls().map((c) => c.method)) expect(acp.ALLOWED_OUTGOING_METHODS.has(m)).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two follow-ups: each is acknowledged and the last reply ends the turn", async () => {
    const r = await steerable({ prompt: "__stub_steerable__[2]" });
    const first = r.agent.steer("one");
    const second = r.agent.steer("two");
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(await r.agent.done).toBe(0);
    expect(text(r.chunks, "assistant").join("")).toContain("STEERED: one\n\nSTEERED: two");
    expect(r.dropped).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("nothing is sent for a steer with no turn to steer, an empty text or an oversized one", async () => {
    const early = launch({ prompt: "__stub_hang__" });
    expect(await early.agent.steer("too early")).toBe(false);
    await waitFor(() => early.log.calls().some((c) => c.method === "session/prompt"));
    expect(await early.agent.steer("")).toBe(false);
    expect(await early.agent.steer("x".repeat(64 * 1024 + 1))).toBe(false);
    early.agent.kill();
    expect(await early.agent.steer("after stop")).toBe(false);
    expect(await early.agent.done).toBe(1);
    expect(prompts(early)).toEqual(["__stub_hang__"]);

    const done = await runTurn();
    expect(await done.agent.steer("after the turn")).toBe(false);
    expect(prompts(done)).toEqual(["hello"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a refused steer resolves false and the turn completes", async () => {
    const r = await steerable({ scenario: "steer-error" });
    expect(await r.agent.steer("no")).toBe(false);
    expect(await r.agent.done).toBe(0);
    expect(r.dropped).toEqual([]);
    // Answered, so nothing is left to cancel.
    expect(r.log.calls().map((c) => c.method)).not.toContain("session/cancel");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an ignored steer: the turn's own reply still ends it, and the line comes back before `done`", async () => {
    const r = await steerable({ scenario: "steer-ignore" });
    void r.agent.steer("hello?").then((ok) => r.order.push(`steer:${ok}`));
    expect(await r.agent.done).toBe(0);
    expect(r.order).toEqual(["steer:false", "done"]);
    expect(r.dropped).toEqual([]);
    // agy may not have read it yet: it is cancelled, so it can't run as a turn
    // of its own while the caller sends it again.
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
    const methods = r.log.calls().map((c) => c.method);
    expect(methods.indexOf("session/cancel")).toBeGreaterThan(methods.lastIndexOf("session/prompt"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a late acknowledgement is still one: the turn runs on and the line isn't handed back", async () => {
    const r = await steerable({ scenario: "steer-late-ack" });
    // Any deadline the driver arms for this steer runs out long before agy answers.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void) => realSetTimeout(fn, 20)) as unknown as typeof setTimeout;
    let pending: Promise<boolean>;
    try {
      pending = r.agent.steer("late");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(await pending).toBe(true);
    expect(await r.agent.done).toBe(0);
    expect(text(r.chunks, "assistant").join("")).toContain("done counting\n\nSTEERED: late");
    expect(r.dropped).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an acknowledged steer lost with the child is reported dropped, before `done` resolves", async () => {
    const r = await steerable({ scenario: "steer-exit" });
    expect(await r.agent.steer("lost")).toBe(true);
    await r.agent.done;
    expect(r.dropped).toEqual([["lost"]]);
    expect(r.order).toEqual(["dropped", "done"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an error on an acknowledged steer fails the turn and reports it dropped", async () => {
    const r = await steerable({ scenario: "steer-late-error" });
    expect(await r.agent.steer("lost")).toBe(true);
    expect(await r.agent.done).toBe(1);
    expect(text(r.chunks, "stderr").join("\n")).toContain("the second prompt failed");
    expect(r.dropped).toEqual([["lost"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop after an acknowledged steer reports it dropped", async () => {
    const r = await steerable({ prompt: "__stub_hang__" });
    expect(await r.agent.steer("then stop")).toBe(true);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(r.dropped).toEqual([["then stop"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Stop that crosses the acknowledgement counts the steer as taken", async () => {
    const r = await steerable({ prompt: "__stub_hang__", scenario: "steer-ack-at-cancel" });
    const pending = r.agent.steer("crossing");
    void pending.then((ok) => r.order.push(`steer:${ok}`));
    await waitFor(() => prompts(r).length === 2);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(await pending).toBe(true);
    expect(r.dropped).toEqual([["crossing"]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop with a steer still pending resolves it false before `done`, and doesn't report it twice", async () => {
    const r = await steerable({ prompt: "__stub_hang__", scenario: "steer-ignore" });
    const pending = r.agent.steer("pending");
    void pending.then((ok) => r.order.push(`steer:${ok}`));
    await waitFor(() => prompts(r).length === 2);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(r.order).toEqual(["steer:false", "done"]);
    expect(r.dropped).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("tier", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the session's tier name is reported once, on a new and on a resumed session", async () => {
    for (const resume of [undefined, "stub-old-tier"]) {
      const tiers: string[] = [];
      const r = await runTurn({
        scenario: "tier=Google AI Pro",
        ...(resume ? { resume } : {}),
        extra: { onTier: (t) => tiers.push(t) },
      });
      expect(r.code).toBe(0);
      expect(tiers).toEqual(["Google AI Pro"]);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a session with no tier reports nothing, and a throwing handler doesn't fail the turn", async () => {
    const tiers: string[] = [];
    expect((await runTurn({ extra: { onTier: (t) => tiers.push(t) } })).code).toBe(0);
    expect(tiers).toEqual([]);
    const r = await runTurn({
      scenario: "tier=free",
      extra: {
        onTier: () => {
          throw new Error("boom");
        },
      },
    });
    expect(r.code).toBe(0);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the default model isn't offered", () => {
  const MODELS = "models=gemini-4-hydrogen-high,gemini-3.1-pro-high,current=gemini-3.1-pro-high";
  const line = (current: string) =>
    `Antigravity doesn't offer the default model "gemini-4-neon-high" on this account; running the session's current model "${current}".`;
  const modelCalls = (methods: string[]) => methods.filter((m) => m === "session/set_model" || m === "session/set_config_option");

  test.skipIf(AGETOR_WINDOWS_SKIP)("with no stored model the session's current model runs, with a status line; the tier changes nothing", async () => {
    for (const scenario of [MODELS, `${MODELS},tier=free`]) {
      const r = await runTurn({ scenario, extra: { modelIsDefault: true } });
      expect(r.code).toBe(0);
      expect(modelCalls(r.methods)).toEqual([]);
      expect(r.methods).toContain("session/prompt");
      expect(text(r.chunks, "status")).toContain(line("gemini-3.1-pro-high"));
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a model offered only through configOptions falls back to its current value", async () => {
    const r = await runTurn({ scenario: "config-models,models=gemini-3.1-pro-high", extra: { modelIsDefault: true } });
    expect(r.code).toBe(0);
    expect(modelCalls(r.methods)).toEqual([]);
    expect(text(r.chunks, "status")).toContain(line("gemini-3.1-pro-high"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("with no model list, a refused default falls back to the named current model", async () => {
    const r = await runTurn({
      scenario: "no-models,current=gemini-3.1-pro-high,set-model-fail",
      extra: { modelIsDefault: true },
    });
    expect(r.code).toBe(0);
    expect(r.methods).toContain("session/prompt");
    expect(text(r.chunks, "status")).toContain(line("gemini-3.1-pro-high"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a picked model, or a session naming no current model, still fails closed", async () => {
    const rows = [
      { scenario: MODELS, modelIsDefault: false },
      { scenario: "models=gemini-3.1-pro-high,no-current", modelIsDefault: true },
      { scenario: "no-models,current=gemini-3.1-pro-high,set-model-fail", modelIsDefault: false },
      { scenario: "no-models,set-model-fail", modelIsDefault: true },
    ];
    for (const { scenario, modelIsDefault } of rows) {
      const r = await runTurn({ scenario, extra: { modelIsDefault } });
      expect({ scenario, code: r.code }).toEqual({ scenario, code: 1 });
      expect(r.methods).not.toContain("session/prompt");
      expect(text(r.chunks, "status").join("\n")).not.toContain("running the session's current model");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an offered default is set as usual, with no line", async () => {
    const r = await runTurn({ extra: { modelIsDefault: true } });
    expect(r.methods).toContain("session/set_model");
    expect(text(r.chunks, "status")).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("agy's own subagents", () => {
  /** Subagent events, interleaved with the chunk streams in arrival order. */
  function track() {
    const events: SubagentEvent[] = [];
    const timeline: string[] = [];
    const extra: TurnOpts["extra"] = {
      onSubagent: (e) => {
        events.push(e);
        timeline.push(e.phase);
      },
      onChunk: (stream) => timeline.push(stream),
    };
    return { events, timeline, extra };
  }
  const started: SubagentEvent = {
    phase: "started",
    toolCallId: "tc-sub",
    title: "File Reader",
    prompt: "Read note.txt and return its contents.",
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("a launch starts one; its `completed` update only acknowledges it, and the turn's end finishes it", async () => {
    for (const o of [{ prompt: "__stub_subagent__" }, { scenario: "subagent" }]) {
      const t = track();
      const r = launch({ ...o, extra: t.extra });
      void r.agent.done.then(() => t.timeline.push("done"));
      expect(await r.agent.done).toBe(0);
      expect(t.events).toEqual([started, { phase: "finished", toolCallId: "tc-sub", status: "completed" }]);
      // Finished after the answer that followed the launch, and before `done`.
      expect(t.timeline.indexOf("finished")).toBeGreaterThan(t.timeline.indexOf("assistant"));
      expect(t.timeline.indexOf("finished")).toBeLessThan(t.timeline.indexOf("done"));
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a failed launch finishes at once, once", async () => {
    const t = track();
    const r = await runTurn({ prompt: "__stub_subagent_fail__", extra: t.extra });
    expect(r.code).toBe(0);
    expect(t.events).toEqual([started, { phase: "finished", toolCallId: "tc-sub", status: "failed" }]);
    expect(t.timeline.indexOf("finished")).toBeLessThan(t.timeline.indexOf("assistant"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stopped turn finishes it as failed", async () => {
    const t = track();
    const r = launch({ prompt: "__stub_subagent__ __stub_steerable__", extra: t.extra });
    await waitFor(() => t.events.length === 1);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(t.events[1]).toEqual({ phase: "finished", toolCallId: "tc-sub", status: "failed" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a long title and prompt are cut, never through a surrogate pair", async () => {
    const t = track();
    await runTurn({ prompt: "__stub_subagent_long__", extra: t.extra });
    expect(t.events[0]).toEqual({
      phase: "started",
      toolCallId: "tc-sub",
      title: `${"r".repeat(99)}...`,
      prompt: `${"p".repeat(100 * 1024)}...`,
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an ordinary tool call is not a subagent", async () => {
    const t = track();
    await runTurn({ prompt: "__stub_tool__", extra: t.extra });
    expect(t.events).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a turn that ends silently after a rejection", () => {
  const LINE = "A permission was rejected, and Antigravity ended the turn without a reply.";
  async function answered(prompt: string, optionId: string) {
    const r = launch({ prompt });
    const card = await waitFor(() => interactions.listPendingForTask(r.taskId).find((c) => c.kind === "fx_permission"));
    interactions.answerFxPermission(card.id, { optionId });
    expect(await r.agent.done).toBe(0);
    return text(r.chunks, "status");
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("says so; not after an allow, and not when the agent replied", async () => {
    expect(await answered("__stub_silent_reject__", "reject_once")).toEqual([LINE]);
    expect(await answered("__stub_silent_reject__", "allow_once")).toEqual([]);
    expect(await answered("__stub_permission__", "reject_once")).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("method allowlist", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a full turn sends only allowlisted methods, none about tier, quota or usage", async () => {
    const r = await runTurn({ prompt: "__stub_tool__ __stub_plan__ __stub_noise__" });
    const sent = r.methods.filter((m) => !m.startsWith("client-reply:"));
    for (const m of sent) expect(acp.ALLOWED_OUTGOING_METHODS.has(m)).toBe(true);
    for (const m of sent) expect(m).not.toMatch(/tier|quota|usage/i);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the allowlist itself has no such method", () => {
    for (const m of acp.ALLOWED_OUTGOING_METHODS) expect(m).not.toMatch(/tier|quota|usage/i);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the driver never spells a Google-internal flag outside the denylist import", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "antigravity-acp.ts"), "utf8");
    for (const flag of AGY_INTERNAL_FLAGS) expect(src).not.toContain(flag);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("version helpers", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("versionBelow / parseSemver", () => {
    expect(acp.versionBelow("1.5.14", "1.5.15")).toBe(true);
    expect(acp.versionBelow("1.5.15", "1.5.15")).toBe(false);
    expect(acp.versionBelow("v1.6.0", "1.5.15")).toBe(false);
    expect(acp.versionBelow("0.9.9", "1.5.15")).toBe(true);
    expect(acp.versionBelow(undefined, "1.5.15")).toBe(false);
    expect(acp.versionBelow("nightly", "1.5.15")).toBe(false);
    expect(acp.parseSemver("agy 1.5.18 (abc)")).toEqual([1, 5, 18]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("sweepAntigravityLogs (C9)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the sweep removes the logs directory, and removes a symlink as a link", async () => {
    const { dataDir } = await import("./db-path.ts");
    const dir = path.join(dataDir, "antigravity-logs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "r1.jsonl"), "{}\n");
    await acp.sweepAntigravityLogs();
    expect(existsSync(dir)).toBe(false);

    const target = path.join(work, "precious");
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, "keep.txt"), "x");
    symlinkSync(target, dir);
    await acp.sweepAntigravityLogs();
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(target, "keep.txt"))).toBe(true);
    // Nothing there: a no-op.
    await acp.sweepAntigravityLogs();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fake driver", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the permission marker registers a card through the same path and blocks; allow and deny differ", async () => {
    const run = async (optionId: string) => {
      const chunks: Chunk[] = [];
      const taskId = `fake-${seq++}`;
      const agent = acp.spawnFakeAntigravity({
        taskId,
        runId: "r",
        prompt: acp.FAKE_ANTIGRAVITY_PERMISSION_PROMPT_MARKER,
        mode: "askAll",
        onChunk: (stream, data, uuid) => chunks.push({ stream, data, ...(uuid ? { uuid } : {}) }),
      });
      const card = interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission")!;
      expect(card).toMatchObject({ harness: "antigravity" });
      interactions.answerFxPermission(card.id, { optionId });
      expect(await agent.done).toBe(0);
      return text(chunks, "assistant").join("");
    };
    expect(await run("allow_once")).toContain("allowed");
    expect(await run("reject_once")).toContain("denied");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop cancels the fake card", async () => {
    const taskId = `fake-${seq++}`;
    const agent = acp.spawnFakeAntigravity({ taskId, runId: "r", prompt: "x", mode: "ask", onChunk: () => {} });
    agent.kill();
    expect(await agent.done).toBe(1);
    expect(interactions.listPendingForTask(taskId)).toHaveLength(0);
  });
});

// Antigravity delegates with a `<delegate>` block, never over MCP (plan PC2):
// even an `agy` that advertises HTTP MCP is handed no server, on any of the
// three ways a session opens.
describe.skipIf(AGETOR_WINDOWS_SKIP)("pipeline MCP: the driver hands agy no server", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("session/new, session/resume and session/load carry an empty mcpServers, with HTTP MCP advertised", async () => {
    const opened = async (o: TurnOpts, method: string) => {
      const r = await runTurn({ ...o, scenario: ["mcp-http", o.scenario].filter(Boolean).join(",") });
      expect(r.code).toBe(0);
      expect(r.methods).toContain("session/prompt");
      return r.log.calls().filter((c) => c.method === method).map((c) => c.params.mcpServers);
    };
    expect(await opened({}, "session/new")).toEqual([[]]);
    expect(await opened({ resume: "stub-mcp-1" }, "session/resume")).toEqual([[]]);
    expect(await opened({ resume: "stub-mcp-2", scenario: "no-resume" }, "session/load")).toEqual([[]]);
  });
});

// Every variant, from the harness row to the child: `spawnAgent` builds the
// command (`buildCommand`) and hands it to this driver, which talks to the
// stub. Each of the five modes, and an unset one, on each sign-in class.
describe.skipIf(AGETOR_WINDOWS_SKIP)("every mode on every sign-in class reaches agy", () => {
  // Logs the argv `agy` is started with, then runs the stub.
  const argvWrapper = path.join(work, "agy-argv");
  writeFileSync(argvWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$AGY_ARGV_LOG"\nexec "${process.execPath}" "${STUB}" "$@"\n`);
  chmodSync(argvWrapper, 0o755);

  test.skipIf(AGETOR_WINDOWS_SKIP)("spawnAgent: set_mode, the skip flag and authenticate follow the mode and the class; an unset mode takes the class default", async () => {
    const savedDriver = process.env.AGETOR_ANTIGRAVITY_DRIVER;
    delete process.env.AGETOR_ANTIGRAVITY_DRIVER;
    try {
      const { spawnAgent } = await import("./agents.ts");
      const { harnesses } = await import("./db.ts");
      const builtIn = harnesses.get("antigravity")!;
      const home = mkdtempSync(path.join(work, "agy-class-home-"));
      const classes = [
        { cls: "google-account", home: null, env: {}, auth: [] as string[], unset: "auto" },
        { cls: "api-key", home, env: { GEMINI_API_KEY: "k-test" }, auth: ["gemini-api-key"], unset: "yolo" },
        { cls: "enterprise", home, env: { AGY_ADC_AUTH: "true" }, auth: ["agent-platform"], unset: "yolo" },
      ] as const;
      const ACP_MODE: Record<string, string | null> = { ask: "accept-edits", askAll: "default", plan: "plan", auto: "auto", yolo: null };
      for (const c of classes) {
        for (const mode of ["ask", "askAll", "plan", "auto", "yolo", null] as const) {
          const log = stubLog();
          const argvLog = path.join(work, `argv-${seq++}.log`);
          const harness = {
            ...builtIn,
            id: `agy-variant-${c.cls}`,
            isBuiltin: false,
            bin: argvWrapper,
            home: c.home,
            env: { ...c.env, AGY_STUB_LOG: log.path, AGY_ARGV_LOG: argvLog },
          };
          const launched = await spawnAgent({
            taskId: `variant-${seq++}`,
            runId: `variant-run-${seq++}`,
            harness,
            prompt: "hello",
            cwd: work,
            onChunk: () => {},
            opts: { mode, model: "gemini-4-neon", effort: "high" },
          });
          const code = await launched.done;
          const effective = mode ?? c.unset;
          const calls = log.calls();
          const argv = readFileSync(argvLog, "utf8").trim();
          expect({
            cls: c.cls,
            mode,
            code,
            auth: calls.filter((x) => x.method === "authenticate").map((x) => x.params.methodId),
            setMode: calls.filter((x) => x.method === "session/set_mode").map((x) => x.params.modeId),
            skip: argv.split(" ").includes("--dangerously-skip-permissions"),
            prompted: calls.some((x) => x.method === "session/prompt"),
          }).toEqual({
            cls: c.cls,
            mode,
            code: 0,
            auth: [...c.auth],
            setMode: ACP_MODE[effective] ? [ACP_MODE[effective]] : [],
            skip: effective === "yolo",
            prompted: true,
          });
          expect(argv.startsWith("acp")).toBe(true);
          for (const flag of AGY_INTERNAL_FLAGS) expect(argv).not.toContain(flag);
        }
      }
    } finally {
      if (savedDriver === undefined) delete process.env.AGETOR_ANTIGRAVITY_DRIVER;
      else process.env.AGETOR_ANTIGRAVITY_DRIVER = savedDriver;
    }
  }, 60_000);
});
