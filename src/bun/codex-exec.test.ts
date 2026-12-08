// Codex over the agent host (docs/plans/agent-host-claude-sdk.md T41): the launch it builds against the one
// `codex-tmux.ts` builds, the parser against `mapCodexEvent`, and whole turns of the T24 codex stub through a
// real host process: success, long output, a crash, a stop, a core that goes away and comes back.

// POSIX-only: real host processes, tmux and shell stubs, process groups. Windows skips explicitly.
const WINDOWS = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
// Pinned before anything else loads (CLAUDE.md): nothing here may touch the real home or data dir.
const ROOT = mkdtempSync(path.join(tmpdir(), "cxe-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });

const { buildCodexHostLaunch, codexAdapter, createCodexParser, parseEnvExports, reattachCodexOnHost, spawnCodexOnHost } = await import("./codex-exec.ts");
const { mapCodexEvent, spawnCodexViaTmux } = await import("./codex-tmux.ts");
const { OneshotHostLostError, createOneshotRun, findHostsOfRun } = await import("./oneshot-host.ts");
const { oneshotStubArgv } = await import("./fixtures/oneshot/index.ts");
const { readLogFrom } = await import("./host/client.ts");
const { makeDataDir, pidAlive, readState, waitUntil } = await import("./host/host-test-util.ts");
const { coreSpawn } = await import("./core-spawn.ts");
// The data dir the code under test really uses: frozen at the FIRST import of db-path.ts in the process, which in a
// batched `bun test` may be another file's dir, not this file's AGETOR_DATA_DIR.
const { dataDir: liveDataDir } = await import("./db-path.ts");
const { HARNESS_LIMIT_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
const { pipelineMcpRegistration } = await import("./pipeline-mcp-registration.ts");
type HostRecord = import("./host/protocol.ts").HostRecord;
type RunEventStream = import("../shared/types.ts").RunEventStream;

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
  const d = makeDataDir("cxh-");
  dirs.push(d);
  return d;
}

type Row = { stream: RunEventStream; data: string; id: string | undefined };
function collector() {
  const rows: Row[] = [];
  return { rows, onChunk: (stream: RunEventStream, data: string, id?: string) => rows.push({ stream, data, id }) };
}
const withoutRun = (rows: Row[], runId: string): Row[] => rows.map((r) => ({ ...r, id: r.id?.replaceAll(runId, "RUN") }));

const FAST_HOST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "300", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const stubDir = mkdtempSync(path.join(tmpdir(), "cxs-"));
dirs.push(stubDir);

const CODEX_FLAGS = ["exec", "--json", "--color", "never", "--skip-git-repo-check", "--sandbox", "workspace-write"];
const stubArgv = (...extra: string[]): string[] => [...oneshotStubArgv("codex"), ...CODEX_FLAGS, ...extra, "-"];
const scriptArgv = (script: string, ...args: string[]): string[] => [process.execPath, script, ...args];

interface Turn {
  dd: string;
  taskId: string;
  runId: string;
  rows: Row[];
  sessions: string[];
  launched: number;
  hostIds: string[];
  agent: Awaited<ReturnType<typeof spawnCodexOnHost>>;
}

async function startTurn(dd: string, over: { argv?: string[]; prompt?: string; env?: Record<string, string>; runId?: string; taskId?: string; envFile?: string; hostEnv?: Record<string, string>; lingerGraceMs?: number } = {}): Promise<Turn> {
  const c = collector();
  const turn: Turn = { dd, taskId: over.taskId ?? uid("task"), runId: over.runId ?? uid("run"), rows: c.rows, sessions: [], launched: 0, hostIds: [], agent: null as never };
  turn.agent = await spawnCodexOnHost({
    dataDir: dd,
    taskId: turn.taskId,
    runId: turn.runId,
    argv: over.argv ?? stubArgv(),
    env: { ONESHOT_STUB_STATE_DIR: stubDir, ONESHOT_STUB_LOG: path.join(dd, "stub.log"), ...over.env },
    cwd: dd,
    promptText: over.prompt ?? "say hello",
    messageId: uid("msg"),
    onChunk: c.onChunk,
    onSessionId: (id) => turn.sessions.push(id),
    onLaunched: () => (turn.launched += 1),
    onHostId: (id) => turn.hostIds.push(id),
    envFile: over.envFile,
    lingerGraceMs: over.lingerGraceMs,
    host: { hostEnv: { ...FAST_HOST_ENV, AGETOR_HOST_TMP_BASE: dd, ...over.hostEnv }, launchWaitMs: 30_000 },
  });
  cleanups.push(() => turn.agent.detach());
  return turn;
}

const stubLog = (dd: string): Array<{ argv: string[]; stdin: string | null; env: Record<string, string | boolean> }> =>
  readFileSync(path.join(dd, "stub.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as never);

// ---------------------------------------------------------------------------------------------------------
// The launch: argv, environment and stdin are what codex-tmux.ts makes
// ---------------------------------------------------------------------------------------------------------

/** The words of `'a' 'b'\''c'`, the way `sq` in codex-tmux.ts writes them. */
function shWords(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === " ") {
      i += 1;
      continue;
    }
    if (text[i] !== "'") throw new Error(`expected a quote at ${i} of ${text}`);
    let word = "";
    i += 1;
    for (;;) {
      const j = text.indexOf("'", i);
      word += text.slice(i, j);
      i = j + 1;
      if (text.startsWith("\\''", i)) {
        word += "'";
        i += 3;
        continue;
      }
      break;
    }
    out.push(word);
  }
  return out;
}

describe.skipIf(WINDOWS)("the launch is the one codex-tmux.ts makes", () => {
  const binDir = mkdtempSync(path.join(tmpdir(), "cxt-"));
  dirs.push(binDir);
  const tmuxLog = path.join(binDir, "argv.jsonl");
  const fakeTmux = path.join(binDir, "tmux");
  writeFileSync(
    fakeTmux,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(tmuxLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(1);\n`,
  );
  chmodSync(fakeTmux, 0o755);

  /** What `spawnCodexViaTmux` hands tmux for these inputs: the argv, the `-e` pairs, whether it unsets CODEX_HOME, the prompt file and the env file it sources. */
  async function viaTmux(input: { env: Record<string, string>; promptText: string; envFile?: string }) {
    const runId = uid("tmux-run");
    writeFileSync(tmuxLog, "");
    const prev = process.env.AGETOR_TMUX_BIN;
    process.env.AGETOR_TMUX_BIN = fakeTmux;
    try {
      await spawnCodexViaTmux({
        taskId: uid("tmux-task"),
        runId,
        argv: stubArgv("resume", "thread-9"),
        env: input.env,
        cwd: "/tmp",
        promptText: input.promptText,
        onChunk: () => {},
        envFile: input.envFile,
      });
    } finally {
      if (prev === undefined) delete process.env.AGETOR_TMUX_BIN;
      else process.env.AGETOR_TMUX_BIN = prev;
    }
    const call = readFileSync(tmuxLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).find((a) => a.includes("new-session"))!;
    const inner = call[call.length - 1]!;
    const promptFile = path.join(liveDataDir, "codex-logs", `${runId}.prompt.txt`);
    const suffix = ` < '${promptFile}' > '${path.join(liveDataDir, "codex-logs", `${runId}.jsonl`)}' 2>&1`;
    expect(inner.endsWith(suffix)).toBe(true);
    const execAt = /(?:^|; )exec ('.*)$/s.exec(inner.slice(0, inner.length - suffix.length));
    const e: Record<string, string> = {};
    for (let i = 0; i < call.length; i += 1) if (call[i] === "-e") {
      const pair = call[i + 1]!;
      e[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
    }
    return {
      argv: shWords(execAt![1]!),
      dashE: e,
      unsetsCodexHome: inner.startsWith("unset CODEX_HOME; ") || inner.includes("; unset CODEX_HOME; "),
      stdin: readFileSync(promptFile, "utf8"),
      allTmuxArgs: call,
    };
  }

  const PROMPTS = [
    "say hello",
    "multi\nline\n  with 'quotes', \"double\", $HOME, `ticks`, \\ and unicode é 😀\n",
    "",
    "no trailing newline -",
  ];

  for (const [name, env, processCodexHome] of [
    ["a harness pin wins over this process's CODEX_HOME", { CODEX_HOME: "/pinned/codex", HOME: "/eh" }, "/proc/codex"],
    ["this process's CODEX_HOME is passed when nothing pins one", { HOME: "/eh" }, "/proc/codex"],
    ["CODEX_HOME is removed when nothing anywhere pins one", { HOME: "/eh" }, undefined],
    ["a blank CODEX_HOME counts as none", { CODEX_HOME: "  " }, ""],
  ] as const) {
    test(`${name}: the same argv, environment and stdin, for every prompt`, async () => {
      const prev = process.env.CODEX_HOME;
      if (processCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = processCodexHome;
      try {
        for (const promptText of PROMPTS) {
          const tmux = await viaTmux({ env: { ...env }, promptText });
          const host = buildCodexHostLaunch({ argv: stubArgv("resume", "thread-9"), env: { ...env }, promptText });
          expect(host.argv).toEqual(tmux.argv);
          expect(host.stdin).toBe(tmux.stdin);
          expect(host.stdin).toBe(promptText); // byte for byte, no newline added
          // every variable tmux was told to set is set to the same value for the agent
          expect(Object.keys(tmux.dashE).length).toBeGreaterThan(0);
          for (const [k, v] of Object.entries(tmux.dashE)) expect(host.env[k]).toBe(v);
          if (tmux.unsetsCodexHome) expect(host.env.CODEX_HOME).toBeUndefined();
          else expect(host.env.CODEX_HOME).toBe(tmux.dashE.CODEX_HOME);
          expect(host.env.AGETOR_API_TOKEN).toBeUndefined();
        }
      } finally {
        if (prev === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = prev;
      }
    });
  }

  test("the unpinned cases really differ (the comparison above is not vacuous)", async () => {
    const prev = process.env.CODEX_HOME;
    try {
      process.env.CODEX_HOME = "/proc/codex";
      const a = await viaTmux({ env: { HOME: "/eh" }, promptText: "x" });
      expect(a.dashE.CODEX_HOME).toBe("/proc/codex");
      expect(a.unsetsCodexHome).toBe(false);
      delete process.env.CODEX_HOME;
      const b = await viaTmux({ env: { HOME: "/eh" }, promptText: "x" });
      expect(b.dashE.CODEX_HOME).toBeUndefined();
      expect(b.unsetsCodexHome).toBe(true);
      expect(buildCodexHostLaunch({ argv: ["codex"], env: { HOME: "/eh" }, promptText: "x" }).env.CODEX_HOME).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  test("the pipeline step token comes from the env file into the environment, never into argv, and the file is deleted", async () => {
    const token = "tok'en with 'quotes' and $dollar";
    const writeEnvFile = (name: string): string => {
      const file = path.join(binDir, name);
      const quoted = `'${token.replace(/'/g, "'\\''")}'`;
      writeFileSync(file, `export PIPELINE_MCP_TOKEN=${quoted}\n`, { mode: 0o600 });
      return file;
    };
    const tmuxFile = writeEnvFile("tmux.env");
    const tmux = await viaTmux({ env: { HOME: "/eh" }, promptText: "p", envFile: tmuxFile });
    const hostFile = writeEnvFile("host.env");
    const host = buildCodexHostLaunch({ argv: stubArgv(), env: { HOME: "/eh" }, promptText: "p", envFile: hostFile });
    // the tmux driver never put the token on its command line, and neither does this one
    expect(JSON.stringify(tmux.allTmuxArgs)).not.toContain("with 'quotes'");
    expect(host.argv.join(" ")).not.toContain("tok");
    expect(host.env.PIPELINE_MCP_TOKEN).toBe(token);
    expect(host.redact).toEqual([token]);
    expect(existsSync(hostFile)).toBe(false);
    expect(existsSync(tmuxFile)).toBe(false); // a launch tmux refused deletes it too
  });

  test("the env file the registry writes parses back to its token, and a missing file is no variables", () => {
    const token = "a'b\"c d";
    const written = `export PIPELINE_MCP_TOKEN='${token.replace(/'/g, "'\\''")}'\nexport OTHER_1='x'\nnot an export\n`;
    expect(parseEnvExports(written)).toEqual({ PIPELINE_MCP_TOKEN: token, OTHER_1: "x" });
    expect(buildCodexHostLaunch({ argv: ["codex"], env: {}, promptText: "", envFile: path.join(binDir, "nope.env") }).redact).toEqual([]);
    const reg = pipelineMcpRegistration("codex", { url: "http://127.0.0.1:1/mcp/pipeline/s1", token: "step'token", stepTaskId: "s1" });
    const built = buildCodexHostLaunch({ argv: ["codex"], env: {}, promptText: "", envFile: reg.envFile });
    expect(built.env.PIPELINE_MCP_TOKEN).toBe("step'token");
    expect(existsSync(reg.envFile!)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The parser is codex-tmux.ts's
// ---------------------------------------------------------------------------------------------------------

describe("the parser", () => {
  const LINES = [
    '{"type":"thread.started","thread_id":"t-1"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"id":"item_0","type":"reasoning","text":"hmm"}}',
    '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"ls","aggregated_output":"a\\nb","exit_code":0}}',
    '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"done"}}',
    '{"type":"item.completed","item":{"type":"mcp_tool_call","server":"s"}}',
    '{"type":"error","message":"transient"}',
    '{"type":"turn.completed","usage":{}}',
  ];

  test("every line gives the chunks and the verdict mapCodexEvent gives, with an id of the new shape", () => {
    const direct: Array<{ stream: RunEventStream; data: string }> = [];
    const seq = { n: 0 };
    const events = LINES.map((l) => mapCodexEvent(JSON.parse(l), (stream, data) => direct.push({ stream, data }), seq));
    const parser = createCodexParser();
    const rows: Row[] = [];
    const results = LINES.map((l, i) => parser.line("out", l, (stream, data, key) => rows.push({ stream, data, id: key ?? `n${i}` })));
    expect(rows.map(({ stream, data }) => ({ stream, data }))).toEqual(direct);
    expect(direct.length).toBeGreaterThan(5);
    expect(results.map((r) => r && r.sessionId)).toEqual(events.map((e) => e.threadId));
    expect(parser.finished?.()).toBe(events.find((e) => typeof e.done === "number")!.done!);
    expect(parser.finished?.()).toBe(0);
  });

  test("a line that is not an event is a stderr chunk (trimmed, never a limit); blank lines are dropped; JSON that is not an object is text", () => {
    const parser = createCodexParser();
    const got: string[] = [];
    for (const l of ["  Reading prompt from stdin...  ", "", "   ", "null", "123", "[1]", '"s"', "{broken"]) {
      parser.line("err", l, (stream, data) => got.push(`${stream}:${data}`));
    }
    expect(got).toEqual(["stderr:Reading prompt from stdin...", "stderr:null", "stderr:123", "stderr:[1]", 'stderr:"s"', "stderr:{broken"]);
  });

  test("a terminal event wins over the exit; no terminal event is a failure with the sentinel, a limit when one was remembered, nothing added after a stop", () => {
    const exit = (lines: string[], info: { code: number | null; signal?: string | null; stopped?: boolean }) => {
      const p = createCodexParser();
      const out: string[] = [];
      for (const l of lines) p.line("out", l, () => {});
      const code = p.exit({ code: info.code, signal: info.signal ?? null, stopped: info.stopped ?? false }, (stream, data) => out.push(`${stream}:${data}`));
      return { code, out };
    };
    expect(exit(['{"type":"turn.completed"}'], { code: 5 })).toEqual({ code: 0, out: [] });
    expect(exit(['{"type":"turn.failed","error":{"message":"x"}}'], { code: 0 }).code).toBe(1);
    const died = exit(["{}"], { code: 7 });
    expect(died.code).toBe(7);
    expect(died.out).toHaveLength(1);
    expect(died.out[0]!.startsWith(`status:${SESSION_DIED_STATUS_PREFIX}`)).toBe(true);
    expect(exit([], { code: 0 }).code).toBe(1); // exit 0 without turn.completed did not succeed
    expect(exit([], { code: null, signal: "SIGKILL" }).code).toBe(1);
    expect(exit(["{}"], { code: 130, stopped: true })).toEqual({ code: 130, out: [] });
    const limited = exit(['{"type":"error","message":"You\'ve hit your usage limit. Upgrade to Plus to continue using Codex, or try again at 3:00 PM."}'], { code: 1 });
    expect(limited.out).toHaveLength(1);
    expect(limited.out[0]!.startsWith(`status:${HARNESS_LIMIT_STATUS_PREFIX}`)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Whole turns through a real host
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("a turn through a real host (the T24 codex stub)", () => {
  test("success: the prompt arrives on stdin as is, rows have ids of the new shape, the thread id is saved, the host id and launch are reported", async () => {
    const dd = dataDir();
    const prompt = "say hello\nsecond line with 'quotes' é";
    const t = await startTurn(dd, { prompt });
    expect(await t.agent.done).toBe(0);
    const stubCalls = stubLog(dd);
    expect(stubCalls).toHaveLength(1);
    expect(stubCalls[0]!.stdin).toBe(prompt);
    expect(stubCalls[0]!.argv).toEqual([...CODEX_FLAGS, "-"]);
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toEqual(["assistant:Hello from the codex stub."]);
    expect(t.rows[0]!.id).toMatch(new RegExp(`^codex:${t.runId}:\\d+:0$`));
    expect(t.sessions).toHaveLength(1);
    expect(t.sessions[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(t.launched).toBe(1);
    expect(t.hostIds).toEqual([t.agent.hostId]);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs[0]).toMatchObject({ k: "cmd", type: "prompt" });
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(await findHostsOfRun(dd, t.runId)).toEqual([t.agent.hostId]);
  });

  test("the agent runs with the environment the launch built", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv(), prompt: "x", env: { CODEX_HOME: "/pinned/home" } });
    await t.agent.done;
    const call = stubLog(dd)[0]!;
    expect(call.env.CODEX_HOME).toBe("/pinned/home");
    expect(call.env.HOME).toBe(process.env.HOME);
  });

  test("long output: every row has its own id and all of it arrives in order", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "go __stub_long__" });
    expect(await t.agent.done).toBe(0);
    expect(t.rows).toHaveLength(300);
    expect(t.rows.map((r) => r.data.split(":")[0])).toEqual(Array.from({ length: 300 }, (_, i) => `line ${i}`));
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(300);
    expect(t.rows.reduce((n, r) => n + r.data.length, 0)).toBeGreaterThan(100_000);
  });

  test("a crash with an exit code: the output so far, the stderr line (with an id), the sentinel, the real code", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_crash_7__" });
    expect(await t.agent.done).toBe(7);
    expect(t.rows.map((r) => `${r.stream}:${r.data.startsWith(SESSION_DIED_STATUS_PREFIX) ? "DIED" : r.data}`)).toEqual([
      "assistant:working on it",
      "stderr:codex stub: crashed",
      "status:DIED",
    ]);
    expect(t.rows.every((r) => r.id !== undefined)).toBe(true);
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(3);
    expect(t.sessions).toHaveLength(1); // the thread id was known before the crash
  });

  test("a failed turn: the terminal event gives 1, the error is shown, no sentinel; silent exit 0 is still a failure", async () => {
    const dd = dataDir();
    const failed = await startTurn(dd, { prompt: "__stub_error__" });
    expect(await failed.agent.done).toBe(1);
    expect(failed.rows.map((r) => r.stream)).toEqual(["stderr", "stderr"]);
    expect(failed.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    const silent = await startTurn(dd, { prompt: "__stub_silent__" });
    expect(await silent.agent.done).toBe(1);
    expect(silent.rows).toHaveLength(1);
    expect(silent.rows[0]!.data.startsWith(SESSION_DIED_STATUS_PREFIX)).toBe(true);
    expect(silent.sessions).toEqual([]);
  });

  test("ids that Codex repeats on every turn (item_0) never repeat across runs, and a resume reports the same thread", async () => {
    const dd = dataDir();
    const taskId = uid("task");
    const first = await startTurn(dd, { taskId, prompt: "turn one" });
    expect(await first.agent.done).toBe(0);
    const thread = first.sessions[0]!;
    const second = await startTurn(dd, { taskId, prompt: "turn two", argv: stubArgv().slice(0, -1).concat("resume", thread, "-") });
    expect(await second.agent.done).toBe(0);
    expect(second.sessions).toEqual([thread]);
    expect(stubLog(dd).map((c) => c.argv.includes("resume"))).toEqual([false, true]);
    const ids = [...first.rows, ...second.rows].map((r) => r.id!);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(first.rows[0]!.data).toBe(second.rows[0]!.data); // the same text...
    expect(first.rows[0]!.id).not.toBe(second.rows[0]!.id); // ...is two rows
    expect(ids.every((i) => !i.startsWith("item.completed:"))).toBe(true);
  });

  test("a resume the CLI refuses: its stderr line is a row, the run fails with the sentinel", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv().slice(0, -1).concat("resume", "never-issued", "-") });
    expect(await t.agent.done).toBe(1);
    expect(t.rows[0]!.stream).toBe("stderr");
    expect(t.rows[0]!.data).toContain("never-issued");
    expect(t.rows.at(-1)!.data.startsWith(SESSION_DIED_STATUS_PREFIX)).toBe(true);
  });

  test("an agent that cannot start: the host's fail record becomes a stderr row and code 1", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: ["/no/such/codex-binary", "exec", "-"] });
    expect(await t.agent.done).toBe(1);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]!.stream).toBe("stderr");
    expect(t.rows[0]!.data).toMatch(/^failed to start codex: could not start the agent/);
    expect(t.launched).toBe(0);
    expect(await t.agent.stop(1000)).toBe(true);
  });

  test("the pipeline token reaches the agent only through its environment, and an echo of it is redacted in the log", async () => {
    const dd = dataDir();
    const script = path.join(dd, "echo-token.ts");
    writeFileSync(
      script,
      [
        'const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);',
        'const line = (o: unknown) => Bun.write(Bun.stdout, JSON.stringify(o) + "\\n");',
        'await line({ type: "thread.started", thread_id: "thr-tok" });',
        'await line({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "token=" + process.env.PIPELINE_MCP_TOKEN } });',
        'await line({ type: "turn.completed" });',
        "",
      ].join("\n"),
    );
    const envFile = path.join(dd, "step.env");
    const token = "s3cr3t-step-token";
    writeFileSync(envFile, `export PIPELINE_MCP_TOKEN='${token}'\n`, { mode: 0o600 });
    const t = await startTurn(dd, { argv: scriptArgv(script), envFile });
    expect(await t.agent.done).toBe(0);
    expect(t.rows.map((r) => r.data)).toEqual(["token=[redacted]"]);
    expect(JSON.stringify(readLogFrom(dd, t.agent.hostId).records)).not.toContain(token);
    expect(existsSync(envFile)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The core goes away and comes back
// ---------------------------------------------------------------------------------------------------------

/** A codex that prints the thread id and the first item after `gateStart` exists, the rest after `gateEnd` exists ("-" means no wait). */
function writeGated(dir: string): string {
  const script = path.join(dir, "gated-codex.ts");
  writeFileSync(
    script,
    [
      'import { existsSync } from "node:fs";',
      "const [gateStart, gateEnd] = process.argv.slice(2);",
      "const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);",
      "const prompt = Buffer.concat(chunks).toString('utf8');",
      'const wait = async (f: string) => { while (f !== "-" && !existsSync(f)) await Bun.sleep(20); };',
      'const line = (o: unknown) => Bun.write(Bun.stdout, JSON.stringify(o) + "\\n");',
      "await wait(gateStart!);",
      'await line({ type: "thread.started", thread_id: "thr-gated" });',
      'await line({ type: "turn.started" });',
      'await line({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "first" } });',
      "await wait(gateEnd!);",
      'await line({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "ls", aggregated_output: "x", exit_code: 0 } });',
      'await line({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "second (" + prompt.length + ")" } });',
      'await line({ type: "turn.completed", usage: {} });',
      "",
    ].join("\n"),
  );
  return script;
}

describe.skipIf(WINDOWS)("a core that goes away and comes back", () => {
  test("the thread id appears mid-stream, the core goes, a fresh driver finds the host by run id: same rows as an uninterrupted run", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    // the uninterrupted run
    const whole = await startTurn(dd, { argv: scriptArgv(script, "-", "-"), prompt: "same prompt" });
    expect(await whole.agent.done).toBe(0);
    expect(whole.rows.map((r) => r.stream)).toEqual(["assistant", "tool_use", "tool_result", "assistant"]);
    // the interrupted one
    const gate = path.join(dd, "gate-end");
    const first = await startTurn(dd, { argv: scriptArgv(script, "-", gate), prompt: "same prompt" });
    await waitUntil(() => first.rows.length >= 1 && first.sessions.length === 1, 15_000, "the first rows and the thread id");
    expect(first.sessions).toEqual(["thr-gated"]);
    first.agent.detach(); // the core goes: no driver, no client, nothing settled
    const seenBefore = [...first.rows];
    let settledEarly = false;
    void first.agent.done.then(() => (settledEarly = true), () => (settledEarly = true));
    writeFileSync(gate, "");
    await waitUntil(() => readLogFrom(dd, first.agent.hostId).records.some((r) => r.k === "exit"), 15_000, "the agent to finish with no core");
    expect(settledEarly).toBe(false);
    // a fresh driver, same host, found by the run id
    const c = collector();
    const sessions: string[] = [];
    let launched = 0;
    const again = await reattachCodexOnHost({ dataDir: dd, runId: first.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id), onLaunched: () => (launched += 1) });
    expect(again).not.toBeNull();
    expect(again!.hostId).toBe(first.agent.hostId);
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual(["thr-gated"]); // reported again by the replay
    expect(launched).toBe(1);
    expect(withoutRun(c.rows, first.runId)).toEqual(withoutRun(whole.rows, whole.runId)); // identical rows to an uninterrupted run
    expect(c.rows.slice(0, seenBefore.length)).toEqual(seenBefore); // what the first driver saw is a prefix, with the same ids
  });

  test("a crash before the thread id is known loses nothing: the replay of the reattach reports it", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const gateStart = path.join(dd, "gate-start");
    const t = await startTurn(dd, { argv: scriptArgv(script, gateStart, "-"), prompt: "p" });
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "launched"), 15_000, "launched");
    t.agent.detach();
    expect(t.sessions).toEqual([]);
    writeFileSync(gateStart, "");
    const c = collector();
    const sessions: string[] = [];
    const again = await reattachCodexOnHost({ dataDir: dd, runId: t.runId, hostId: t.agent.hostId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual(["thr-gated"]);
    expect(c.rows.map((r) => r.data)).toEqual(["first", '{"id":"item_1","name":"shell","input":{"command":"ls"},"serverSide":false}', '{"toolUseId":"item_1","content":"x","isError":false}', "second (1)"]);
  });

  test("the replay of any prefix of the log, then the rest, gives the rows of the whole log", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const t = await startTurn(dd, { argv: scriptArgv(script, "-", "-"), prompt: "p" });
    await t.agent.done;
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.length).toBeGreaterThan(8);
    const feed = (parts: HostRecord[][]) => {
      const c = collector();
      const sessions: string[] = [];
      const run = createOneshotRun({ adapter: codexAdapter, runId: t.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
      for (const part of parts) for (const r of part) run.feed(r);
      return { rows: c.rows, sessions, run };
    };
    const whole = feed([recs]);
    expect(whole.rows).toEqual(t.rows); // replay equals what the live driver emitted
    expect(whole.sessions).toEqual(["thr-gated"]);
    for (let k = 0; k <= recs.length; k += 1) {
      const split = feed([recs.slice(0, k), recs.slice(k)]);
      expect(split.rows).toEqual(whole.rows);
      // and a prefix alone is a prefix of the rows, never rows the whole would not have
      const prefix = feed([recs.slice(0, k)]);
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
    const again = await reattachCodexOnHost({ dataDir: dd, runId: t.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(await again!.done).toBe(3);
    expect(c.rows).toEqual(t.rows);
    expect(sessions).toEqual(t.sessions);
    expect(await again!.stop(500)).toBe(true); // nothing to stop
  });

  test("a host that is gone with no end in its log rejects done with where it stopped, and settles nothing", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const t = await startTurn(dd, { argv: scriptArgv(script, "-", path.join(dd, "never")), prompt: "p" });
    await waitUntil(() => t.rows.length >= 1, 15_000, "the first row");
    const state = readState(dd, t.agent.hostId);
    const agentPid = (readLogFrom(dd, t.agent.hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;
    cleanups.push(() => {
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    // the host dies hard: SIGKILL of the one process this test started
    process.kill(state.host.pid, "SIGKILL");
    await waitUntil(() => !pidAlive(state.host.pid), 15_000, "the host to die");
    const err = await t.agent.done.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(OneshotHostLostError);
    expect(err).toMatchObject({ hostId: t.agent.hostId, sawStarting: true, sawLaunched: true });
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false); // the caller decides: nothing was invented
    process.kill(agentPid, "SIGKILL");
  });

  test("a reattach for a run no host belongs to is null", async () => {
    const dd = dataDir();
    expect(await reattachCodexOnHost({ dataDir: dd, runId: "no-such-run", onChunk: () => {} })).toBeNull();
    expect(await findHostsOfRun(dd, "no-such-run")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Stop
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("the terminal event ends the run", () => {
  const cmdTypes = (dd: string, hostId: string): string[] => readLogFrom(dd, hostId).records.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type);
  const agentOf = (dd: string, hostId: string): number => (readLogFrom(dd, hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;

  test("codex prints turn.completed and lingers: the run settles with 0 and the agent and its host are ended by a stop", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi __stub_linger__", lingerGraceMs: 300 });
    const agentPid = await waitUntil(() => {
      const recs = readLogFrom(dd, t.agent.hostId).records;
      return recs.some((r) => r.k === "out" && r.line.includes("turn.completed")) ? agentOf(dd, t.agent.hostId) : null;
    }, 15_000, "the terminal event");
    const code = await Promise.race([t.agent.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))]);
    expect(code).toBe(0); // "hung" while nothing settles the run at the terminal event
    expect(t.rows.some((r) => r.data.includes("Hello from the codex stub."))).toBe(true);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "exit"), 15_000, "the exit record");
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt", "stop"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
    const hostGone = (): boolean => {
      try {
        return !pidAlive(readState(dd, t.agent.hostId).host.pid);
      } catch {
        return true; // the state file is removed as the host leaves
      }
    };
    await waitUntil(hostGone, 15_000, "the host to leave");
  });

  test("a turn whose agent exits by itself is never stopped: its exit code is its own", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi" });
    expect(await t.agent.done).toBe(0);
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", code: 0, signal: null });
  });

  test("a core that comes back to a lingering agent replays the turn, settles with 0 at once and stops the agent", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_linger__", lingerGraceMs: 60_000 }); // this core would wait a minute
    const agentPid = await waitUntil(() => {
      const recs = readLogFrom(dd, t.agent.hostId).records;
      return recs.some((r) => r.k === "out" && r.line.includes("turn.completed")) ? agentOf(dd, t.agent.hostId) : null;
    }, 15_000, "the terminal event");
    t.agent.detach();
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt"]);
    const again = collector();
    const back = await reattachCodexOnHost({ dataDir: dd, runId: t.runId, onChunk: again.onChunk, lingerGraceMs: 200 });
    expect(back).not.toBeNull();
    expect(await Promise.race([back!.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))])).toBe(0);
    await waitUntil(() => !pidAlive(agentPid), 15_000, "the lingering agent to be ended");
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt", "stop"]);
  });
});

describe.skipIf(WINDOWS)("Stop", () => {
  test("a hung agent is ended by kill(): the stop is logged, SIGINT ends the stub, the run settles with no sentinel, stop() sees the exit", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the hung agent's thread id");
    const agentPid = (readLogFrom(dd, t.agent.hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;
    t.agent.kill();
    expect(await t.agent.done).toBe(1);
    expect(await t.agent.stop(5000)).toBe(true);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type)).toEqual(["prompt", "stop"]);
    expect(recs.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    // a second kill is a no-op
    t.agent.kill();
    expect(await t.agent.stop(500)).toBe(true);
  });

  test("an agent that ignores SIGINT and SIGTERM is ended after two waits, and stop() resolves only after the exit record", async () => {
    const dd = dataDir();
    const script = path.join(dd, "stubborn-codex.ts");
    writeFileSync(
      script,
      [
        "const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);",
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "thread.started", thread_id: "thr-stubborn" }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script), prompt: "p" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the thread id");
    const t0 = Date.now();
    expect(await t.agent.stop(15_000)).toBe(true);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(2 * 300 - 100); // AGETOR_HOST_TERM_WAIT_MS=300: SIGINT, 300 ms, SIGTERM, 300 ms, SIGKILL
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
    expect(await t.agent.done).toBe(1);
  });

  test("stop() with a time limit says false when the exit does not come in time, and the stop stays queued", async () => {
    const dd = dataDir();
    const script = path.join(dd, "slow-codex.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "thread.started", thread_id: "thr-slow" }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script), prompt: "p", hostEnv: { AGETOR_HOST_TERM_WAIT_MS: "1500" } });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the handlers to be installed");
    expect(await t.agent.stop(200)).toBe(false);
    expect(await t.agent.stop(20_000)).toBe(true);
    await t.agent.done;
  });
});

// a plain process-listing check that the agent really is its own group leader, through the whole stack
describe.skipIf(WINDOWS)("process group", () => {
  test("the agent the host started leads its own group", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "started");
    const agentPid = (readLogFrom(dd, t.agent.hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;
    const ps = coreSpawn(["/bin/ps", "-o", "pgid=", "-p", String(agentPid)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const pgid = Number((await new Response(ps.stdout as ReadableStream<Uint8Array>).text()).trim());
    await ps.exited;
    expect(pgid).toBe(agentPid);
    t.agent.kill();
    await t.agent.done;
  });
});
