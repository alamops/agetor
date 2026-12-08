// GitHub Copilot over the agent host (docs/plans/agent-host-claude-sdk.md T52): the launch it builds against the
// one `copilot-tmux.ts` builds (its shell guards run for real), the parser against `mapCopilotEvent`, and whole
// turns of the T24 copilot stub through a real host process: success, long output, a crash, a stop, a core that
// goes away and comes back.

// POSIX-only: real host processes, tmux and shell stubs, process groups. Windows skips explicitly.
const WINDOWS = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Pinned before anything else loads (CLAUDE.md): nothing here may touch the real home or data dir.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "cpe-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });

const { buildCopilotHostLaunch, createCopilotAdapter, createCopilotParser, reattachCopilotOnHost, spawnCopilotOnHost } = await import("./copilot-exec.ts");
const { copilotPromptPath, copilotUsagePath, createCopilotMapCtx, mapCopilotEvent, spawnCopilotViaTmux } = await import("./copilot-tmux.ts");
const { OneshotHostLostError, createOneshotRun, findHostsOfRun } = await import("./oneshot-host.ts");
const { oneshotStubArgv } = await import("./fixtures/oneshot/index.ts");
const { readLogFrom } = await import("./host/client.ts");
const { makeDataDir, pidAlive, readState, waitUntil } = await import("./host/host-test-util.ts");
const { coreSpawn } = await import("./core-spawn.ts");
const { FX_USAGE_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
const { COPILOT_LOGIN_STATUS_TEXT, COPILOT_PLAN_TOOL_NAME } = await import("./copilot-tmux.ts");
type HostRecord = import("./host/protocol.ts").HostRecord;
type RunEventStream = import("../shared/types.ts").RunEventStream;
type CopilotSubagentSink = import("./copilot-tmux.ts").CopilotSubagentSink;

const dirs: string[] = [];
const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

let counter = 0;
const uid = (what: string): string => `${what}-${process.pid}-${(counter += 1)}`;

function dataDir(): string {
  const d = makeDataDir("cph-");
  dirs.push(d);
  return d;
}

type Row = { stream: RunEventStream; data: string; id: string | undefined };
function collector() {
  const rows: Row[] = [];
  return { rows, onChunk: (stream: RunEventStream, data: string, id?: string) => rows.push({ stream, data, id }) };
}
const withoutRun = (rows: Row[], runId: string): Row[] => rows.map((r) => ({ ...r, id: r.id?.replaceAll(runId, "RUN") }));

type SinkCall = { m: string; args: unknown[] };
function recordingSink(): { sink: CopilotSubagentSink; calls: SinkCall[] } {
  const calls: SinkCall[] = [];
  const rec = (m: string) => (...args: unknown[]) => void calls.push({ m, args });
  return { calls, sink: { started: rec("started"), event: rec("event"), settled: rec("settled"), settleAll: rec("settleAll") } as CopilotSubagentSink };
}
const sinkNormalized = (calls: SinkCall[], runId: string): unknown => JSON.parse(JSON.stringify(calls).replaceAll(runId, "RUN"));

const FAST_HOST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "300", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const stubDir = mkdtempSync(path.join(tmpdir(), "cps-"));
dirs.push(stubDir);

const SESSION = "6c7f8b63-1e1f-4a5b-b2ea-23456789abcd";
const COPILOT_HOME = path.join(ROOT, "copilot-home");
/** The argv shape `buildCommand` builds for copilot (agents.ts), with the stub as the binary. */
const stubArgv = (runId: string, ...extra: string[]): string[] => [
  ...oneshotStubArgv("copilot"), "--output-format", "json", "--no-color", "--no-ask-user", "--session-id", SESSION, "--model", "auto", "--mode", "interactive",
  ...extra, "--usage-output-file", copilotUsagePath(runId),
];
const scriptArgv = (script: string, ...args: string[]): string[] => [process.execPath, script, ...args];

interface Turn {
  dd: string;
  taskId: string;
  runId: string;
  rows: Row[];
  sessions: string[];
  launched: number;
  hostIds: string[];
  sink: ReturnType<typeof recordingSink>;
  agent: Awaited<ReturnType<typeof spawnCopilotOnHost>>;
}

interface TurnOver {
  argv?: string[];
  prompt?: string;
  env?: Record<string, string>;
  runId?: string;
  taskId?: string;
  mode?: string | null;
  model?: string | null;
  strip?: string[];
  hostEnv?: Record<string, string>;
  lingerGraceMs?: number;
}

async function startTurn(dd: string, over: TurnOver = {}): Promise<Turn> {
  const c = collector();
  const runId = over.runId ?? uid("run");
  const turn: Turn = { dd, taskId: over.taskId ?? uid("task"), runId, rows: c.rows, sessions: [], launched: 0, hostIds: [], sink: recordingSink(), agent: null as never };
  turn.agent = await spawnCopilotOnHost({
    dataDir: dd,
    taskId: turn.taskId,
    runId,
    argv: over.argv ?? stubArgv(runId),
    env: { ONESHOT_STUB_STATE_DIR: stubDir, ONESHOT_STUB_LOG: path.join(dd, "stub.log"), COPILOT_HOME, ...over.env },
    cwd: dd,
    promptText: over.prompt ?? "say hello",
    messageId: uid("msg"),
    onChunk: c.onChunk,
    sessionId: SESSION,
    copilotHome: COPILOT_HOME,
    mode: over.mode === undefined ? "auto" : over.mode,
    model: over.model === undefined ? "claude-sonnet-5.5" : over.model,
    stripClassicTokens: over.strip ?? [],
    onSubagent: turn.sink.sink,
    onSessionId: (id) => turn.sessions.push(id),
    onLaunched: () => (turn.launched += 1),
    onHostId: (id) => turn.hostIds.push(id),
    lingerGraceMs: over.lingerGraceMs,
    host: { hostEnv: { ...FAST_HOST_ENV, AGETOR_HOST_TMP_BASE: dd, ...over.hostEnv }, launchWaitMs: 30_000 },
  });
  cleanups.push(() => turn.agent.detach());
  return turn;
}

const stubLog = (dd: string): Array<{ argv: string[]; stdin: string | null; env: Record<string, string | boolean> }> =>
  readFileSync(path.join(dd, "stub.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as never);

const launchedPid = (dd: string, hostId: string): number => (readLogFrom(dd, hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;
const cmdTypes = (dd: string, hostId: string): string[] => readLogFrom(dd, hostId).records.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type);
const usageText = (runId: string): string => `${FX_USAGE_STATUS_PREFIX}${JSON.stringify({ turn: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 60 } })}`;

// ---------------------------------------------------------------------------------------------------------
// The launch: argv, environment and stdin are what copilot-tmux.ts makes, guards included
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("the launch is the one copilot-tmux.ts makes", () => {
  const binDir = mkdtempSync(path.join(tmpdir(), "cpt-"));
  dirs.push(binDir);
  const tmuxLog = path.join(binDir, "argv.jsonl");
  const fakeTmux = path.join(binDir, "tmux");
  writeFileSync(
    fakeTmux,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(tmuxLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(1);\n`,
  );
  chmodSync(fakeTmux, 0o755);

  interface Input {
    argv: string[];
    env: Record<string, string>;
    promptText: string;
    mode: string | null;
    strip: string[];
  }

  /** What `spawnCopilotViaTmux` hands tmux: the argv, the `-e` pairs, the prompt file, and the environment the pane's SHELL leaves the process with (its script is run for real). */
  async function viaTmux(input: Input, paneEnv: Record<string, string | undefined>) {
    writeFileSync(tmuxLog, "");
    const runId = uid("tmux-run");
    const prev = process.env.AGETOR_TMUX_BIN;
    process.env.AGETOR_TMUX_BIN = fakeTmux;
    try {
      await spawnCopilotViaTmux({
        taskId: uid("tmux-task"), runId, argv: input.argv, env: input.env, cwd: "/tmp", promptText: input.promptText, onChunk: () => {},
        sessionId: SESSION, copilotHome: COPILOT_HOME, mode: input.mode, model: null, stripClassicTokens: input.strip,
      }).then(
        () => {
          throw new Error("the fake tmux was supposed to refuse the session");
        },
        (e: unknown) => expect(String(e)).toContain("failed to start GitHub Copilot session"),
      );
    } finally {
      if (prev === undefined) delete process.env.AGETOR_TMUX_BIN;
      else process.env.AGETOR_TMUX_BIN = prev;
    }
    const call = readFileSync(tmuxLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).find((a) => a.includes("new-session"))!;
    const dash = call.indexOf("--", call.indexOf("-c") + 2);
    const tail = call.slice(dash + 1);
    expect(tail.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(tail[3]).toBe("sh");
    const script = tail[2]!;
    const e: Record<string, string> = {};
    for (let i = 0; i < call.length; i += 1) if (call[i] === "-e") {
      const pair = call[i + 1]!;
      e[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
    }
    // Run the pane's own script with a program that prints its environment instead of copilot: the guards are the shell's.
    const dump = coreSpawn(["sh", "-c", script, "sh", process.execPath, "-e", "console.log(JSON.stringify(process.env))"], {
      cwd: process.cwd(),
      env: { ...paneEnv, ...e } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    await dump.exited;
    const logFile = /> '([^']+\.jsonl)' 2>&1/.exec(script)![1]!;
    const effective = JSON.parse(readFileSync(logFile, "utf8").trim().split("\n").at(-1)!) as Record<string, string>;
    return { argv: tail.slice(4), dashE: e, stdin: readFileSync(copilotPromptPath(runId), "utf8"), effective };
  }

  /** Variables the shell that runs the pane's script sets for itself. */
  const SHELL_MANAGED = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
  const PROMPTS = ["say hello", "multi\nline\n  with 'quotes', \"double\", $HOME, `ticks`, \\ and unicode é 😀\n", "", "no trailing newline -"];

  interface Case {
    name: string;
    mode: string | null;
    env: Record<string, string>;
    process: Record<string, string>;
    strip: string[];
    expectGone: string[];
    expectKept: string[];
  }
  const CASES: Case[] = [
    {
      name: "auto: a classic GH_TOKEN of the process is dropped, a fine-grained GITHUB_TOKEN stays, COPILOT_ALLOW_ALL from the harness stays",
      mode: "auto", env: { COPILOT_HOME: "/h/copilot", COPILOT_ALLOW_ALL: "true" }, process: { GH_TOKEN: "ghp_classic0123456789", GITHUB_TOKEN: "github_pat_fine0123456789" },
      strip: ["GH_TOKEN", "GITHUB_TOKEN"], expectGone: ["GH_TOKEN"], expectKept: ["GITHUB_TOKEN", "COPILOT_ALLOW_ALL"],
    },
    {
      name: "plan: an ambient COPILOT_ALLOW_ALL is removed",
      mode: "plan", env: { COPILOT_HOME: "/h/copilot" }, process: { COPILOT_ALLOW_ALL: "true" }, strip: ["GH_TOKEN"], expectGone: ["COPILOT_ALLOW_ALL"], expectKept: ["COPILOT_HOME"],
    },
    {
      name: "ask: the same, whatever the mode id is called",
      mode: "ask", env: {}, process: { COPILOT_ALLOW_ALL: "true" }, strip: [], expectGone: ["COPILOT_ALLOW_ALL"], expectKept: [],
    },
    {
      name: "no mode at all: fail closed, an ambient COPILOT_ALLOW_ALL is removed",
      mode: null, env: {}, process: { COPILOT_ALLOW_ALL: "true" }, strip: [], expectGone: ["COPILOT_ALLOW_ALL"], expectKept: [],
    },
    {
      name: "a value the harness env sets explicitly wins, in any mode",
      mode: "plan", env: { COPILOT_ALLOW_ALL: "false" }, process: { COPILOT_ALLOW_ALL: "true" }, strip: [], expectGone: [], expectKept: ["COPILOT_ALLOW_ALL"],
    },
    {
      name: "a classic token the harness env sets is not in the strip list and stays",
      mode: "auto", env: { GH_TOKEN: "ghp_harnessset012345" }, process: { GH_TOKEN: "ghp_classic0123456789" }, strip: ["GITHUB_TOKEN"], expectGone: [], expectKept: ["GH_TOKEN"],
    },
    {
      name: "a token that merely contains ghp_ is not a classic token",
      mode: "auto", env: {}, process: { GH_TOKEN: "xghp_notclassic01234", GITHUB_TOKEN: "ghp_" }, strip: ["GH_TOKEN", "GITHUB_TOKEN"], expectGone: ["GITHUB_TOKEN"], expectKept: ["GH_TOKEN"],
    },
  ];

  for (const c of CASES) {
    test(`${c.name}: the same argv, environment and stdin, for every prompt`, async () => {
      const saved: Record<string, string | undefined> = {};
      for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "COPILOT_ALLOW_ALL"]) {
        saved[k] = process.env[k];
        delete process.env[k];
      }
      Object.assign(process.env, c.process);
      try {
        const processEnv = { ...process.env };
        for (const promptText of PROMPTS) {
          const input: Input = { argv: stubArgv("r"), env: { ...c.env }, promptText, mode: c.mode, strip: c.strip };
          const tmux = await viaTmux(input, processEnv);
          const host = buildCopilotHostLaunch({ argv: input.argv, env: { ...c.env }, promptText, mode: c.mode, stripClassicTokens: c.strip }, processEnv);
          expect(host.argv).toEqual(tmux.argv);
          expect(host.stdin).toBe(tmux.stdin);
          expect(host.stdin).toBe(promptText); // byte for byte, no newline added
          // The environment the agent gets is the one the pane's shell left, name for name.
          expect(Object.keys(host.env).length).toBeGreaterThan(3);
          for (const [k, v] of Object.entries(host.env)) if (!SHELL_MANAGED.has(k)) expect(tmux.effective[k]).toBe(v);
          for (const k of c.expectGone) {
            expect(tmux.effective[k]).toBeUndefined();
            expect(host.env[k]).toBeUndefined();
          }
          for (const k of c.expectKept) expect(host.env[k]).toBeDefined();
          expect(host.env.AGETOR_API_TOKEN).toBeUndefined();
        }
      } finally {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  }

  test("the guards are real: without them the same environment keeps the classic token and the allow-all", () => {
    const processEnv = { PATH: "/usr/bin", GH_TOKEN: "ghp_classic0123456789", COPILOT_ALLOW_ALL: "true" };
    const guarded = buildCopilotHostLaunch({ argv: ["copilot"], env: {}, promptText: "", mode: "plan", stripClassicTokens: ["GH_TOKEN"] }, processEnv);
    expect(guarded.env).toEqual({ PATH: "/usr/bin" });
    const unguarded = buildCopilotHostLaunch({ argv: ["copilot"], env: {}, promptText: "", mode: "auto", stripClassicTokens: [] }, processEnv);
    expect(unguarded.env).toEqual(processEnv);
  });

  test("a bad variable name or an empty argv is refused, as buildCopilotShellCommand refuses them", () => {
    expect(() => buildCopilotHostLaunch({ argv: ["copilot"], env: {}, promptText: "", mode: "auto", stripClassicTokens: ["A B"] })).toThrow(/invalid env var name/);
    expect(() => buildCopilotHostLaunch({ argv: ["copilot"], env: {}, promptText: "", mode: "auto", stripClassicTokens: ["GH_TOKEN; rm -rf /"] })).toThrow(/invalid env var name/);
    expect(() => buildCopilotHostLaunch({ argv: [], env: {}, promptText: "", mode: "auto", stripClassicTokens: [] })).toThrow(/empty/);
  });

  test("the GitHub tokens the agent gets are handed to the host to remove from its log; short values are not", () => {
    const processEnv = { PATH: "/usr/bin", GH_TOKEN: "github_pat_secretvalue1", GITHUB_TOKEN: "short", COPILOT_GITHUB_TOKEN: "github_pat_secretvalue1" };
    const launch = buildCopilotHostLaunch({ argv: ["copilot"], env: { COPILOT_HOME: "/h" }, promptText: "", mode: "auto", stripClassicTokens: [] }, processEnv);
    expect(launch.redact).toEqual(["github_pat_secretvalue1"]);
    expect(launch.argv.join(" ")).not.toContain("secretvalue");
    // a classic token that was stripped is not in the environment, so there is nothing of it to redact
    const stripped = buildCopilotHostLaunch({ argv: ["copilot"], env: {}, promptText: "", mode: "auto", stripClassicTokens: ["GH_TOKEN"] }, { GH_TOKEN: "ghp_classic0123456789" });
    expect(stripped.redact).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The parser is copilot-tmux.ts's
// ---------------------------------------------------------------------------------------------------------

describe("the parser", () => {
  const TURN_STARTED = Date.now() - 5000;
  const base = (over: Partial<Parameters<typeof createCopilotParser>[0]> = {}) => ({
    runId: "run-p", model: "auto", mode: "auto", sessionId: SESSION, copilotHome: COPILOT_HOME, turnStartedAt: TURN_STARTED, usagePath: path.join(ROOT, "nope.usage.json"), ...over,
  });
  const ev = (type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): string => JSON.stringify({ type, data, id: `id-${type}-${Math.random()}`, timestamp: "t", parentId: null, ...extra });
  const LINES = [
    ev("user.message", { content: "hi" }),
    ev("assistant.reasoning", { content: "hmm" }),
    ev("tool.execution_start", { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } }),
    ev("tool.execution_complete", { toolCallId: "c1", success: true, result: { content: "a" } }),
    ev("session.warning", { message: "careful" }),
    ev("assistant.message", { messageId: "m1", content: "done", model: "claude-sonnet-5.5" }),
    "plain text on the stream",
    JSON.stringify({ type: "result", sessionId: "sess-res", exitCode: 0, usage: {} }),
  ];

  test("every line gives the chunks and the verdict mapCopilotEvent gives; the id is the runner's; the session id is the result's", () => {
    const ctx = createCopilotMapCtx({ runId: "run-p", model: "auto", mode: "auto", turnStartedAt: TURN_STARTED });
    const direct: Array<{ stream: RunEventStream; data: string }> = [];
    const verdicts = LINES.map((l, i) => {
      const r = mapCopilotEvent(l, i + 1, ctx);
      for (const c of r.chunks) direct.push({ stream: c.stream, data: c.data });
      return r;
    });
    const parser = createCopilotParser(base());
    const rows: Row[] = [];
    const results = LINES.map((l) => parser.line("out", l, (stream, data, key) => rows.push({ stream, data, id: key })));
    expect(rows.map(({ stream, data }) => ({ stream, data }))).toEqual(direct);
    expect(direct.length).toBeGreaterThan(5);
    expect(rows.every((r) => r.id === undefined)).toBe(true);
    expect(results.map((r) => r && r.sessionId)).toEqual(verdicts.map((v) => v.sessionId));
    expect(results.at(-1)).toEqual({ sessionId: "sess-res" });
    expect(parser.finished).toBeUndefined(); // settled at the exit, where the usage file is
  });

  test("a line that is not an event is a stderr chunk, the login line comes once; blank lines are dropped", () => {
    const parser = createCopilotParser(base());
    const got: string[] = [];
    for (const l of ["  Error: No authentication information found.  ", "", "   ", "Run 'copilot login'", "No authentication information found"]) {
      parser.line("err", l, (stream, data) => got.push(`${stream}:${data}`));
    }
    expect(got).toEqual([
      "stderr:Error: No authentication information found.",
      `status:${COPILOT_LOGIN_STATUS_TEXT}`,
      "stderr:Run 'copilot login'",
      "stderr:No authentication information found",
    ]);
  });

  async function exitOf(lines: string[], info: { code: number | null; signal?: string | null; stopped?: boolean }, over: Partial<Parameters<typeof createCopilotParser>[0]> = {}) {
    const p = createCopilotParser(base(over));
    const out: Array<{ stream: string; data: string; key: string | undefined }> = [];
    for (const l of lines) p.line("out", l, () => {});
    const code = await p.exit({ code: info.code, signal: info.signal ?? null, stopped: info.stopped ?? false }, (stream, data, key) => out.push({ stream, data, key }));
    return { code, out };
  }
  const RESULT = (exitCode: number, extra: Record<string, unknown> = {}): string => JSON.stringify({ type: "result", sessionId: SESSION, exitCode, ...extra });

  test("the code: result's wins, a non-zero exit turns a result of 0 into a failure, no result reads the exit code, exit 0 with no result is as the tmux driver took it", async () => {
    expect((await exitOf([RESULT(0)], { code: 0 })).code).toBe(0);
    expect((await exitOf([RESULT(0)], { code: null, signal: "SIGINT", stopped: true })).code).toBe(0);
    expect((await exitOf([RESULT(2)], { code: 0 })).code).toBe(2);
    expect((await exitOf([RESULT(0)], { code: 9 })).code).toBe(9);
    expect((await exitOf([], { code: 7 })).code).toBe(7);
    expect((await exitOf([], { code: 0 })).code).toBe(0);
    expect((await exitOf([ev("abort", { reason: "user" }), RESULT(0)], { code: 0 })).code).toBe(1); // an abort nobody asked for is a failure
  });

  test("killed by a signal with no result: the sentinel; a Stop adds none and reads no usage; an exit code adds none", async () => {
    const killed = await exitOf([ev("user.message", {})], { code: null, signal: "SIGKILL" });
    expect(killed.code).toBe(1);
    expect(killed.out).toHaveLength(1);
    expect(killed.out[0]!.stream).toBe("status");
    expect(killed.out[0]!.data.startsWith(SESSION_DIED_STATUS_PREFIX)).toBe(true);
    const usage = path.join(ROOT, "stopped.usage.json");
    writeFileSync(usage, JSON.stringify({ modelMetrics: { m: { usage: { inputTokens: 5 } } } }));
    const stopped = await exitOf([], { code: null, signal: "SIGINT", stopped: true }, { usagePath: usage });
    expect(stopped).toEqual({ code: 1, out: [] });
    expect((await exitOf([ev("user.message", {})], { code: 3 })).out).toEqual([]);
  });

  test("the usage file is read at the exit into one sentinel row with a fixed id, in the order usage, plan, settleAll", async () => {
    const usage = path.join(ROOT, "ok.usage.json");
    writeFileSync(usage, JSON.stringify({ modelMetrics: { a: { usage: { inputTokens: 100, outputTokens: 10 } }, b: { usage: { inputTokens: 20, cacheReadTokens: 5 } } }, totalNanoAiu: 5 }));
    const order: string[] = [];
    const sink = { started() {}, event() {}, settled() {}, settleAll: (s: string) => order.push(`settleAll:${s}`) } as unknown as CopilotSubagentSink;
    const plan = ev("exit_plan_mode.requested", { planContent: "# Plan\n1. go\n" }, { ephemeral: true });
    const p = createCopilotParser(base({ usagePath: usage, mode: "plan", sink }));
    for (const l of [plan, RESULT(0)]) p.line("out", l, () => {});
    const out: Array<{ stream: string; data: string; key: string | undefined }> = [];
    expect(await p.exit({ code: 0, signal: null, stopped: false }, (stream, data, key) => { order.push(key ?? stream); out.push({ stream, data, key }); })).toBe(0);
    expect(order).toEqual(["usage", "plan", "settleAll:completed"]);
    expect(out[0]).toEqual({ stream: "status", data: `${FX_USAGE_STATUS_PREFIX}${JSON.stringify({ turn: { inputTokens: 120, outputTokens: 10, cacheReadTokens: 5 } })}`, key: "usage" });
    expect(out[1]!.stream).toBe("tool_use");
    expect(JSON.parse(out[1]!.data)).toMatchObject({ id: "copilot-plan:run-p", name: COPILOT_PLAN_TOOL_NAME, input: { plan: "# Plan\n1. go\n" } });
    expect(out[1]!.key).toBe("plan");
  });

  test("a plan is only for a successful Plan-mode turn; a failed turn orphans its subagents; a missing or hostile usage file is no usage", async () => {
    const plan = ev("exit_plan_mode.requested", { planContent: "# Plan" }, { ephemeral: true });
    expect((await exitOf([plan, RESULT(0)], { code: 0 }, { mode: "auto" })).out).toEqual([]);
    expect((await exitOf([plan, RESULT(1)], { code: 1 }, { mode: "plan" })).out).toEqual([]);
    const link = path.join(ROOT, "link.usage.json");
    writeFileSync(path.join(ROOT, "target.usage.json"), JSON.stringify({ modelMetrics: { a: { usage: { inputTokens: 1 } } } }));
    if (!existsSync(link)) coreSpawn(["ln", "-s", path.join(ROOT, "target.usage.json"), link], { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    await waitUntil(() => existsSync(link), 5000, "the link");
    expect((await exitOf([RESULT(0)], { code: 0 }, { usagePath: link })).out).toEqual([]); // a link is never followed
    const calls: string[] = [];
    const sink = { started() {}, event() {}, settled() {}, settleAll: (s: string) => calls.push(s) } as unknown as CopilotSubagentSink;
    await exitOf([RESULT(1)], { code: 1 }, { sink });
    await exitOf([RESULT(0)], { code: 0 }, { sink });
    await exitOf([], { code: null, signal: "SIGINT", stopped: true }, { sink });
    expect(calls).toEqual(["orphaned", "completed", "orphaned"]);
  });

  test("a fail record: the message is a stderr row, code 1", () => {
    const p = createCopilotParser(base());
    const out: string[] = [];
    expect(p.fail!("could not start", (stream, data) => out.push(`${stream}:${data}`))).toBe(1);
    expect(out).toEqual(["stderr:failed to start copilot: could not start"]);
  });

  test("subagent events go to the sink with an id that holds the run and the line, never the event's own; the same lines give the same calls", () => {
    const lines = [
      ev("subagent.started", { toolCallId: "sa1", agentName: "explore", agentDescription: "look" }),
      ev("tool.execution_start", { toolCallId: "c9", toolName: "grep", arguments: {}, parentToolCallId: "sa1" }),
      ev("tool.execution_complete", { toolCallId: "c9", success: true, result: { content: "x" }, parentToolCallId: "sa1" }),
      ev("subagent.completed", { toolCallId: "sa1" }),
      ev("assistant.message", { messageId: "m1", content: "ok" }),
    ];
    const play = () => {
      const { sink, calls } = recordingSink();
      const p = createCopilotParser(base({ sink }));
      const rows: string[] = [];
      for (const l of lines) p.line("out", l, (_s, d) => rows.push(d));
      return { calls, rows };
    };
    const a = play();
    expect(a.calls.map((c) => c.m)).toEqual(["started", "event", "event", "settled"]);
    const ids = a.calls.filter((c) => c.m === "event").map((c) => c.args[3]);
    expect(ids).toEqual(["copilot:run-p:sub:2:0", "copilot:run-p:sub:3:0"]);
    expect(a.rows).toEqual(["ok"]); // the nested rows are not on the main stream
    expect(play().calls).toEqual(a.calls);
  });

  test("a sink that throws costs its call, not the line or the run", () => {
    const sink = { started() { throw new Error("boom"); }, event() {}, settled() {}, settleAll() {} } as unknown as CopilotSubagentSink;
    const p = createCopilotParser(base({ sink }));
    const rows: string[] = [];
    const quiet = console.error;
    console.error = () => {};
    try {
      p.line("out", ev("subagent.started", { toolCallId: "s", agentName: "a" }), () => {});
      p.line("out", ev("assistant.message", { messageId: "m", content: "after" }), (_s, d) => rows.push(d));
    } finally {
      console.error = quiet;
    }
    expect(rows).toEqual(["after"]);
  });

  test("after the result, the abort and second result a Stop draws out of a lingering copilot are not part of the turn", async () => {
    const out: string[] = [];
    const p = createCopilotParser(base());
    for (const l of [ev("assistant.message", { messageId: "m", content: "answer" }), RESULT(0), ev("abort", { reason: "user_abort" }), RESULT(0)]) p.line("out", l, (_s, d) => out.push(d));
    expect(out).toEqual(["answer"]);
    expect(await p.exit({ code: 0, signal: null, stopped: true }, () => {})).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Whole turns through a real host
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("a turn through a real host (the T24 copilot stub)", () => {
  test("success: the prompt arrives on stdin as is, rows have ids of the new shape, usage has a fixed id, the session id is saved, the host id and launch are reported", async () => {
    const dd = dataDir();
    const prompt = "say hello\nsecond line with 'quotes' é";
    const t = await startTurn(dd, { prompt, model: "auto" });
    expect(await t.agent.done).toBe(0);
    const calls = stubLog(dd);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.stdin).toBe(prompt);
    expect(calls[0]!.argv).toEqual(stubArgv(t.runId).slice(2));
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toEqual(["status:GitHub Copilot auto picked claude-sonnet-5.5", "assistant:Hello from the copilot stub.", `status:${usageText(t.runId)}`]);
    // both rows come from one record: its sequence number, then 0 and 1
    const seqOf = (id: string | undefined, index: number): string => new RegExp(`^copilot:${t.runId}:(\\d+):${index}$`).exec(id ?? "")![1]!;
    expect(seqOf(t.rows[0]!.id, 0)).toBe(seqOf(t.rows[1]!.id, 1));
    expect(t.rows[2]!.id).toBe(`copilot:${t.runId}:usage`);
    expect(t.sessions).toEqual([SESSION, SESSION].slice(0, t.sessions.length)); // the launch's, and the result's (the same id)
    expect(new Set(t.sessions)).toEqual(new Set([SESSION]));
    expect(t.launched).toBe(1);
    expect(t.hostIds).toEqual([t.agent.hostId]);
    expect(t.sink.calls.map((c) => `${c.m}:${String(c.args[0])}`)).toEqual(["settleAll:completed"]);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs[0]).toMatchObject({ k: "cmd", type: "prompt" });
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(await findHostsOfRun(dd, t.runId)).toEqual([t.agent.hostId]);
    expect(existsSync(copilotUsagePath(t.runId))).toBe(true); // the folder was made for copilot to write into
  });

  test("the agent runs with the environment the launch built: the guards applied, the pins kept", async () => {
    const dd = dataDir();
    const savedGh = process.env.GH_TOKEN;
    const savedAll = process.env.COPILOT_ALLOW_ALL;
    process.env.GH_TOKEN = "ghp_classictokenvalue123";
    process.env.COPILOT_ALLOW_ALL = "true";
    try {
      const plan = await startTurn(dd, { mode: "plan", strip: ["GH_TOKEN"] });
      await plan.agent.done;
      const auto = await startTurn(dd, { mode: "auto", strip: [], env: { COPILOT_ALLOW_ALL: "true" } });
      await auto.agent.done;
      const [a, b] = stubLog(dd);
      expect(a!.env.COPILOT_HOME).toBe(COPILOT_HOME);
      expect(a!.env.COPILOT_ALLOW_ALL).toBeUndefined(); // an ambient allow-all outside Auto is gone
      expect(a!.env.GH_TOKEN).toBeUndefined(); // the classic token is gone
      expect(b!.env.GH_TOKEN).toBe(true); // not in this turn's strip list: still there (the stub logs only that it is set)
      expect(b!.env.COPILOT_ALLOW_ALL).toBe("true");
    } finally {
      if (savedGh === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = savedGh;
      if (savedAll === undefined) delete process.env.COPILOT_ALLOW_ALL;
      else process.env.COPILOT_ALLOW_ALL = savedAll;
    }
  });

  test("a GitHub token the agent echoes is redacted in the log, and never in argv", async () => {
    const dd = dataDir();
    const script = path.join(dd, "echo-token.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'const line = (o: unknown) => Bun.write(Bun.stdout, JSON.stringify(o) + "\\n");',
        'await line({ type: "assistant.message", id: "a", data: { messageId: "m", content: "token=" + process.env.GH_TOKEN } });',
        'await line({ type: "result", sessionId: "s", exitCode: 0 });',
        "",
      ].join("\n"),
    );
    const token = "github_pat_s3cr3t0123456789";
    const t = await startTurn(dd, { argv: scriptArgv(script), env: { GH_TOKEN: token } });
    expect(await t.agent.done).toBe(0);
    expect(t.rows.map((r) => r.data)).toEqual(["token=[redacted]"]);
    expect(JSON.stringify(readLogFrom(dd, t.agent.hostId).records)).not.toContain(token);
  });

  test("Plan mode: the plan chunk of the turn, with a fixed id, before the subagents are settled", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { mode: "plan", prompt: "plan it __stub_plan__", argv: stubArgv("x", "--mode", "plan") });
    expect(await t.agent.done).toBe(0);
    const plan = t.rows.find((r) => r.stream === "tool_use")!;
    expect(plan.id).toBe(`copilot:${t.runId}:plan`);
    expect(JSON.parse(plan.data)).toMatchObject({ name: COPILOT_PLAN_TOOL_NAME, input: { plan: "# Stub plan\n\n1. Inspect\n2. Change\n3. Test\n" } });
    expect(t.rows.map((r) => r.stream)).toEqual(["assistant", "status", "tool_use"]);
  });

  test("long output: every row has its own id and all of it arrives in order", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "go __stub_long__" });
    expect(await t.agent.done).toBe(0);
    const text = t.rows.filter((r) => r.stream === "assistant");
    expect(text).toHaveLength(300);
    expect(text.map((r) => r.data.split(":")[0])).toEqual(Array.from({ length: 300 }, (_, i) => `line ${i}`));
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(t.rows.length);
    expect(text.reduce((n, r) => n + r.data.length, 0)).toBeGreaterThan(100_000);
  });

  test("a crash with an exit code: the output so far, the stderr line (with an id), the real code; no usage, subagents orphaned", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_crash_7__" });
    expect(await t.agent.done).toBe(7);
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toEqual(["assistant:working on it", "stderr:copilot stub: crashed"]);
    expect(t.rows.every((r) => r.id !== undefined)).toBe(true);
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(2);
    expect(t.sink.calls.map((c) => `${c.m}:${String(c.args[0])}`)).toEqual(["settleAll:orphaned"]);
  });

  test("not logged in: the stderr block, the login line once, code 1; silent exit 0 is success as the tmux driver took it", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_error__" });
    expect(await t.agent.done).toBe(1);
    expect(t.rows.filter((r) => r.data === COPILOT_LOGIN_STATUS_TEXT)).toHaveLength(1);
    expect(t.rows.filter((r) => r.stream === "stderr").length).toBeGreaterThan(3);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    const silent = await startTurn(dd, { prompt: "__stub_silent__" });
    expect(await silent.agent.done).toBe(0);
    expect(silent.rows).toEqual([]);
  });

  test("a permission the CLI denies is a failed tool row, the turn still succeeds", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_permission__", mode: "ask" });
    expect(await t.agent.done).toBe(0);
    const result = t.rows.find((r) => r.stream === "tool_result")!;
    expect(JSON.parse(result.data)).toMatchObject({ toolUseId: "call_1", isError: true });
  });

  test("a subagent's rows go to the sink with ids of this run, and the replay of the log calls it again with the same ones", async () => {
    const dd = dataDir();
    const script = path.join(dd, "subagent-copilot.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'const ev = (type: string, data: object) => Bun.write(Bun.stdout, JSON.stringify({ type, data, id: crypto.randomUUID(), timestamp: "t", parentId: null }) + "\\n");',
        'await ev("subagent.started", { toolCallId: "sa1", agentName: "explore", agentDescription: "look around" });',
        'await ev("tool.execution_start", { toolCallId: "c1", toolName: "grep", arguments: { q: "x" }, parentToolCallId: "sa1" });',
        'await ev("tool.execution_complete", { toolCallId: "c1", success: true, result: { content: "hit" }, parentToolCallId: "sa1" });',
        'await ev("subagent.completed", { toolCallId: "sa1" });',
        'await ev("assistant.message", { messageId: "m", content: "found it" });',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "result", sessionId: "s", exitCode: 0 }) + "\\n");',
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script) });
    expect(await t.agent.done).toBe(0);
    expect(t.rows.map((r) => r.data)).toEqual(["found it"]);
    const names = t.sink.calls.map((c) => c.m);
    expect(names).toEqual(["started", "event", "event", "settled", "settleAll"]);
    const eventIds = t.sink.calls.filter((c) => c.m === "event").map((c) => c.args[3] as string);
    expect(eventIds.every((i) => i.startsWith(`copilot:${t.runId}:sub:`))).toBe(true);
    expect(new Set(eventIds).size).toBe(2);
    // the log replayed by a new driver: the same calls, the same ids
    const again = recordingSink();
    const c = collector();
    const back = await reattachCopilotOnHost({
      dataDir: dd, runId: t.runId, sessionId: SESSION, copilotHome: COPILOT_HOME, mode: "auto", model: "claude-sonnet-5.5", turnStartedAt: Date.now() - 60_000, onChunk: c.onChunk, onSubagent: again.sink,
    });
    expect(await back!.done).toBe(0);
    expect(again.calls).toEqual(t.sink.calls);
    expect(c.rows).toEqual(t.rows);
  });

  test("ids that repeat on every turn never repeat across runs, and a resume reports the same session", async () => {
    const dd = dataDir();
    const taskId = uid("task");
    const first = await startTurn(dd, { taskId, prompt: "turn one" });
    expect(await first.agent.done).toBe(0);
    const second = await startTurn(dd, { taskId, prompt: "turn two" });
    expect(await second.agent.done).toBe(0);
    expect(first.rows[0]!.data).toBe(second.rows[0]!.data); // the same text...
    expect(first.rows[0]!.id).not.toBe(second.rows[0]!.id); // ...is two rows
    const ids = [...first.rows, ...second.rows].map((r) => r.id!);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((i) => i.startsWith(`copilot:${first.runId}:`) || i.startsWith(`copilot:${second.runId}:`))).toBe(true);
    expect(new Set(second.sessions)).toEqual(new Set([SESSION]));
  });

  test("an agent that cannot start: the host's fail record becomes a stderr row and code 1", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: ["/no/such/copilot-binary", "--output-format", "json"] });
    expect(await t.agent.done).toBe(1);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]!.stream).toBe("stderr");
    expect(t.rows[0]!.data).toMatch(/^failed to start copilot: could not start the agent/);
    expect(t.launched).toBe(0);
    expect(await t.agent.stop(1000)).toBe(true);
  });

  test("the AWS binary of the same name is not copilot: the identity gate's answer to --version is the stub's, and nothing is run for a turn", async () => {
    // The gate itself is agent-status.ts's and is not changed here; this pins the stub the gate is tested against.
    const dd = dataDir();
    const t = await startTurn(dd, { env: { ONESHOT_STUB_COPILOT_IDENTITY: "aws" } });
    expect(await t.agent.done).toBe(1);
    expect(t.rows.some((r) => r.stream === "stderr" && r.data.includes("AWS Copilot"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The core goes away and comes back
// ---------------------------------------------------------------------------------------------------------

/** A copilot that prints its first message after `gateStart` exists, the rest after `gateEnd` exists ("-" means no wait), and writes its usage file as it leaves. */
function writeGated(dir: string): string {
  const script = path.join(dir, "gated-copilot.ts");
  writeFileSync(
    script,
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      "const [gateStart, gateEnd] = args;",
      'const usage = args[args.indexOf("--usage-output-file") + 1];',
      "const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);",
      "const prompt = Buffer.concat(chunks).toString('utf8');",
      'const wait = async (f: string) => { while (f !== "-" && !existsSync(f)) await Bun.sleep(20); };',
      'const ev = (type: string, data: object) => Bun.write(Bun.stdout, JSON.stringify({ type, data, id: crypto.randomUUID(), timestamp: "t", parentId: null }) + "\\n");',
      "await wait(gateStart!);",
      'await ev("assistant.message", { messageId: "m1", content: "first", model: "claude-sonnet-5.5" });',
      "await wait(gateEnd!);",
      'await ev("tool.execution_start", { toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } });',
      'await ev("tool.execution_complete", { toolCallId: "c1", success: true, result: { content: "x" } });',
      'await ev("assistant.message", { messageId: "m2", content: "second (" + prompt.length + ")" });',
      'writeFileSync(usage!, JSON.stringify({ modelMetrics: { m: { usage: { inputTokens: 7, outputTokens: 3 } } } }));',
      'await Bun.write(Bun.stdout, JSON.stringify({ type: "result", sessionId: "sess-gated", exitCode: 0 }) + "\\n");',
      "",
    ].join("\n"),
  );
  return script;
}

const gatedArgv = (script: string, runId: string, gateStart: string, gateEnd: string): string[] => scriptArgv(script, gateStart, gateEnd, "--usage-output-file", copilotUsagePath(runId));
const reattachOver = (dd: string, runId: string, c: ReturnType<typeof collector>, sessions: string[], over: Record<string, unknown> = {}) =>
  reattachCopilotOnHost({
    dataDir: dd, runId, sessionId: SESSION, copilotHome: COPILOT_HOME, mode: "auto", model: "claude-sonnet-5.5", turnStartedAt: Date.now() - 60_000,
    onChunk: c.onChunk, onSessionId: (id) => sessions.push(id), ...over,
  });

describe.skipIf(WINDOWS)("a core that goes away and comes back", () => {
  test("the session id appears mid-stream, the core goes, a fresh driver finds the host by run id: same rows as an uninterrupted run", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const wholeRun = uid("run");
    const whole = await startTurn(dd, { runId: wholeRun, argv: gatedArgv(script, wholeRun, "-", "-"), prompt: "same prompt" });
    expect(await whole.agent.done).toBe(0);
    expect(whole.rows.map((r) => r.stream)).toEqual(["assistant", "tool_use", "tool_result", "assistant", "status"]);
    const runId = uid("run");
    const gate = path.join(dd, "gate-end");
    const first = await startTurn(dd, { runId, argv: gatedArgv(script, runId, "-", gate), prompt: "same prompt" });
    await waitUntil(() => first.rows.length >= 1, 15_000, "the first row");
    first.agent.detach(); // the core goes: no driver, no client, nothing settled
    const seenBefore = [...first.rows];
    let settledEarly = false;
    void first.agent.done.then(() => (settledEarly = true), () => (settledEarly = true));
    writeFileSync(gate, "");
    await waitUntil(() => readLogFrom(dd, first.agent.hostId).records.some((r) => r.k === "exit"), 15_000, "the agent to finish with no core");
    expect(settledEarly).toBe(false);
    const c = collector();
    const sessions: string[] = [];
    let launched = 0;
    const again = await reattachOver(dd, runId, c, sessions, { onLaunched: () => (launched += 1) });
    expect(again).not.toBeNull();
    expect(again!.hostId).toBe(first.agent.hostId);
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual(["sess-gated"]); // reported by the replay
    expect(launched).toBe(1);
    expect(withoutRun(c.rows, runId)).toEqual(withoutRun(whole.rows, wholeRun)); // identical rows to an uninterrupted run
    expect(c.rows.slice(0, seenBefore.length)).toEqual(seenBefore); // what the first driver saw is a prefix, with the same ids
  });

  test("the replay of any prefix of the log, then the rest, gives the rows of the whole log", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const runId = uid("run");
    const t = await startTurn(dd, { runId, argv: gatedArgv(script, runId, "-", "-"), prompt: "p" });
    await t.agent.done;
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.length).toBeGreaterThan(8);
    const feed = async (parts: HostRecord[][], over: { wait: boolean }) => {
      const c = collector();
      const sessions: string[] = [];
      const sink = recordingSink();
      const adapter = createCopilotAdapter({ model: "claude-sonnet-5.5", mode: "auto", sessionId: SESSION, copilotHome: COPILOT_HOME, turnStartedAt: Date.now() - 60_000, usagePath: copilotUsagePath(runId), sink: sink.sink });
      const run = createOneshotRun({ adapter, runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
      for (const part of parts) for (const r of part) run.feed(r);
      if (over.wait) await run.done;
      return { rows: c.rows, sessions, sink: sink.calls };
    };
    const whole = await feed([recs], { wait: true });
    expect(whole.rows).toEqual(t.rows); // replay equals what the live driver emitted
    expect(whole.rows.at(-1)!.id).toBe(`copilot:${runId}:usage`);
    expect(whole.sessions).toEqual(["sess-gated"]);
    for (let k = 0; k <= recs.length; k += 1) {
      const split = await feed([recs.slice(0, k), recs.slice(k)], { wait: true });
      expect(split.rows).toEqual(whole.rows);
      expect(split.sink).toEqual(whole.sink);
      const prefix = await feed([recs.slice(0, k)], { wait: k === recs.length });
      expect(prefix.rows).toEqual(whole.rows.slice(0, prefix.rows.length));
    }
  });

  test("a turn that finished while the core was closed settles from the log alone, with the host dead", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_crash_3__" });
    expect(await t.agent.done).toBe(3);
    const state = readState(dd, t.agent.hostId);
    await waitUntil(() => !pidAlive(state.host.pid), 15_000, "the host to be gone");
    const c = collector();
    const sessions: string[] = [];
    const again = await reattachOver(dd, t.runId, c, sessions);
    expect(await again!.done).toBe(3);
    expect(c.rows).toEqual(t.rows);
    expect(await again!.stop(500)).toBe(true); // nothing to stop
  });

  test("a host that is gone with no end in its log rejects done with where it stopped, and settles nothing", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const runId = uid("run");
    const t = await startTurn(dd, { runId, argv: gatedArgv(script, runId, "-", path.join(dd, "never")), prompt: "p" });
    await waitUntil(() => t.rows.length >= 1, 15_000, "the first row");
    const state = readState(dd, t.agent.hostId);
    const agentPid = launchedPid(dd, t.agent.hostId);
    cleanups.push(() => {
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    process.kill(state.host.pid, "SIGKILL"); // the host dies hard: the one process this test started
    await waitUntil(() => !pidAlive(state.host.pid), 15_000, "the host to die");
    const err = await t.agent.done.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(OneshotHostLostError);
    expect(err).toMatchObject({ hostId: t.agent.hostId, sawStarting: true, sawLaunched: true });
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false); // the caller decides: nothing was invented
    expect(t.sink.calls).toEqual([]); // and no subagent was settled on a guess
    process.kill(agentPid, "SIGKILL");
  });

  test("a reattach for a run no host belongs to is null", async () => {
    const dd = dataDir();
    expect(await reattachOver(dd, "no-such-run", collector(), [])).toBeNull();
    expect(await findHostsOfRun(dd, "no-such-run")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The terminal event, Stop
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("the terminal event ends the run", () => {
  test("copilot prints result and lingers: it is told to stop 2 s (here 300 ms) later, the run settles with result's code and the usage, the agent and host are gone", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi __stub_linger__", lingerGraceMs: 300 });
    const code = await Promise.race([t.agent.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))]);
    expect(code).toBe(0); // "hung" while nothing ends a copilot that printed its result and stayed
    const agentPid = launchedPid(dd, t.agent.hostId);
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toEqual(["assistant:Hello from the copilot stub.", `status:${usageText(t.runId)}`]);
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt", "stop"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
    expect(t.sink.calls.map((c) => `${c.m}:${String(c.args[0])}`)).toEqual(["settleAll:completed"]);
    await waitUntil(() => {
      try {
        return !pidAlive(readState(dd, t.agent.hostId).host.pid);
      } catch {
        return true; // the state file is removed as the host leaves
      }
    }, 15_000, "the host to leave");
  });

  test("a turn whose agent exits by itself is never stopped: its exit code is its own", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi" });
    expect(await t.agent.done).toBe(0);
    await new Promise((r) => setTimeout(r, 600)); // longer than the guard of this test's grace
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", code: 0, signal: null });
  });

  test("a core that comes back to a lingering agent replays the turn and stops the agent", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_linger__", lingerGraceMs: 60_000 }); // this core would wait a minute
    const agentPid = await waitUntil(() => {
      const recs = readLogFrom(dd, t.agent.hostId).records;
      return recs.some((r) => r.k === "out" && r.line.includes('"result"')) ? launchedPid(dd, t.agent.hostId) : null;
    }, 15_000, "the terminal event");
    t.agent.detach();
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt"]);
    const again = collector();
    const back = await reattachOver(dd, t.runId, again, [], { lingerGraceMs: 200 });
    expect(back).not.toBeNull();
    expect(await Promise.race([back!.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))])).toBe(0);
    await waitUntil(() => !pidAlive(agentPid), 15_000, "the lingering agent to be ended");
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt", "stop"]);
    expect(again.rows.map((r) => r.stream)).toEqual(["assistant", "status"]);
  });
});

describe.skipIf(WINDOWS)("Stop", () => {
  test("a hung agent is ended by kill(): the stop is logged, copilot answers SIGINT as it does (abort, result 0, exit 0), the run is a failure with no sentinel, stop() sees the exit", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "out"), 15_000, "the hung agent's first line");
    const agentPid = launchedPid(dd, t.agent.hostId);
    t.agent.kill();
    expect(await t.agent.done).toBe(1);
    expect(await t.agent.stop(5000)).toBe(true);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type)).toEqual(["prompt", "stop"]);
    expect(pidAlive(agentPid)).toBe(false);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    expect(t.rows.some((r) => r.stream === "status" && r.data === "turn aborted")).toBe(true);
    expect(t.sink.calls.map((c) => `${c.m}:${String(c.args[0])}`)).toEqual(["settleAll:orphaned"]);
    t.agent.kill(); // a second kill is a no-op
    expect(await t.agent.stop(500)).toBe(true);
  });

  test("an agent that ignores SIGINT and SIGTERM is ended after two waits, with no result: a failure, subagents orphaned, no usage", async () => {
    const dd = dataDir();
    const script = path.join(dd, "stubborn-copilot.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "assistant.message", id: "a", data: { messageId: "m", content: "started" } }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script) });
    await waitUntil(() => t.rows.length === 1, 15_000, "the first row");
    await Bun.sleep(300); // the handlers are installed before the first line is printed; the stop comes after it
    const t0 = Date.now();
    expect(await t.agent.stop(15_000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 300 - 100); // AGETOR_HOST_TERM_WAIT_MS=300: SIGINT, 300 ms, SIGTERM, 300 ms, SIGKILL
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
    expect(await t.agent.done).toBe(1);
    expect(t.rows.map((r) => r.data)).toEqual(["started"]); // no sentinel after a Stop
    expect(t.sink.calls.map((c) => `${c.m}:${String(c.args[0])}`)).toEqual(["settleAll:orphaned"]);
  });

  test("stop() with a time limit says false when the exit does not come in time, and the stop stays queued", async () => {
    const dd = dataDir();
    const script = path.join(dd, "slow-copilot.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "assistant.message", id: "a", data: { messageId: "m", content: "started" } }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script), hostEnv: { AGETOR_HOST_TERM_WAIT_MS: "1500" } });
    await waitUntil(() => t.rows.length === 1, 15_000, "the first row");
    expect(await t.agent.stop(200)).toBe(false);
    expect(await t.agent.stop(20_000)).toBe(true);
    await t.agent.done;
  });

  test("the agent the host started leads its own process group", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "out"), 15_000, "started");
    const agentPid = launchedPid(dd, t.agent.hostId);
    const ps = coreSpawn(["/bin/ps", "-o", "pgid=", "-p", String(agentPid)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const pgid = Number((await new Response(ps.stdout as ReadableStream<Uint8Array>).text()).trim());
    await ps.exited;
    expect(pgid).toBe(agentPid);
    t.agent.kill();
    await t.agent.done;
  });

  test("a child of the agent in its group dies with a stop", async () => {
    const dd = dataDir();
    const script = path.join(dd, "parent-copilot.ts");
    const pidFile = path.join(dd, "child.pid");
    writeFileSync(
      script,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        "for await (const _ of process.stdin) {}",
        `const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" }); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'process.on("SIGINT", () => {});',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script) });
    const childPid = await waitUntil(() => {
      try {
        return Number(readFileSync(pidFile, "utf8")) || null;
      } catch {
        return null;
      }
    }, 15_000, "the child's pid");
    cleanups.push(() => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    expect(pidAlive(childPid)).toBe(true);
    expect(await t.agent.stop(15_000)).toBe(true);
    await waitUntil(() => !pidAlive(childPid), 15_000, "the child of the agent to be ended with its group");
    await t.agent.done;
  });
});
