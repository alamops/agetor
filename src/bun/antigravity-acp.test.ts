import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

// db.ts opens on import (the driver rewrites tool rows through db-async), so
// the data dir exists before any import that touches it.
const dataRoot = mkdtempSync("/tmp/agt-agy-acp-data-");
process.env.AGETOR_DATA_DIR = dataRoot;

const { rmTestDataDir } = await import("./test-data-dir.ts");
const acp = await import("./antigravity-acp.ts");
const interactions = await import("./interactions.ts");
const { AGY_INTERNAL_FLAGS } = await import("../shared/antigravity-gate.ts");
const { parseHandoff } = await import("../shared/pipeline.ts");

const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const work = mkdtempSync("/tmp/agt-agy-acp-work-");
const wrapper = path.join(work, "agy");
writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`);
chmodSync(wrapper, 0o755);

const restoreGrace = acp.__testing.setGraceMs(150, 150);
afterAll(() => {
  restoreGrace();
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
}

function launch(o: TurnOpts = {}) {
  const log = stubLog();
  const chunks: Chunk[] = [];
  const sessionIds: string[] = [];
  const taskId = `t-${seq++}`;
  const agent = acp.spawnAntigravityViaAcp({
    taskId,
    runId: `r-${seq++}`,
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
  });
  return { agent, chunks, sessionIds, log, taskId };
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

describe("handshake order and capabilities (C1)", () => {
  test("initialize (no elicitation) → session/new → set_mode → set_model → prompt, then exit 0", async () => {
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

  test("the version floor refuses an old agy before anything else", async () => {
    const r = await runTurn({ scenario: "version=1.5.10" });
    expect(r.code).toBe(1);
    expect(r.methods).toEqual(["initialize"]);
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/update agy/i);
  });

  test("an argv with a Google-internal flag never starts a child, bare or with a value", async () => {
    for (const flag of AGY_INTERNAL_FLAGS) {
      for (const arg of [flag, `${flag}=x`]) {
        const r = await runTurn({ argv: [wrapper, "acp", arg] });
        expect(r.code).toBe(1);
        expect(r.methods).toEqual([]);
      }
    }
  });

  test("a Google account runs a non-Gemini model the session offers", async () => {
    const r = await runTurn({ baseModel: "claude-opus-5-5", modelId: "claude-opus-5-5-high" });
    expect(r.code).toBe(0);
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("claude-opus-5-5-high");
    expect(r.methods).toContain("session/prompt");
  });

  test("a Google account runs Auto and Full access", async () => {
    const auto = await runTurn({ mode: "auto", acpMode: "auto" });
    expect(auto.code).toBe(0);
    expect(auto.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("auto");
    const yolo = await runTurn({ mode: "yolo", acpMode: null, argv: [wrapper, "acp", "--dangerously-skip-permissions"] });
    expect(yolo.code).toBe(0);
    expect(yolo.methods).not.toContain("session/set_mode");
    expect(yolo.methods).toContain("session/prompt");
  });
});

describe("sign-in (C5)", () => {
  test("Google account: no authenticate call; an auth-shaped session/new error gives the sign-in hint and no prompt", async () => {
    const ok = await runTurn();
    expect(ok.methods).not.toContain("authenticate");
    const r = await runTurn({ scenario: "unauth" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("authenticate");
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toContain("agy acp --login");
  });

  test("an API-key or Enterprise account that is rejected is never told to run `agy acp --login`", async () => {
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

  test("api-key: authenticate gemini-api-key before session/new; never oauth-personal", async () => {
    const r = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, env: { GEMINI_API_KEY: "k-1" } });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "authenticate", "session/new"]);
    const auth = r.log.calls().filter((c) => c.method === "authenticate");
    expect(auth.map((a) => a.params.methodId)).toEqual(["gemini-api-key"]);
    expect(r.methods).not.toContain("session/set_mode");
  });

  test("api-key without a key fails before session/new", async () => {
    const r = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, env: { GEMINI_API_KEY: "  " } });
    expect(r.code).toBe(1);
    expect(r.methods).toEqual(["initialize"]);
    expect(text(r.chunks, "stderr").join("\n")).toContain("GEMINI_API_KEY");
  });

  test("api-key with gemini-api-key absent from authMethods, or an authenticate error, fails before session/new", async () => {
    const a = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, scenario: "no-auth-methods", env: { GEMINI_API_KEY: "k" } });
    expect(a.code).toBe(1);
    expect(a.methods).toEqual(["initialize"]);
    const b = await runTurn({ cls: "api-key", mode: "yolo", acpMode: null, scenario: "auth-fail", env: { GEMINI_API_KEY: "k" } });
    expect(b.code).toBe(1);
    expect(b.methods).toEqual(["initialize", "authenticate"]);
    expect(b.methods).not.toContain("session/new");
  });

  test("enterprise authenticates with agent-platform", async () => {
    const r = await runTurn({ cls: "enterprise", mode: "yolo", acpMode: null, env: { AGY_ADC_AUTH: "true" } });
    expect(r.code).toBe(0);
    const auth = r.log.calls().filter((c) => c.method === "authenticate");
    expect(auth.map((a) => a.params.methodId)).toEqual(["agent-platform"]);
  });
});

describe("session continuity", () => {
  test("a stored id resumes with session/resume (no load, no new)", async () => {
    const r = await runTurn({ resume: "stub-old-1" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "session/resume", "session/set_mode"]);
    expect(r.methods).not.toContain("session/new");
    expect(r.sessionIds).toEqual(["stub-old-1"]);
  });

  test("resume failing falls to session/load and drops the replayed transcript", async () => {
    const r = await runTurn({ resume: "stub-old-2", scenario: "no-resume" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 3)).toEqual(["initialize", "session/resume", "session/load"]);
    expect(text(r.chunks, "assistant").join("")).not.toContain("REPLAYED");
    expect(text(r.chunks, "assistant").join("")).toContain("Hello from the stub");
  });

  test("resume and load both failing starts fresh with a status line", async () => {
    const r = await runTurn({ resume: "gone", scenario: "no-load" });
    expect(r.code).toBe(0);
    expect(r.methods.slice(0, 4)).toEqual(["initialize", "session/resume", "session/load", "session/new"]);
    expect(text(r.chunks, "status").join("\n")).toContain("previous Antigravity conversation not found");
    expect(r.sessionIds[0]).toMatch(/^stub-session-/);
  });
});

describe("a mode agy does not offer fails closed", () => {
  test("a mode agy doesn't list refuses before the prompt", async () => {
    const r = await runTurn({ scenario: "modes=default,plan", acpMode: "accept-edits" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(r.methods).not.toContain("session/set_mode");
  });

  test("Auto on a session that doesn't list it ends with the fix-it line", async () => {
    const r = await runTurn({ scenario: "modes=default,plan", mode: "auto", acpMode: "auto" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    const line = `Antigravity doesn't offer the "auto" mode (offered: default, plan); the run was not started. Pick another mode in the task settings.`;
    expect(text(r.chunks, "status")).toContain(line);
    expect(text(r.chunks, "stderr")).toContain(line);
  });

  test("a set_mode error refuses before the prompt", async () => {
    const r = await runTurn({ scenario: "set-mode-fail" });
    expect(r.code).toBe(1);
    expect(r.methods).toContain("session/set_mode");
    expect(r.methods).not.toContain("session/prompt");
    expect(r.methods).not.toContain("session/set_model");
  });

  test("askAll and plan map to the agy mode ids", async () => {
    const a = await runTurn({ mode: "askAll", acpMode: "default" });
    expect(a.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("default");
    const b = await runTurn({ mode: "plan", acpMode: "plan" });
    expect(b.log.calls().find((c) => c.method === "session/set_mode")!.params.modeId).toBe("plan");
  });
});

describe("model rules", () => {
  test("a suffixed id the session offers is set as is", async () => {
    const r = await runTurn({ modelId: "gemini-4-neon-low", effort: "low" });
    expect(r.log.calls().find((c) => c.method === "session/set_model")!.params.modelId).toBe("gemini-4-neon-low");
  });

  test("only the base id offered: set the base, then the thought-level option when present", async () => {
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

  test("the stub offers every entry of a `models=` list, and a flag after it still applies", async () => {
    const r = await runTurn({ scenario: "models=gemini-3.1-pro-high,gemini-4-neon-high,set-model-fail" });
    expect(r.code).toBe(1);
    // The second entry was offered (so it was requested), and the flag was read.
    expect(r.methods).toContain("session/set_model");
    expect(text(r.chunks, "stderr").join("\n")).toContain("Antigravity refused the model");
  });

  test("models offered only through configOptions are set through set_config_option", async () => {
    const r = await runTurn({ scenario: "config-models,models=gemini-4-neon-high,gemini-3.1-pro-high" });
    expect(r.code).toBe(0);
    expect(r.methods).not.toContain("session/set_model");
    expect(r.log.calls().find((c) => c.method === "session/set_config_option")!.params).toMatchObject({
      configId: "model",
      value: "gemini-4-neon-high",
    });
  });

  test("a model the session doesn't offer refuses with a fix-it line before the prompt", async () => {
    const r = await runTurn({ scenario: "models=gemini-3.1-pro-high" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/doesn't offer the model "gemini-4-neon-high"/);
  });

  test("a missing model list: the model is still requested, and an accepted request runs", async () => {
    const r = await runTurn({ scenario: "no-models" });
    expect(r.code).toBe(0);
    expect(r.methods).toContain("session/prompt");
  });

  test("a model refusal with no model list to check against fails the run with a fix-it line (never a silent default)", async () => {
    const r = await runTurn({ scenario: "no-models,set-model-fail" });
    expect(r.code).toBe(1);
    expect(r.methods).not.toContain("session/prompt");
    expect(text(r.chunks, "stderr").join("\n")).toMatch(/didn't accept the model "gemini-4-neon-high".*offered no model list/);
    expect(text(r.chunks, "status").join("\n")).not.toMatch(/using its default/);
  });

  test("an API-key harness runs a non-Gemini model the session offers", async () => {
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

describe("event mapping", () => {
  test("deltas and whole chunks both give one assistant row; thinking is separate; ids are antigravity:acp:<n>", async () => {
    for (const scenario of ["", "deltas"]) {
      const r = await runTurn({ scenario });
      const a = r.chunks.filter((c) => c.stream === "assistant");
      expect(a).toHaveLength(1);
      expect(a[0]!.data).toBe("Hello from the stub. You said: hello");
      const t = r.chunks.filter((c) => c.stream === "thinking");
      expect(t.map((x) => x.data)).toEqual(["thinking about it"]);
      for (const c of [...a, ...t]) expect(c.uuid).toMatch(/^antigravity:acp:\d+$/);
      expect(new Set([...a, ...t].map((c) => c.uuid)).size).toBe(2);
    }
  });

  test("tool_call + updates → one tool_use (rewritten in place) and one tool_result", async () => {
    const r = await runTurn({ prompt: "__stub_tool__" });
    const uses = r.chunks.filter((c) => c.stream === "tool_use");
    expect(uses.length).toBeGreaterThanOrEqual(1);
    expect(new Set(uses.map((u) => u.uuid))).toEqual(new Set(["tool_call:tc-1:started"]));
    expect(JSON.parse(uses[uses.length - 1]!.data)).toMatchObject({ id: "tc-1", name: "Run ls", input: { command: "ls -la" } });
    const results = r.chunks.filter((c) => c.stream === "tool_result");
    expect(results).toHaveLength(1);
    expect(JSON.parse(results[0]!.data)).toMatchObject({ toolUseId: "tc-1", isError: false });
    expect(results[0]!.uuid).toBe("tool_call:tc-1:completed");
  });

  test("a plan update becomes a synthetic TodoWrite tool_use", async () => {
    const r = await runTurn({ prompt: "__stub_plan__" });
    const todo = r.chunks.filter((c) => c.stream === "tool_use").map((c) => JSON.parse(c.data)).find((d) => d.name === "TodoWrite");
    expect(todo.input.todos).toEqual([
      { content: "Read the code", status: "completed", activeForm: "Read the code" },
      { content: "Write the fix", status: "in_progress", activeForm: "Write the fix" },
    ]);
  });

  test("usage_update and unknown updates produce nothing", async () => {
    const r = await runTurn({ prompt: "__stub_noise__" });
    expect(r.chunks.map((c) => c.stream).sort()).toEqual(["assistant", "thinking"]);
  });

  test("the stub's handoff, split mid-token across chunks, lands as one assistant row naming the next step", async () => {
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

  test("the stub's handoff without a name has a null next", async () => {
    for (const prompt of ["__stub_handoff__", "__stub_handoff__[]"]) {
      const r = await runTurn({ prompt });
      const parsed = parseHandoff(text(r.chunks, "assistant"), { codeAware: true });
      expect(parsed.ok && parsed.handoff.next === null).toBe(true);
    }
  });

  test("any other agent→client request is answered -32601", async () => {
    const r = await runTurn({ prompt: "__stub_request__" });
    expect(r.code).toBe(0);
    const reply = r.log.calls().find((c) => c.method === "client-reply:fs/read_text_file")!.params;
    expect(reply.error.code).toBe(-32601);
  });
});

describe("stop reasons and Stop", () => {
  test("cancelled, refusal and max_tokens fail the run with a message", async () => {
    for (const stop of ["cancelled", "refusal", "max_tokens"]) {
      const r = await runTurn({ scenario: `stop=${stop}` });
      expect(r.code).toBe(1);
      expect(text(r.chunks, "status").concat(text(r.chunks, "stderr")).join("\n").length).toBeGreaterThan(0);
    }
  });

  test("Stop sends session/cancel and the child is reaped", async () => {
    const r = launch({ prompt: "__stub_hang__" });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
  });

  test("Stop on a child that ignores session/cancel still settles, then terminates it", async () => {
    const r = launch({ prompt: "__stub_hang__", scenario: "ignore-cancel" });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    await waitFor(() => !acp.__testing.isLive(r.taskId));
  });
});

describe("permission cards", () => {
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

  test("a request becomes an Antigravity card; Allow continues the turn with the offered option id", async () => {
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

  test("Deny answers with the reject option and the tool is skipped", async () => {
    const r = launch({ prompt: "__stub_permission__" });
    const card = await pendingCard(r.taskId);
    interactions.answerFxPermission(card.id, { optionId: "reject_once" });
    expect(await r.agent.done).toBe(0);
    const reply = r.log.calls().find((c) => c.method === "client-reply:session/request_permission")!.params;
    expect(reply.result.outcome.optionId).toBe("reject_once");
    expect(JSON.parse(r.chunks.filter((c) => c.stream === "tool_result").pop()!.data).isError).toBe(true);
  });

  test("Stop with a card open cancels the card and sends session/cancel", async () => {
    const r = launch({ prompt: "__stub_permission__" });
    const card = await pendingCard(r.taskId);
    r.agent.kill();
    expect(await r.agent.done).toBe(1);
    expect(interactions.findFxPermissionById(card.id)).toBeNull();
    await waitFor(() => r.log.calls().some((c) => c.method === "session/cancel"));
  });

  test("a card that can't be registered is answered cancelled, never allowed", async () => {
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

  test("there is no timer or auto-allow in the permission path", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "antigravity-acp.ts"), "utf8");
    const start = src.indexOf("async function handlePermission");
    const end = src.indexOf("function handleRequest");
    const body = src.slice(start, end);
    expect(body.length).toBeGreaterThan(200);
    expect(body).not.toMatch(/setTimeout|setInterval/);
    expect(body).not.toMatch(/allow_once|allow_always|optionId:\s*"/);
  });
});

describe("method allowlist", () => {
  test("a full turn sends only allowlisted methods, none about tier, quota or usage", async () => {
    const r = await runTurn({ prompt: "__stub_tool__ __stub_plan__ __stub_noise__" });
    const sent = r.methods.filter((m) => !m.startsWith("client-reply:"));
    for (const m of sent) expect(acp.ALLOWED_OUTGOING_METHODS.has(m)).toBe(true);
    for (const m of sent) expect(m).not.toMatch(/tier|quota|usage/i);
  });

  test("the allowlist itself has no such method", () => {
    for (const m of acp.ALLOWED_OUTGOING_METHODS) expect(m).not.toMatch(/tier|quota|usage/i);
  });

  test("the driver never spells a Google-internal flag outside the denylist import", () => {
    const src = readFileSync(path.resolve(import.meta.dir, "antigravity-acp.ts"), "utf8");
    for (const flag of AGY_INTERNAL_FLAGS) expect(src).not.toContain(flag);
  });
});

describe("version helpers", () => {
  test("versionBelow / parseSemver", () => {
    expect(acp.versionBelow("1.5.14", "1.5.15")).toBe(true);
    expect(acp.versionBelow("1.5.15", "1.5.15")).toBe(false);
    expect(acp.versionBelow("v1.6.0", "1.5.15")).toBe(false);
    expect(acp.versionBelow("0.9.9", "1.5.15")).toBe(true);
    expect(acp.versionBelow(undefined, "1.5.15")).toBe(false);
    expect(acp.versionBelow("nightly", "1.5.15")).toBe(false);
    expect(acp.parseSemver("agy 1.5.18 (abc)")).toEqual([1, 5, 18]);
  });
});

describe("dropAntigravitySession and sweepAntigravityLogs (C9)", () => {
  let tmuxLog = "";
  let prevBin: string | undefined;
  beforeEach(() => {
    tmuxLog = path.join(work, `tmux-${seq++}.log`);
    const bin = path.join(work, "tmux-stub");
    writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${tmuxLog}"\nexit 0\n`);
    chmodSync(bin, 0o755);
    prevBin = process.env.AGETOR_TMUX_BIN;
    process.env.AGETOR_TMUX_BIN = bin;
  });
  afterEach(() => {
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  });

  test("it kills a live child and the task's own tmux session by name", async () => {
    const r = launch({ prompt: "__stub_hang__" });
    await waitFor(() => r.log.calls().some((c) => c.method === "session/prompt"));
    await acp.dropAntigravitySession(r.taskId);
    expect(await r.agent.done).toBe(1);
    const line = readFileSync(tmuxLog, "utf8");
    expect(line).toContain("kill-session");
    expect(line).toContain(`=agetor-${r.taskId.slice(0, 12)}`);
  });

  test("with no live child it still kills the leftover tmux session of the task id", async () => {
    await acp.dropAntigravitySession("task-leftover-1");
    expect(readFileSync(tmuxLog, "utf8")).toContain("=agetor-task-leftove");
  });

  test("the sweep removes the logs directory, and removes a symlink as a link", async () => {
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

describe("fake driver", () => {
  test("the permission marker registers a card through the same path and blocks; allow and deny differ", async () => {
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

  test("Stop cancels the fake card", async () => {
    const taskId = `fake-${seq++}`;
    const agent = acp.spawnFakeAntigravity({ taskId, runId: "r", prompt: "x", mode: "ask", onChunk: () => {} });
    agent.kill();
    expect(await agent.done).toBe(1);
    expect(interactions.listPendingForTask(taskId)).toHaveLength(0);
  });
});
