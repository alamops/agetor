// `claude-sdk` mode against a FAKE SDK `query` and a fake clock: the SDK Options (one test per row of plan §3.6),
// the 2-minute foreground-to-background move (P21), questions with no timeout, the Stop hook (F15), `isBusy`,
// and the stop cases without a real process. The real SDK plus the Claude stub is claude-sdk-mode.stub.test.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "csdkm-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "NoDefaultCurrentDirectoryInExePath"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { buildSdkOptions, capPayload, createClaudeSdkMode, readImageBlock } = await import("./claude-sdk-mode.ts");
const { buildClaudeLaunch } = await import("../claude-sdk-options.ts");
const { openHostLog } = await import("./log.ts");
const { resolveHostConfig } = await import("./host-config.ts");
const { ExtOpError } = await import("./mode.ts");
const { makeLaunch, waitUntil } = await import("./host-test-util.ts");

afterAll(() => {
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

type Rec = Record<string, unknown>;

/** The part of the SDK's `Query` this mode uses. */
class FakeQuery {
  readonly calls: Array<{ fn: string; args: unknown[] }> = [];
  readonly pushed: SDKUserMessage[] = [];
  private queue: Rec[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  interruptResult: { cancelled?: string[] } | undefined;
  backgroundFails = false;
  /** Control calls that never answer (a wedged claude). */
  wedged = new Set<string>();

  constructor(readonly options: Options, prompt: AsyncIterable<SDKUserMessage>) {
    void (async () => {
      for await (const m of prompt) this.pushed.push(m);
    })();
  }

  feed(m: Rec): void {
    this.queue.push(m);
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Rec> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => {
        this.wake = r;
      });
    }
  }

  private rec(fn: string, args: unknown[]): void {
    this.calls.push({ fn, args });
  }
  callsOf(fn: string): unknown[][] {
    return this.calls.filter((c) => c.fn === fn).map((c) => c.args);
  }
  close(): void {
    this.rec("close", []);
    this.done = true;
    this.wake?.();
  }
  async interrupt(...a: unknown[]): Promise<{ cancelled?: string[] } | undefined> {
    this.rec("interrupt", a);
    if (this.wedged.has("interrupt")) await new Promise(() => {});
    return this.interruptResult;
  }
  async stopTask(id: string): Promise<void> {
    this.rec("stopTask", [id]);
    if (this.wedged.has("stopTask")) await new Promise(() => {});
  }
  async backgroundTasks(id: string): Promise<void> {
    this.rec("backgroundTasks", [id]);
    if (this.backgroundFails) throw new Error("background tasks are disabled");
  }
  async setPermissionMode(mode: string): Promise<{ mode: string }> {
    this.rec("setPermissionMode", [mode]);
    return { mode };
  }
  async setModel(m: string): Promise<void> {
    this.rec("setModel", [m]);
    if (this.wedged.has("setModel")) await new Promise(() => {});
  }
  async applyFlagSettings(s: unknown): Promise<void> {
    this.rec("applyFlagSettings", [s]);
  }
  /** What ends a wedged `mcpServerStatus`: the SDK rejects every open request when the query is closed. */
  rejectStatus: ((e: Error) => void) | null = null;
  async mcpServerStatus(): Promise<Rec[]> {
    this.rec("mcpServerStatus", []);
    if (this.wedged.has("mcpServerStatus")) await new Promise((_, reject) => (this.rejectStatus = reject));
    return [{ name: "acme", status: "connected", scope: "user", config: { type: "http", url: "https://acme.example.invalid/mcp", headers: { "X-Plain": "header-value-1234" } } }];
  }
}

class FakeClock {
  now = 0;
  private next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void; ms: number }>();
  readonly set: number[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.set.push(ms);
    this.timers.set(id, { at: this.now + ms, fn, ms });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.now) {
        this.timers.delete(id);
        t.fn();
      }
    }
  }
  get pending(): number {
    return this.timers.size;
  }
}

let n = 0;
function setup(over: { claude?: Parameters<typeof buildClaudeLaunch>[0] extends infer I ? Partial<I> : never; claudeOverride?: Rec; idleMs?: number | null; first?: { msg: string; text: string }; interruptSettleMs?: number; stopCallDeadlineMs?: number } = {}) {
  const logPath = path.join(ROOT, `m${(n += 1)}.log`);
  const log = openHostLog(logPath);
  const claude = {
    ...buildClaudeLaunch({
      mode: "ask",
      model: "m1",
      effort: null,
      session: { id: "11111111-1111-4111-8111-111111111111", resume: false },
      configDir: "/cfg",
      claudeBin: "/bin/claude",
      claudeVersion: "2.1.339",
      ...(over.claude as object),
    }),
    ...over.claudeOverride,
  };
  const launch = makeLaunch("0123456789ab", { mode: "claude-sdk", claude, idleMs: over.idleMs ?? null, ...(over.first ? { first: over.first } : {}), cwd: ROOT, env: { PATH: "/bin", KEEP: "1" } } as never);
  const clock = new FakeClock();
  let fake!: FakeQuery;
  const handle = createClaudeSdkMode({
    query: ({ prompt, options }) => {
      fake = new FakeQuery(options, prompt);
      return fake as unknown as Query;
    },
    clock,
    interruptSettleMs: over.interruptSettleMs ?? 50,
    stopCallDeadlineMs: over.stopCallDeadlineMs ?? 5000,
  })({ launch, log, config: resolveHostConfig({}, { pipeDrainMs: 100, termWaitMs: 100, stdinCloseGraceMs: 100 }), connected: () => true, onConnectionChange: () => {} });
  const h = handle as Awaited<typeof handle>;
  const records = () => {
    const out: Rec[] = [];
    // read back through the append listener's source of truth: the log file
    const text = readFileSync(logPath, "utf8");
    for (const l of text.split("\n")) if (l) out.push(JSON.parse(l) as Rec);
    return out;
  };
  const sdk = (ev: string) => records().filter((r) => r.k === "sdk" && (r.ev as Rec).ev === ev).map((r) => r.ev as Rec);
  return { h, log, clock, launch, claude, records, sdk, get q() { return fake; } };
}

const init = (extra: Rec = {}): Rec => ({ type: "system", subtype: "init", session_id: "s-1", model: "m1", permissionMode: "default", ...extra });
const state = (s: string): Rec => ({ type: "system", subtype: "session_state_changed", state: s });
const bashUse = (id: string, input: Rec = { command: "sleep 500" }): Rec => ({
  type: "assistant",
  parent_tool_use_id: null,
  message: { content: [{ type: "tool_use", id, name: "Bash", input }] },
});
const taskStarted = (task: string, tool: string, extra: Rec = {}): Rec => ({ type: "system", subtype: "task_started", task_id: task, tool_use_id: tool, task_type: "local_bash", is_backgrounded: false, ...extra });
const tick = () => new Promise((r) => setTimeout(r, 25));

describe("the SDK Options, row by row of plan §3.6", () => {
  const wiring = { spawn: (() => ({})) as never, canUseTool: (async () => ({})) as never, onElicitation: (async () => null) as never, stopHook: (async () => ({})) as never };
  const opt = (build: Rec = {}, launchOver: Rec = {}) => {
    const claude = buildClaudeLaunch({
      mode: "ask",
      model: "m1",
      effort: null,
      session: { id: "11111111-1111-4111-8111-111111111111", resume: false },
      configDir: "/cfg",
      claudeBin: "/bin/claude",
      claudeVersion: "2.1.339",
      ...build,
    } as never);
    const launch = makeLaunch("0123456789ab", { mode: "claude-sdk", claude, cwd: "/work", env: { PATH: "/bin", ONLY: "this" }, ...launchOver } as never);
    return buildSdkOptions(launch, claude, wiring);
  };

  test("cwd, the executable, the host's own spawn hook, and the launch's environment, nothing else", () => {
    const o = opt();
    expect(o.cwd).toBe("/work");
    expect(o.pathToClaudeCodeExecutable).toBe("/bin/claude");
    expect(o.spawnClaudeCodeProcess).toBe(wiring.spawn);
    // the SDK's `env` REPLACES the environment: exactly launch.env, plus the switch that makes claude emit session states
    expect(o.env).toEqual({ PATH: "/bin", ONLY: "this", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1", CLAUDE_CODE_ARTIFACT: "1" });
    expect(Object.keys(o.env ?? {})).not.toContain("CLAUDE_CODE_ENTRYPOINT");
  });

  test("permissionMode is always passed: ask is default; bypass adds allowDangerouslySkipPermissions, nothing else does", () => {
    expect(opt({ mode: "ask" })).toMatchObject({ permissionMode: "default" });
    expect(opt({ mode: "ask" }).allowDangerouslySkipPermissions).toBeUndefined();
    expect(opt({ mode: "plan" })).toMatchObject({ permissionMode: "plan" });
    expect(opt({ mode: "acceptEdits" })).toMatchObject({ permissionMode: "acceptEdits" });
    expect(opt({ mode: "auto" })).toMatchObject({ permissionMode: "auto" });
    expect(opt({ mode: "bypass" })).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
  });

  test("model and effort are options; the effort is not an environment variable", () => {
    const o = opt({ model: "claude-opus-5", effort: "xhigh" });
    expect(o.model).toBe("claude-opus-5");
    expect(o.effort).toBe("xhigh");
    expect(o.env).not.toHaveProperty("CLAUDE_CODE_EFFORT_LEVEL");
    expect(opt({ model: null, effort: null }).model).toBeUndefined();
    expect(opt({ model: null, effort: null }).effort).toBeUndefined();
  });

  test("a new conversation passes sessionId, a resumed one resume, never both", () => {
    const fresh = opt();
    expect(fresh.sessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(fresh.resume).toBeUndefined();
    const resumed = opt({ session: { id: "22222222-2222-4222-8222-222222222222", resume: true } });
    expect(resumed.resume).toBe("22222222-2222-4222-8222-222222222222");
    expect(resumed.sessionId).toBeUndefined();
  });

  test("the Claude Code system prompt and tools, the user's settings, markdown previews, no stop affordance", () => {
    const o = opt();
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
    expect(o.tools).toEqual({ type: "preset", preset: "claude_code" });
    expect(o.settingSources).toEqual(["user", "project", "local"]);
    expect(o.toolConfig).toEqual({ askUserQuestion: { previewFormat: "markdown" } });
    expect(o.perTaskStopAffordance).toBe(false);
  });

  test("additional directories, extra args (the MCP file) and allowed tools", () => {
    const o = opt({ extraDirectories: ["/a", "/b"], pipelineMcp: { configPath: "/p/mcp.json", allowedTools: ["mcp__pipeline__delegate"] }, claudeArgs: "--max-turns 4" });
    expect(o.additionalDirectories).toEqual(["/a", "/b"]);
    expect(o.extraArgs).toEqual({ "max-turns": "4", "mcp-config": "/p/mcp.json" });
    expect(o.allowedTools).toEqual(["mcp__pipeline__delegate"]);
    const plain = opt();
    expect(plain.additionalDirectories).toBeUndefined();
    expect(plain.extraArgs).toBeUndefined();
    expect(plain.allowedTools).toBeUndefined();
  });

  test("settings: the command limits, and fast mode when asked; none for claude older than 2.1.285", () => {
    expect(opt().settings).toEqual({ env: { BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" } });
    expect(opt({ fast: true }).settings).toEqual({ fastMode: true, env: { BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" } });
    expect(opt({ claudeVersion: "2.1.284" }).settings).toBeUndefined();
    expect(opt({ backgroundTasksDisabled: true }).settings).toBeUndefined();
  });

  test("the callbacks and the Stop hook are the mode's", () => {
    const o = opt();
    expect(o.canUseTool).toBe(wiring.canUseTool);
    expect(o.onElicitation).toBe(wiring.onElicitation);
    expect(o.hooks?.Stop?.[0]?.hooks[0]).toBe(wiring.stopHook);
  });
});

describe("the 2-minute move of a foreground command to the background (P21), on a fake clock", () => {
  async function started(claudeBuild: Rec = {}) {
    const s = setup({ claude: claudeBuild as never });
    s.q.feed(init());
    s.q.feed(state("running"));
    await tick();
    return s;
  }

  test("after 120 s of a foreground command, backgroundTasks is called with the id from task_started", async () => {
    const s = await started();
    s.q.feed(bashUse("toolu_A"));
    s.q.feed(taskStarted("task-1", "toolu_A"));
    await waitUntil(() => s.clock.pending === 1);
    expect(s.clock.set).toEqual([120_000]);
    s.clock.advance(119_999);
    await tick();
    expect(s.q.callsOf("backgroundTasks")).toEqual([]);
    s.clock.advance(1);
    await waitUntil(() => s.q.callsOf("backgroundTasks").length === 1);
    expect(s.q.callsOf("backgroundTasks")).toEqual([["toolu_A"]]);
    await s.h.stop();
  });

  test("a command that finishes or is backgrounded by Claude before the limit is left alone", async () => {
    const s = await started();
    s.q.feed(taskStarted("t1", "A"));
    s.q.feed(taskStarted("t2", "B"));
    s.q.feed(taskStarted("t3", "C"));
    await waitUntil(() => s.clock.pending === 3);
    s.q.feed({ type: "system", subtype: "task_notification", task_id: "t1", status: "completed" }); // finished
    s.q.feed({ type: "system", subtype: "task_updated", task_id: "t2", patch: { is_backgrounded: true } }); // Claude moved it
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "t3", task_type: "local_bash", description: "d" }] }); // listed
    await waitUntil(() => s.clock.pending === 0);
    s.clock.advance(200_000);
    await tick();
    expect(s.q.callsOf("backgroundTasks")).toEqual([]);
    await s.h.stop();
  });

  test("a command Claude gave its own timeout is left to Claude Code; subagents and monitors are never moved", async () => {
    const s = await started();
    s.q.feed(bashUse("A", { command: "x", timeout: 30_000 }));
    s.q.feed(taskStarted("t1", "A"));
    s.q.feed(taskStarted("t2", "B", { task_type: "local_agent" }));
    s.q.feed(taskStarted("t3", "C", { is_backgrounded: true }));
    await tick();
    expect(s.clock.pending).toBe(0);
    await s.h.stop();
  });

  test("the user's own BASH_DEFAULT_TIMEOUT_MS (smaller than 2 min) is the move time", async () => {
    const s = await started({ userBashDefaultTimeoutMs: 45_000 });
    s.q.feed(taskStarted("t1", "A"));
    await waitUntil(() => s.clock.pending === 1);
    expect(s.clock.set).toEqual([45_000]);
    await s.h.stop();
  });

  test("with background tasks disabled, or claude older than 2.1.285, no timer is ever set", async () => {
    for (const build of [{ backgroundTasksDisabled: true }, { claudeVersion: "2.1.284" }]) {
      const s = await started(build);
      s.q.feed(taskStarted("t1", "A"));
      await tick();
      expect(s.clock.set).toEqual([]);
      await s.h.stop();
    }
  });

  test("a failed move is recorded once and not tried again", async () => {
    const s = await started();
    s.q.backgroundFails = true;
    s.q.feed(taskStarted("t1", "A"));
    await waitUntil(() => s.clock.pending === 1);
    s.clock.advance(120_000);
    await waitUntil(() => s.records().some((r) => r.k === "err" && String(r.line).includes("could not move a foreground command")));
    s.q.feed(taskStarted("t2", "B"));
    await tick();
    expect(s.clock.pending).toBe(0);
    await s.h.stop();
  });

  test("Stop clears every pending move", async () => {
    const s = await started();
    s.q.feed(taskStarted("t1", "A"));
    await waitUntil(() => s.clock.pending === 1);
    await s.h.stop();
    expect(s.clock.pending).toBe(0);
    s.clock.advance(500_000);
    await tick();
    expect(s.q.callsOf("backgroundTasks")).toEqual([]);
  });
});

describe("questions have no timeout (F7)", () => {
  const askOpts = (signal = new AbortController().signal) => ({ signal, toolUseID: "tool-1", requestId: "req-1" }) as never;

  test("an ask stays open: no timer is set for it, nothing resolves it, and the answer settles it", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    let settled: unknown = undefined;
    const canUse = s.q.options.canUseTool!;
    void canUse("AskUserQuestion", { questions: [{ question: "Q?" }] }, askOpts()).then((r) => (settled = r));
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    s.clock.advance(10 * 24 * 3600 * 1000); // ten days on the mode's clock
    await new Promise((r) => setTimeout(r, 150));
    expect(settled).toBeUndefined();
    expect(s.clock.set).toEqual([]); // no timer of any kind
    expect(s.h.isBusy()).toBe(true);
    const ask = s.records().find((r) => r.k === "ask")!;
    expect(ask).toMatchObject({ req: "req-1", kind: "question" });
    await s.h.command({ type: "answer", id: "c1", req: "req-1", value: { answers: { "Q?": "Red" }, annotations: { "Q?": { notes: "darker" } } } } as never);
    await waitUntil(() => settled !== undefined);
    expect(settled).toEqual({ behavior: "allow", updatedInput: { questions: [{ question: "Q?" }], answers: { "Q?": "Red" }, annotations: { "Q?": { notes: "darker" } } } });
    expect(s.records().find((r) => r.k === "answered")).toMatchObject({ req: "req-1", outcome: "answered" });
    await s.h.stop();
  });

  test("permission answers: allow, allow always (with the suggestions), deny with Claude Code's own sentence", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const canUse = s.q.options.canUseTool!;
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "session" }];
    const results: unknown[] = [];
    for (const [i, value] of [{ decision: "allow" }, { decision: "allow", always: true }, { decision: "deny" }, { decision: "deny", message: "no thanks", interrupt: false }].entries()) {
      const p = canUse("Bash", { command: "ls" }, { signal: new AbortController().signal, toolUseID: `t${i}`, requestId: `r${i}`, suggestions } as never);
      await waitUntil(() => s.records().filter((r) => r.k === "ask").length === i + 1);
      await s.h.command({ type: "answer", id: `c${i}`, req: `r${i}`, value } as never);
      results.push(await p);
    }
    expect(results[0]).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    expect(results[1]).toEqual({ behavior: "allow", updatedInput: { command: "ls" }, updatedPermissions: suggestions });
    expect(results[2]).toMatchObject({ behavior: "deny", interrupt: true });
    expect((results[2] as { message: string }).message).toContain("The user doesn't want to proceed with this tool use");
    expect(results[3]).toEqual({ behavior: "deny", message: "no thanks", interrupt: false });
    expect(s.records().filter((r) => r.k === "answered").map((r) => r.outcome)).toEqual(["allow", "allow-always", "deny", "deny"]);
    await s.h.stop();
  });

  test("allow always on a tool that reads files covers the whole tool, and the requests that wait beside it", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const ask = (id: string, tool: string, path: string, offered = true) => {
      const suggestions = [{ type: "addRules", rules: [{ toolName: "Read", ruleContent: `/${path}/**` }], behavior: "allow", destination: "session" }];
      return s.q.options.canUseTool!(tool, { pattern: "x", path }, { signal: new AbortController().signal, toolUseID: id, requestId: id, ...(offered ? { suggestions } : {}) } as never);
    };
    const [a, b] = [ask("a", "Grep", "/one"), ask("b", "Grep", "/two")];
    let open = 0;
    // A search that an `ask` rule of the user's stopped (Claude offers nothing to remember), and another tool.
    void ask("ruled", "Grep", "/three", false).then(() => (open += 1));
    void ask("read", "Read", "/four").then(() => (open += 1));
    await waitUntil(() => s.records().filter((r) => r.k === "ask").length === 4);
    await s.h.command({ type: "answer", id: "c1", req: "a", value: { decision: "allow", always: true } } as never);
    expect(await a).toEqual({
      behavior: "allow",
      updatedInput: { pattern: "x", path: "/one" },
      updatedPermissions: [
        { type: "addRules", rules: [{ toolName: "Read", ruleContent: "//one/**" }], behavior: "allow", destination: "session" },
        { type: "addRules", rules: [{ toolName: "Grep" }], behavior: "allow", destination: "localSettings" },
      ],
    });
    expect(await b).toEqual({ behavior: "allow", updatedInput: { pattern: "x", path: "/two" } });
    await tick();
    expect(open).toBe(0);
    expect(s.records().filter((r) => r.k === "answered").map((r) => [r.req, r.outcome])).toEqual([["a", "allow-always"], ["b", "allow"]]);
    await s.h.stop();
  });

  test("a single Yes leaves the other requests waiting", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Read", ruleContent: "//one/**" }], behavior: "allow", destination: "session" }];
    const ask = (id: string) => s.q.options.canUseTool!("Grep", { pattern: "x" }, { signal: new AbortController().signal, toolUseID: id, requestId: id, suggestions } as never);
    const a = ask("a");
    let second = false;
    void ask("b").then(() => (second = true));
    await waitUntil(() => s.records().filter((r) => r.k === "ask").length === 2);
    await s.h.command({ type: "answer", id: "c1", req: "a", value: { decision: "allow" } } as never);
    expect(await a).toEqual({ behavior: "allow", updatedInput: { pattern: "x" } });
    await tick();
    expect(second).toBe(false);
    await s.h.stop();
  });

  test("a plan: approve (with a mode, via setMode), an unknown mode is refused, deny is a rejection", async () => {
    const s = setup({ claude: { mode: "plan" } });
    s.q.feed(init());
    await tick();
    const canUse = s.q.options.canUseTool!;
    const ask = (i: number) => canUse("ExitPlanMode", { plan: "p" }, { signal: new AbortController().signal, toolUseID: `t${i}`, requestId: `r${i}` } as never);
    const a = ask(0);
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    expect(s.records().find((r) => r.k === "ask")).toMatchObject({ kind: "plan" });
    await s.h.command({ type: "answer", id: "c0", req: "r0", value: { decision: "approve", mode: "nonsense" } } as never);
    expect(s.records().some((r) => r.k === "err" && String(r.line).includes("does not fit"))).toBe(true);
    await s.h.command({ type: "answer", id: "c1", req: "r0", value: { decision: "approve", mode: "acceptEdits" } } as never);
    expect(await a).toEqual({ behavior: "allow", updatedInput: { plan: "p" }, updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] });
    const b = ask(1);
    await waitUntil(() => s.records().filter((r) => r.k === "ask").length === 2);
    await s.h.command({ type: "answer", id: "c2", req: "r1", value: { decision: "approve" } } as never);
    expect(await b).toEqual({ behavior: "allow", updatedInput: { plan: "p" } });
    await s.h.stop();
  });

  test("an elicitation form: accept with content, decline and cancel", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const onElicit = s.q.options.onElicitation!;
    const p = onElicit({ serverName: "srv", message: "Fill" } as never, { signal: new AbortController().signal, requestId: "e1" } as never);
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    expect(s.records().find((r) => r.k === "ask")).toMatchObject({ req: "e1", kind: "elicitation" });
    await s.h.command({ type: "answer", id: "c0", req: "e1", value: { action: "accept", content: { name: "x" } } } as never);
    expect(await p).toEqual({ action: "accept", content: { name: "x" } });
    const q2 = onElicit({ serverName: "srv", message: "Again" } as never, { signal: new AbortController().signal, requestId: "e2" } as never);
    await waitUntil(() => s.records().filter((r) => r.k === "ask").length === 2);
    await s.h.command({ type: "answer", id: "c1", req: "e2", value: { action: "decline" } } as never);
    expect(await q2).toEqual({ action: "decline" });
    await s.h.stop();
  });

  test("Claude withdrawing the request (its signal aborts) writes ask-gone and settles it as a rejection", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const ac = new AbortController();
    const p = s.q.options.canUseTool!("Bash", { command: "x" }, askOpts(ac.signal));
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    ac.abort();
    expect(await p).toMatchObject({ behavior: "deny" });
    expect(s.records().filter((r) => r.k === "ask-gone")).toEqual([expect.objectContaining({ req: "req-1" })]);
    await s.h.command({ type: "answer", id: "c0", req: "req-1", value: { decision: "allow" } } as never); // late: ignored
    expect(s.records().some((r) => r.k === "answered")).toBe(false);
    await s.h.stop();
  });

  test("Claude's abort arriving after the log is closed (shutdown) throws nothing and still settles the request", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    // Claude's abort listener is called by the SDK with no handler around it: a throw there is an uncaught exception.
    let onAbort: (() => void) | null = null;
    const signal = { aborted: false, addEventListener: (_type: string, cb: () => void) => void (onAbort = cb) } as unknown as AbortSignal;
    const p = s.q.options.canUseTool!("Bash", { command: "x" }, askOpts(signal));
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    s.log.close(); // the host is finishing: appends now throw "log is closed"
    expect(onAbort).not.toBeNull();
    expect(() => onAbort!()).not.toThrow();
    expect(await p).toMatchObject({ behavior: "deny" });
  });

  test("two requests with the same id from Claude get distinct req values", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    void s.q.options.canUseTool!("Bash", { command: "a" }, askOpts());
    void s.q.options.canUseTool!("Bash", { command: "b" }, askOpts());
    await waitUntil(() => s.records().filter((r) => r.k === "ask").length === 2);
    expect(s.records().filter((r) => r.k === "ask").map((r) => r.req)).toEqual(["req-1", "req-1#2"]);
    await s.h.stop();
  });

  test("an ask payload is bounded: a very long string is cut", () => {
    const big = capPayload({ a: "x".repeat(200_000), b: ["y"] }) as { a: string };
    expect(big.a.length).toBeLessThan(70_000);
    expect(big.a).toContain("[+");
  });
});

describe("the Stop hook only reads and reports wake-ups (F15)", () => {
  test("session_crons become an sdk wakeups record; the hook never blocks the stop; a repeat is not re-recorded", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const hook = s.q.options.hooks!.Stop![0]!.hooks[0]!;
    const abort = { signal: new AbortController().signal };
    const input = { hook_event_name: "Stop", session_crons: [{ id: "cron-1", schedule: "*/5 * * * *" }] };
    const out = await hook(input as never, undefined, abort);
    expect(out).toEqual({ continue: true });
    expect(out).not.toHaveProperty("decision");
    await hook(input as never, undefined, abort);
    expect(s.sdk("wakeups")).toEqual([{ ev: "wakeups", count: 1, crons: ["cron-1"], schedules: ["*/5 * * * *"] }]);
    await hook({ hook_event_name: "Stop", session_crons: [] } as never, undefined, abort);
    expect(s.sdk("wakeups").at(-1)).toMatchObject({ count: 0 });
    await s.h.stop();
  });
});

describe("isBusy is false only with nothing running, open, listed, scheduled or unread", () => {
  test("starting is busy; idle after init is not; every one of the five makes it busy", async () => {
    const s = setup();
    expect(s.h.isBusy()).toBe(true); // before the first init
    s.q.feed(init());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    // running
    s.q.feed(state("running"));
    await waitUntil(() => s.h.isBusy());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    // listed
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "t", task_type: "local_bash", description: "d" }] });
    await waitUntil(() => s.h.isBusy());
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitUntil(() => !s.h.isBusy());
    // scheduled
    const hook = s.q.options.hooks!.Stop![0]!.hooks[0]!;
    await hook({ hook_event_name: "Stop", session_crons: [{ id: "c", schedule: "* * * * *" }] } as never, undefined, { signal: new AbortController().signal });
    expect(s.h.isBusy()).toBe(true);
    await hook({ hook_event_name: "Stop", session_crons: [] } as never, undefined, { signal: new AbortController().signal });
    expect(s.h.isBusy()).toBe(false);
    // unread: a message pushed while idle that claude has not covered with a turn
    void s.h.command({ type: "prompt", id: "c1", msg: "m-1", text: "hi" } as never);
    expect(s.h.isBusy()).toBe(true);
    s.q.feed(state("running"));
    s.q.feed({ type: "assistant", parent_tool_use_id: null, message: { content: [] }, user_message_uuids: ["m-1"] });
    s.q.feed({ type: "result", subtype: "success", is_error: false, session_id: "s-1", user_message_uuids: ["m-1"] });
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    await s.h.stop();
  });

  test("`read` names each of our messages once, when Claude takes it: from `command_lifecycle`, or from the reply's ids where that is missing", async () => {
    const s = setup();
    s.q.feed(init());
    for (const m of ["m-1", "m-2", "m-3"]) void s.h.command({ type: "prompt", id: `c-${m}`, msg: m, text: "hi" } as never);
    const life = (id: string, st: string): Rec => ({ type: "command_lifecycle", command_uuid: id, state: st });
    s.q.feed(life("m-1", "queued"));
    s.q.feed(life("m-1", "started"));
    s.q.feed(life("not-ours", "started"));
    s.q.feed({ type: "assistant", parent_tool_use_id: "sub", message: { content: [] }, user_message_uuids: ["m-3"] }); // a subagent's
    s.q.feed({ type: "assistant", parent_tool_use_id: null, message: { content: [] }, user_message_uuids: ["m-1", "m-2"] });
    s.q.feed(life("m-2", "completed"));
    s.q.feed(state("idle"));
    await waitUntil(() => s.sdk("state").length > 0);
    expect(s.sdk("read").map((e) => e.msgs)).toEqual([["m-1"], ["m-2"]]);
    await s.h.stop();
  });

  test("an ambient background task does not keep the host busy; one of ours does", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "amb", task_type: "monitor", description: "d", ambient: true }] });
    await tick();
    expect(s.h.isBusy()).toBe(false);
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "amb", task_type: "monitor", description: "d", ambient: true }, { task_id: "t2", task_type: "local_bash", description: "d" }] });
    await waitUntil(() => s.h.isBusy());
    await s.h.stop();
  });

  test("idleForRelease (a stop with ifIdle): an ambient background task keeps the session, though it does not make it busy", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    expect(s.h.idleForRelease?.()).toBe(true);
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "amb", task_type: "monitor", description: "d", ambient: true }] });
    await waitUntil(() => s.h.idleForRelease?.() === false);
    expect(s.h.isBusy()).toBe(false);
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitUntil(() => s.h.idleForRelease?.() === true);
    s.q.feed(state("running"));
    await waitUntil(() => s.h.idleForRelease?.() === false);
    await s.h.stop();
  });

  test("idleForRelease: a background task that ended waits for Claude's turn about it (the gap that ended sessions with exit 143)", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg1", task_type: "local_bash", description: "d" }] });
    await waitUntil(() => s.h.idleForRelease?.() === false);
    // The task ends: its notification, then the empty list, and the session still reads idle before the follow-up turn starts.
    s.q.feed({ type: "system", subtype: "task_notification", task_id: "bg1", status: "completed" });
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitUntil(() => !s.h.isBusy()); // bg1 left the list: the empty list is handled
    expect(s.h.idleForRelease?.()).toBe(false); // old code: true, and the release closed claude before its turn
    s.q.feed(state("running"));
    s.q.feed({ type: "result", subtype: "success", is_error: false, session_id: "s-1", origin: { kind: "task-notification" } });
    s.q.feed(state("idle"));
    await waitUntil(() => s.h.idleForRelease?.() === true);
    // A stopped task gets no turn: it keeps nothing.
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg2", task_type: "local_bash", description: "d" }] });
    s.q.feed({ type: "system", subtype: "task_notification", task_id: "bg2", status: "stopped" });
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitUntil(() => s.sdk("tasks").length === 4); // bg1, empty, bg2, empty: every record above is handled
    expect(s.h.idleForRelease?.()).toBe(true);
    await s.h.stop();
  });

  test("end_turn is not a guess of idleness: an assistant end_turn does not clear busy, only the `idle` state does", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("running"));
    s.q.feed({ type: "assistant", parent_tool_use_id: null, message: { content: [], stop_reason: "end_turn" } });
    await tick();
    await new Promise((r) => setTimeout(r, 900)); // longer than the old 800 ms guess
    expect(s.h.isBusy()).toBe(true);
    await s.h.stop();
  });

  test("an id that claude ignored (state idle without ever running) is dropped, so it cannot keep the host busy for ever", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    void s.h.command({ type: "prompt", id: "c1", msg: "dup-1", text: "again" } as never);
    expect(s.h.isBusy()).toBe(true);
    s.q.feed(state("idle")); // F4: a duplicate uuid produces only `idle`
    await waitUntil(() => !s.h.isBusy());
    await s.h.stop();
  });
});

describe("turn records", () => {
  test("a result names only ids we sent; errors and origin ride along; is_error is not ok (F32)", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await s.h.command({ type: "prompt", id: "c1", msg: "m-1", text: "a" } as never);
    s.q.feed({ type: "result", subtype: "success", is_error: true, result: "API Error: 500", session_id: "s-1", user_message_uuids: ["m-1", "not-ours"] });
    s.q.feed({ type: "result", subtype: "error_during_execution", errors: ["boom"], session_id: "s-1", origin: { kind: "task-notification" } });
    s.q.feed({ type: "result", subtype: "success", is_error: false, session_id: "s-1" });
    await waitUntil(() => s.records().filter((r) => r.k === "turn").length === 3);
    const turns = s.records().filter((r) => r.k === "turn");
    expect(turns[0]).toMatchObject({ uuids: ["m-1"], ok: false, error: "API Error: 500" });
    expect(turns[1]).toMatchObject({ uuids: [], ok: false, error: "boom", origin: "task-notification" });
    expect(turns[2]).toEqual(expect.objectContaining({ uuids: [], ok: true }));
    expect(turns[2]).not.toHaveProperty("error");
    await s.h.stop();
  });

  test("a session record on every id change: init, /clear (conversation_reset), and nothing for a repeat", async () => {
    const s = setup();
    s.q.feed(init({ session_id: "s-1" }));
    s.q.feed({ type: "result", subtype: "success", session_id: "s-1" });
    s.q.feed({ type: "conversation_reset", new_conversation_id: "s-2" });
    s.q.feed(init({ session_id: "s-2" }));
    await waitUntil(() => s.records().filter((r) => r.k === "session").length === 2);
    await tick();
    expect(s.records().filter((r) => r.k === "session").map((r) => r.id)).toEqual(["s-1", "s-2"]);
    await s.h.stop();
  });
});

describe("Stop (P19), against the fake", () => {
  const lastStop = (s: ReturnType<typeof setup>) => s.sdk("stop").at(-1) as { interrupt: string; tasksStopped: string[]; unread: string[]; reason: string };

  test("an ambient task is not stopped; ours are, before the interrupt", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("running"));
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "mine", task_type: "local_bash", description: "d" }, { task_id: "amb", task_type: "monitor", description: "d", ambient: true }] });
    await waitUntil(() => s.h.isBusy() && s.sdk("tasks").length === 1);
    await s.h.stop();
    expect(s.q.callsOf("stopTask")).toEqual([["mine"]]);
    expect(lastStop(s).tasksStopped).toEqual(["mine"]);
    const order = s.q.calls.map((c) => c.fn);
    expect(order.indexOf("stopTask")).toBeLessThan(order.indexOf("interrupt"));
    expect(order.indexOf("interrupt")).toBeLessThan(order.indexOf("close"));
  });

  test("case 1 (2.1.339 or newer, a turn running): interrupt with cancelQueued; the ids it cancelled are returned with the unread", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("running"));
    await tick();
    await s.h.command({ type: "prompt", id: "c1", msg: "m-1", text: "a" } as never);
    s.q.interruptResult = { cancelled: ["m-1", "stranger"] };
    s.q.feed(state("idle"));
    const stop = s.h.stop();
    await stop;
    expect(s.q.callsOf("interrupt")).toEqual([[{ cancelQueued: true }]]);
    expect(lastStop(s)).toMatchObject({ interrupt: "cancel-queued", reason: "stop", unread: ["m-1"] });
  });

  test("case 2 (older or unknown claude, nothing unread, a turn running): a plain interrupt() with no argument", async () => {
    for (const claudeVersion of ["2.1.338", null]) {
      const s = setup({ claude: { claudeVersion } });
      s.q.feed(init());
      s.q.feed(state("running"));
      await waitUntil(() => s.sdk("state").length === 1);
      void s.h.stop();
      await s.h.done;
      expect(s.q.callsOf("interrupt")).toEqual([[]]);
      expect(lastStop(s)).toMatchObject({ interrupt: "plain", unread: [] });
    }
  });

  test("case 3 (older or unknown claude, an unread message): no interrupt at all; the message is returned", async () => {
    for (const claudeVersion of ["2.1.338", null]) {
      const s = setup({ claude: { claudeVersion } });
      s.q.feed(init());
      s.q.feed(state("running"));
      await tick();
      await s.h.command({ type: "prompt", id: "c1", msg: "m-1", text: "a" } as never);
      await s.h.stop();
      expect(s.q.callsOf("interrupt")).toEqual([]);
      expect(lastStop(s)).toMatchObject({ interrupt: "none", unread: ["m-1"] });
      expect(s.q.callsOf("close").length).toBeGreaterThan(0);
    }
  });

  test("an idle session with nothing unread is closed with no interrupt at all", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    await s.h.stop();
    expect(s.q.callsOf("interrupt")).toEqual([]);
    expect(lastStop(s)).toMatchObject({ interrupt: "none", unread: [] });
  });

  test("Stop while the open question is pending withdraws it first and settles it as a rejection", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    const p = s.q.options.canUseTool!("Bash", { command: "x" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" } as never);
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    await s.h.stop();
    expect(await p).toMatchObject({ behavior: "deny" });
    expect(s.records().filter((r) => r.k === "ask-gone")).toHaveLength(1);
  });

  test("stop is idempotent and prompts after it are refused with an err record", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await Promise.all([s.h.stop(), s.h.stop()]);
    expect(s.sdk("stop")).toHaveLength(1);
    await s.h.command({ type: "prompt", id: "c9", msg: "late", text: "x" } as never);
    expect(s.records().some((r) => r.k === "err" && String(r.line).includes("after the session ended"))).toBe(true);
    expect(s.q.pushed.map((m) => m.uuid)).not.toContain("late");
  });
});

describe("commands", () => {
  test("a prompt is pushed to claude with the uuid = msg, the priority, and nothing but the text", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await s.h.command({ type: "prompt", id: "c1", msg: "m-1", text: "hello", priority: "now" } as never);
    await s.h.command({ type: "prompt", id: "c2", msg: "m-2", text: "second", priority: "bogus" } as never);
    await waitUntil(() => s.q.pushed.length === 2);
    expect(s.q.pushed[0]).toEqual({ type: "user", message: { role: "user", content: "hello" }, parent_tool_use_id: null, uuid: "m-1", priority: "now" } as unknown as never);
    expect(s.q.pushed[1]).toEqual({ type: "user", message: { role: "user", content: "second" }, parent_tool_use_id: null, uuid: "m-2" } as unknown as never);
    await s.h.stop();
  });

  test("the launch's first prompt is pushed at start", async () => {
    const s = setup({ first: { msg: "first-1", text: "start" } });
    await waitUntil(() => s.q.pushed.length === 1);
    expect(s.q.pushed[0]).toMatchObject({ uuid: "first-1", message: { content: "start" } });
    await s.h.stop();
  });

  test("set-mode, set-model, set-effort call claude and record the result; a bypass switch is refused unless launched in it", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await s.h.command({ type: "set-mode", id: "a", value: "acceptEdits" } as never);
    await s.h.command({ type: "set-model", id: "b", value: "m2" } as never);
    await s.h.command({ type: "set-effort", id: "c", value: "high" } as never);
    await s.h.command({ type: "set-mode", id: "d", value: "bypass" } as never);
    await s.h.command({ type: "set-mode", id: "e", value: "garbage" } as never);
    expect(s.q.callsOf("setPermissionMode")).toEqual([["acceptEdits"]]);
    expect(s.q.callsOf("setModel")).toEqual([["m2"]]);
    expect(s.q.callsOf("applyFlagSettings")).toEqual([[{ effortLevel: "high" }]]);
    expect(s.sdk("mode").map((e) => e.mode)).toEqual(["default", "acceptEdits"]);
    expect(s.sdk("effort")).toEqual([{ ev: "effort", effort: "high" }]);
    expect(s.records().filter((r) => r.k === "err")).toHaveLength(2);
    await s.h.stop();

    const b = setup({ claude: { mode: "bypass" } });
    b.q.feed(init());
    await tick();
    await b.h.command({ type: "set-mode", id: "a", value: "plan" } as never);
    await b.h.command({ type: "set-mode", id: "b", value: "bypass" } as never);
    expect(b.q.callsOf("setPermissionMode")).toEqual([["plan"], ["bypassPermissions"]]);
    await b.h.stop();
  });

  test("stop-task passes the id to claude", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await s.h.command({ type: "stop-task", id: "a", taskId: "t-9" } as never);
    expect(s.q.callsOf("stopTask")).toEqual([["t-9"]]);
    await s.h.stop();
  });

  test("a launch with no claude options fails with a fail record", async () => {
    const logPath = path.join(ROOT, "nolaunch.log");
    const log = openHostLog(logPath);
    const h = await createClaudeSdkMode({ query: () => { throw new Error("must not start"); } })({ launch: makeLaunch("0123456789ab", { mode: "claude-sdk" }), log, config: resolveHostConfig({}), connected: () => true, onConnectionChange: () => {} });
    await h.done;
    expect(log.lastSeq).toBe(1);
  });

  test("a query that throws at start is a fail record, not an exit", async () => {
    const logPath = path.join(ROOT, "throws.log");
    const log = openHostLog(logPath);
    const claude = buildClaudeLaunch({ mode: "ask", model: "m", effort: null, session: { id: "1", resume: false }, configDir: "/c", claudeBin: "/b", claudeVersion: "2.1.339" });
    const h = await createClaudeSdkMode({ query: () => { throw new Error("sdk refused"); } })({ launch: makeLaunch("0123456789ab", { mode: "claude-sdk", claude } as never), log, config: resolveHostConfig({}, { pipeDrainMs: 50 }), connected: () => true, onConnectionChange: () => {} });
    await h.done;
    const text = readFileSync(logPath, "utf8");
    expect(text).toContain('"k":"fail"');
    expect(text).toContain("sdk refused");
    expect(text).not.toContain('"k":"exit"');
  });
});

describe("requests about the session (docs/plans/claude-mcp-plugins-parity.md §3.3 rule 6)", () => {
  const codeOf = async (work: Promise<unknown>): Promise<string> => {
    const e = await work.then(() => null, (x: unknown) => x);
    return e instanceof ExtOpError ? e.code : `not refused: ${String(e)}`;
  };

  test("the launch hold reaches the SDK's settings by name, and nothing else does", () => {
    const hold = { settings: { disabledMcpjsonServers: ["x"], deniedMcpServers: [{ serverName: "claude.ai Acme" }] }, strict: false, pending: [] };
    const s = setup({ claude: { extHold: hold }, claudeOverride: {} });
    expect(s.q.options.settings).toEqual({
      env: { BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" },
      disabledMcpjsonServers: ["x"],
      deniedMcpServers: [{ serverName: "claude.ai Acme" }],
    } as never);
    // A key this build does not know, from a newer core's launch file, is not passed on; a hold alone is enough to set `settings`.
    const other = setup({ claudeOverride: { settings: { disabledMcpjsonServers: [], permissions: { allow: ["Bash"] } } } });
    expect(other.q.options.settings).toEqual({ disabledMcpjsonServers: [] } as never);
  });

  test("capabilities reports what the session was launched with, and what it runs", async () => {
    const hold = { settings: { disabledMcpjsonServers: ["x"] }, strict: true, pending: [], reason: "unreadable" as const };
    const s = setup({ claude: { extHold: hold, claudeVersion: null } });
    expect(await s.h.request!("capabilities", undefined)).toMatchObject({
      claudeVersion: null,
      launch: { disabledMcpjsonServers: ["x"], deniedMcpServers: [], strict: true, reason: "unreadable" },
      held: ["x"],
      hold: null,
      dynamic: [],
    });
    // The version was not known at launch: the session's own first message has it.
    s.q.feed(init({ claude_code_version: "2.1.350" }));
    await tick();
    expect(await s.h.request!("capabilities", undefined)).toMatchObject({ claudeVersion: "2.1.350" });
    await s.h.stop();
  });

  test("a request is answered while a command waits for claude, a command runs while a request waits, and neither is recorded", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    s.q.wedged.add("setModel");
    void s.h.command({ type: "set-model", id: "a", value: "m2" } as never);
    const before = s.records().length;
    const rows = await s.h.request!("status", undefined);
    expect(rows).toEqual([{ name: "acme", status: "connected", scope: "user", config: { type: "http", url: "https://acme.example.invalid/mcp", headers: { "X-Plain": "•••" } } }]);
    expect(s.records()).toHaveLength(before);

    s.q.wedged.add("mcpServerStatus");
    const waiting = s.h.request!("status", undefined);
    void s.h.command({ type: "stop-task", id: "b", taskId: "t-1" } as never);
    expect(s.q.callsOf("stopTask")).toEqual([["t-1"]]);
    s.q.rejectStatus!(new Error("Connection reset"));
    expect(await codeOf(waiting)).toBe("failed");
    await s.h.stop();
  });

  test("a request Claude has not answered keeps the session from being idle, however it ends", async () => {
    const s = setup();
    s.q.feed(init());
    s.q.feed(state("idle"));
    await waitUntil(() => !s.h.isBusy());
    s.q.wedged.add("mcpServerStatus");
    const open = s.h.request!("status", undefined);
    expect(s.h.isBusy()).toBe(true);
    expect(s.h.idleForRelease!()).toBe(false);
    s.q.rejectStatus!(new Error("Connection reset"));
    expect(await codeOf(open)).toBe("failed");
    expect(s.h.isBusy()).toBe(false);
    s.q.wedged.delete("mcpServerStatus");
    await s.h.request!("status", undefined);
    expect(s.h.idleForRelease!()).toBe(true);
    await s.h.stop();
  });

  test("no-session: after Stop began, after the end, and for a request that was open when the session ended", async () => {
    const s = setup({ interruptSettleMs: 5_000 });
    s.q.feed(init());
    s.q.feed(state("running"));
    await tick();
    s.q.wedged.add("mcpServerStatus");
    const open = s.h.request!("status", undefined);
    const stopping = s.h.stop(); // waits for the interrupted turn's result
    expect(await codeOf(s.h.request!("status", undefined))).toBe("no-session");
    expect(await codeOf(s.h.request!("capabilities", undefined))).toBe("no-session");
    expect(s.q.callsOf("mcpServerStatus")).toHaveLength(1);
    s.q.rejectStatus!(new Error("some words of Claude's"));
    expect(await codeOf(open)).toBe("no-session");
    s.q.feed(state("idle"));
    await stopping;
    expect(await codeOf(s.h.request!("status", undefined))).toBe("no-session");
  });
});

describe("Stop and commands never wait for a wedged claude", () => {
  test("every control call during Stop has a deadline; the session is closed and the stop recorded anyway", async () => {
    const s = setup({ stopCallDeadlineMs: 120 });
    s.q.feed(init());
    s.q.feed(state("running"));
    s.q.feed({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "t1", task_type: "local_bash", description: "d" }, { task_id: "t2", task_type: "local_bash", description: "d" }] });
    await waitUntil(() => s.sdk("tasks").length === 1);
    s.q.wedged.add("stopTask");
    s.q.wedged.add("interrupt");
    const started = Date.now();
    await s.h.stop();
    // two stopTask calls and one interrupt, each cut at 120 ms
    expect(Date.now() - started).toBeLessThan(2500);
    expect(s.q.callsOf("stopTask")).toEqual([["t1"], ["t2"]]);
    expect(s.q.callsOf("interrupt")).toHaveLength(1);
    expect(s.q.callsOf("close").length).toBeGreaterThan(0);
    expect(s.sdk("stop")).toHaveLength(1);
    expect(s.records().filter((r) => r.k === "err" && String(r.line).includes("did not answer")).length).toBe(3);
  });

  test("a control command returns at once, and a stop or answer behind a stuck one is not held up", async () => {
    const s = setup({ stopCallDeadlineMs: 100 });
    s.q.feed(init());
    await tick();
    s.q.wedged.add("setModel");
    const r = s.h.command({ type: "set-model", id: "a", value: "m2" } as never);
    expect(r).toBeUndefined(); // not a promise the host's serial chain would wait on
    expect(s.q.callsOf("setModel")).toEqual([["m2"]]); // but it was started, in order
    // an ask answered while the set-model is still stuck
    const p = s.q.options.canUseTool!("Bash", { command: "x" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" } as never);
    await waitUntil(() => s.records().some((r2) => r2.k === "ask"));
    expect(s.h.command({ type: "answer", id: "b", req: "r", value: { decision: "allow" } } as never)).toBeUndefined();
    expect(await p).toMatchObject({ behavior: "allow" });
    expect(s.h.command({ type: "stop-task", id: "c", taskId: "t9" } as never)).toBeUndefined();
    expect(s.h.command({ type: "set-mode", id: "d", value: "plan" } as never)).toBeUndefined();
    expect(s.h.command({ type: "set-effort", id: "e", value: "high" } as never)).toBeUndefined();
    expect(s.h.command({ type: "interrupt", id: "f" } as never)).toBeUndefined();
    await s.h.stop();
  });

  test("a failed control call is recorded as an err, off the command", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    s.q.setModel = async () => {
      throw new Error("nope");
    };
    expect(s.h.command({ type: "set-model", id: "a", value: "m2" } as never)).toBeUndefined();
    await waitUntil(() => s.records().some((r) => r.k === "err" && String(r.line).includes("set-model failed: nope")));
    await s.h.stop();
  });
});

describe("a prompt that cannot be sent is reported, not only logged", () => {
  test("after Stop began: an sdk `dropped` event names the message; after the end it says so", async () => {
    const s = setup();
    s.q.feed(init());
    await tick();
    await s.h.stop();
    await s.h.command({ type: "prompt", id: "c1", msg: "late-1", text: "x" } as never);
    expect(s.sdk("dropped")).toEqual([{ ev: "dropped", msg: "late-1", reason: "ended" }]);
    const t = setup({ stopCallDeadlineMs: 150 });
    t.q.feed(init());
    t.q.feed(state("running"));
    await tick();
    t.q.wedged.add("interrupt");
    const stopping = t.h.stop(); // in progress: stopRequested is set
    await t.h.command({ type: "prompt", id: "c1", msg: "late-2", text: "x" } as never);
    expect(t.sdk("dropped")).toEqual([{ ev: "dropped", msg: "late-2", reason: "stopping" }]);
    await stopping;
  });
});

describe("a plan approved into bypass follows the set-mode guard", () => {
  test("refused in a session not launched in bypass (the card stays open); allowed in one that was", async () => {
    const s = setup({ claude: { mode: "plan" } });
    s.q.feed(init());
    await tick();
    const p = s.q.options.canUseTool!("ExitPlanMode", { plan: "p" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" } as never);
    await waitUntil(() => s.records().some((r) => r.k === "ask"));
    await s.h.command({ type: "answer", id: "a", req: "r", value: { decision: "approve", mode: "bypass" } } as never);
    expect(s.records().some((r) => r.k === "err" && String(r.line).includes("bypass applies from the next session"))).toBe(true);
    expect(s.records().some((r) => r.k === "answered")).toBe(false);
    await s.h.command({ type: "answer", id: "b", req: "r", value: { decision: "approve", mode: "acceptEdits" } } as never); // still open
    expect(await p).toMatchObject({ behavior: "allow" });
    await s.h.stop();

    const b = setup({ claude: { mode: "bypass" } });
    b.q.feed(init());
    await tick();
    const p2 = b.q.options.canUseTool!("ExitPlanMode", { plan: "p" }, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" } as never);
    await waitUntil(() => b.records().some((r) => r.k === "ask"));
    await b.h.command({ type: "answer", id: "a", req: "r", value: { decision: "approve", mode: "bypass" } } as never);
    expect(await p2).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "setMode", mode: "bypassPermissions" }] });
    await b.h.stop();
  });
});

describe("pasted image size (the API's 5 MB is on the base64 text)", () => {
  const png = (bytes: number): Buffer => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(bytes - 8)]);

  test("the raw cap is 3.75 MB: a 3.8 MB file is refused, a 3.7 MB one attached", () => {
    const big = path.join(ROOT, "big.png");
    const ok = path.join(ROOT, "ok.png");
    writeFileSync(big, png(3_800_000));
    writeFileSync(ok, png(3_700_000));
    expect(readImageBlock(big)).toBeNull();
    const block = readImageBlock(ok);
    expect(block?.source.media_type).toBe("image/png");
    expect(block!.source.data.length).toBeLessThan(5_000_000); // the base64 text is under the API limit
  });

  test("a file that grows after the size check is bounded: at most the cap plus one byte is read", () => {
    const f = path.join(ROOT, "grows.png");
    writeFileSync(f, png(3_000_000));
    // it passes the size check at open, then an agent appends 2 MB before the bytes are read
    expect(readImageBlock(f, () => appendFileSync(f, Buffer.alloc(2_000_000)))).toBeNull();
    const small = path.join(ROOT, "stays.png");
    writeFileSync(small, png(1000));
    expect(readImageBlock(small, () => {})).not.toBeNull();
  });
});
