// Gemini over the agent host (docs/plans/agent-host-claude-sdk.md T52): the launch it builds against the one
// `gemini-tmux.ts` builds, the parser against `mapGeminiEvent`, and whole turns of the T24 gemini stub through
// a real host process: success, long output, a crash, a stop, a core that goes away and comes back.

// POSIX-only: real host processes, tmux and shell stubs, process groups. Windows skips explicitly.
const WINDOWS = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Pinned before anything else loads (CLAUDE.md): nothing here may touch the real home or data dir.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "gxe-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });

const { buildGeminiHostLaunch, createGeminiParser, geminiAdapter, reattachGeminiOnHost, spawnGeminiOnHost } = await import("./gemini-exec.ts");
const { mapGeminiEvent, spawnGeminiViaTmux } = await import("./gemini-tmux.ts");
const { OneshotHostLostError, createOneshotRun, findHostsOfRun } = await import("./oneshot-host.ts");
const { oneshotStubArgv } = await import("./fixtures/oneshot/index.ts");
const { readLogFrom } = await import("./host/client.ts");
const { makeDataDir, pidAlive, readState, waitUntil } = await import("./host/host-test-util.ts");
const { coreSpawn } = await import("./core-spawn.ts");
const { SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
const { GEMINI_PROMPT_ARGV_MAX_BYTES } = await import("../shared/prompt-limits.ts");
// The data dir the driver modules resolved when first imported: under `bun test` every file shares one process, so
// the first file to load wins and process.env.AGETOR_DATA_DIR may by now name another file's.
const { dataDir: DRIVER_DATA_DIR } = await import("./db-path.ts");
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
  const d = makeDataDir("gxh-");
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
const stubDir = mkdtempSync(path.join(tmpdir(), "gxs-"));
dirs.push(stubDir);

const SESSION = "5b6f7a52-0d0e-4f4a-a1d9-123456789abc";
const GEMINI_FLAGS = ["-m", "auto", "--output-format", "stream-json"];
/** `gemini ... [--session-id|--resume <id>] --yolo --skip-trust -p <prompt>`, the argv shape `buildCommand` builds. */
const stubArgv = (prompt: string, ...extra: string[]): string[] => [...oneshotStubArgv("gemini"), ...GEMINI_FLAGS, ...(extra.length > 0 ? extra : ["--session-id", SESSION]), "--yolo", "--skip-trust", "-p", prompt];
const scriptArgv = (script: string, ...args: string[]): string[] => [process.execPath, script, ...args];

interface Turn {
  dd: string;
  taskId: string;
  runId: string;
  rows: Row[];
  sessions: string[];
  launched: number;
  hostIds: string[];
  agent: Awaited<ReturnType<typeof spawnGeminiOnHost>>;
}

async function startTurn(dd: string, over: { argv?: string[]; prompt?: string; env?: Record<string, string>; runId?: string; taskId?: string; hostEnv?: Record<string, string>; lingerGraceMs?: number } = {}): Promise<Turn> {
  const c = collector();
  const turn: Turn = { dd, taskId: over.taskId ?? uid("task"), runId: over.runId ?? uid("run"), rows: c.rows, sessions: [], launched: 0, hostIds: [], agent: null as never };
  turn.agent = await spawnGeminiOnHost({
    dataDir: dd,
    taskId: turn.taskId,
    runId: turn.runId,
    argv: over.argv ?? stubArgv(over.prompt ?? "say hello"),
    env: { ONESHOT_STUB_STATE_DIR: stubDir, ONESHOT_STUB_LOG: path.join(dd, "stub.log"), ...over.env },
    cwd: dd,
    onChunk: c.onChunk,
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

// ---------------------------------------------------------------------------------------------------------
// The launch: argv and environment are what gemini-tmux.ts makes
// ---------------------------------------------------------------------------------------------------------

/** The words of `'a' 'b'\''c'`, the way `sq` in gemini-tmux.ts writes them. */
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

describe.skipIf(WINDOWS)("the launch is the one gemini-tmux.ts makes", () => {
  const binDir = mkdtempSync(path.join(tmpdir(), "gxt-"));
  dirs.push(binDir);
  const tmuxLog = path.join(binDir, "argv.jsonl");
  const fakeTmux = path.join(binDir, "tmux");
  writeFileSync(
    fakeTmux,
    `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(tmuxLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(1);\n`,
  );
  chmodSync(fakeTmux, 0o755);

  /** What `spawnGeminiViaTmux` hands tmux for these inputs: the argv it execs and the `-e` pairs. */
  async function viaTmux(input: { argv: string[]; env: Record<string, string> }) {
    writeFileSync(tmuxLog, "");
    const runId = uid("tmux-run");
    const prev = process.env.AGETOR_TMUX_BIN;
    process.env.AGETOR_TMUX_BIN = fakeTmux;
    try {
      await spawnGeminiViaTmux({ taskId: uid("tmux-task"), runId, argv: input.argv, env: input.env, cwd: "/tmp", onChunk: () => {} });
    } finally {
      if (prev === undefined) delete process.env.AGETOR_TMUX_BIN;
      else process.env.AGETOR_TMUX_BIN = prev;
    }
    const call = readFileSync(tmuxLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).find((a) => a.includes("new-session"))!;
    const inner = call[call.length - 1]!;
    const suffix = ` > '${path.join(DRIVER_DATA_DIR, "gemini-logs", `${runId}.jsonl`)}' 2>&1`;
    expect(inner.endsWith(suffix)).toBe(true);
    expect(inner.startsWith("exec '")).toBe(true);
    const e: Record<string, string> = {};
    for (let i = 0; i < call.length; i += 1) if (call[i] === "-e") {
      const pair = call[i + 1]!;
      e[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
    }
    return { argv: shWords(inner.slice("exec ".length, inner.length - suffix.length)), dashE: e };
  }

  const PROMPTS = [
    "say hello",
    "multi\nline\n  with 'quotes', \"double\", $HOME, `ticks`, \\ and unicode é 😀\n",
    "-p looks like a flag",
    "x".repeat(GEMINI_PROMPT_ARGV_MAX_BYTES), // exactly at buildCommand's cap
  ];

  for (const [name, env] of [
    ["a harness env with GEMINI_CLI_HOME", { GEMINI_CLI_HOME: "/pinned/gemini", FOO: "bar baz" }],
    ["no harness env", {}],
  ] as const) {
    test(`${name}: the same argv and environment, for every prompt; the prompt stays in argv`, async () => {
      for (const prompt of PROMPTS) {
        for (const session of [["--session-id", SESSION], ["--resume", SESSION]]) {
          const argv = stubArgv(prompt, ...session);
          const tmux = await viaTmux({ argv, env: { ...env } });
          const host = buildGeminiHostLaunch({ argv, env: { ...env } });
          expect(host.argv).toEqual(tmux.argv);
          expect(host.argv.at(-1)).toBe(prompt); // byte for byte
          expect(Object.keys(tmux.dashE)).toContain("PATH");
          for (const [k, v] of Object.entries(tmux.dashE)) expect(host.env[k]).toBe(v);
          for (const [k, v] of Object.entries(env)) expect(host.env[k]).toBe(v);
          expect(host.env.AGETOR_API_TOKEN).toBeUndefined();
        }
      }
    });
  }

  test("the master API token never reaches the agent; the comparison above is not vacuous (a changed env value differs)", () => {
    const withToken = { PATH: "/usr/bin", AGETOR_API_TOKEN: "master", HOME: "/h" };
    expect(buildGeminiHostLaunch({ argv: ["gemini"], env: {} }, withToken).env).toEqual({ PATH: "/usr/bin", HOME: "/h" });
    expect(buildGeminiHostLaunch({ argv: ["gemini"], env: { HOME: "/other" } }, withToken).env.HOME).toBe("/other");
    expect(() => buildGeminiHostLaunch({ argv: [], env: {} })).toThrow(/empty/);
  });

  test("the API keys the agent gets are handed to the host to remove from its log; short values and other variables are not", () => {
    const processEnv = { PATH: "/usr/bin", GEMINI_API_KEY: "AIza-secret-value-1", GOOGLE_API_KEY: "short", HOME: "/h" };
    const launch = buildGeminiHostLaunch({ argv: ["gemini"], env: { GOOGLE_API_KEY: "AIza-other-value-2" } }, processEnv);
    expect(launch.redact.sort()).toEqual(["AIza-other-value-2", "AIza-secret-value-1"]);
    expect(launch.argv.join(" ")).not.toContain("secret");
    expect(buildGeminiHostLaunch({ argv: ["gemini"], env: {} }, { PATH: "/usr/bin", HOME: "/h" }).redact).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The parser is gemini-tmux.ts's
// ---------------------------------------------------------------------------------------------------------

describe("the parser", () => {
  const LINES = [
    '{"type":"init","session_id":"s-1","model":"auto"}',
    '{"type":"message","role":"user","content":"hi"}',
    '{"type":"message","role":"assistant","content":"hel","delta":true}',
    '{"type":"message","role":"assistant","content":"lo","delta":true}',
    '{"type":"tool_use","tool_name":"write_file","tool_id":"t1","parameters":{"file_path":"a"}}',
    '{"type":"tool_result","tool_id":"t1","status":"success"}',
    '{"type":"mystery"}',
    '{"type":"error","error":{"message":"transient"}}',
    '{"type":"result","status":"success","stats":{}}',
  ];

  test("every line gives the chunks and the verdict mapGeminiEvent gives, with an id of the new shape", () => {
    const direct: Array<{ stream: RunEventStream; data: string }> = [];
    const seq = { n: 0 };
    const results = LINES.map((l) => mapGeminiEvent(JSON.parse(l), (stream, data) => direct.push({ stream, data }), seq));
    const parser = createGeminiParser();
    const rows: Row[] = [];
    const sessions = LINES.map((l) => parser.line("out", l, (stream, data, key) => rows.push({ stream, data, id: key })));
    expect(rows.map(({ stream, data }) => ({ stream, data }))).toEqual(direct);
    expect(direct.length).toBeGreaterThan(4);
    expect(rows.every((r) => r.id === undefined)).toBe(true); // the runner gives every row `gemini:<run>:<seq>:<index>`
    expect(sessions.map((r) => r && r.sessionId)).toEqual(["s-1", ...LINES.slice(1).map(() => undefined)]);
    expect(parser.finished?.()).toBe(results.find((r) => typeof r.done === "number")!.done!);
    expect(parser.finished?.()).toBe(0);
  });

  test("a line that is not an event is a stderr chunk (trimmed); blank lines are dropped; JSON that is not an object is text", () => {
    const parser = createGeminiParser();
    const got: string[] = [];
    const keys: Array<string | undefined> = [];
    for (const l of ["  YOLO mode is enabled.  ", "", "   ", "null", "123", "[1]", '"s"', "{broken"]) {
      parser.line("err", l, (stream, data, key) => {
        got.push(`${stream}:${data}`);
        keys.push(key);
      });
    }
    expect(keys.every((k) => k === undefined)).toBe(true); // a line of text never names a row another line could replace
    expect(got).toEqual(["stderr:YOLO mode is enabled.", "stderr:null", "stderr:123", "stderr:[1]", 'stderr:"s"', "stderr:{broken"]);
  });

  test("a terminal event wins over the exit; none is a failure with the sentinel, nothing added after a stop", () => {
    const exit = (lines: string[], info: { code: number | null; signal?: string | null; stopped?: boolean }) => {
      const p = createGeminiParser();
      const out: string[] = [];
      for (const l of lines) p.line("out", l, () => {});
      const code = p.exit({ code: info.code, signal: info.signal ?? null, stopped: info.stopped ?? false }, (stream, data) => out.push(`${stream}:${data}`));
      return { code: code as number, out };
    };
    expect(exit(['{"type":"result","status":"success"}'], { code: 5 })).toEqual({ code: 0, out: [] });
    expect(exit(['{"type":"result","status":"error"}'], { code: 0 }).code).toBe(1);
    const died = exit(["{}"], { code: 55 });
    expect(died.code).toBe(55);
    expect(died.out).toHaveLength(1);
    expect(died.out[0]!.startsWith(`status:${SESSION_DIED_STATUS_PREFIX}`)).toBe(true);
    expect(exit([], { code: 0 }).code).toBe(1); // exit 0 without a result did not succeed
    expect(exit([], { code: null, signal: "SIGKILL" }).code).toBe(1);
    expect(exit(["{}"], { code: 130, stopped: true })).toEqual({ code: 130, out: [] });
  });

  test("an init without a session id reports none, and the first terminal event is the turn's", () => {
    const p = createGeminiParser();
    expect(p.line("out", '{"type":"init","model":"m"}', () => {})).toBeUndefined();
    expect(p.line("out", '{"type":"init","session_id":"","model":"m"}', () => {})).toBeUndefined();
    p.line("out", '{"type":"result","status":"error"}', () => {});
    p.line("out", '{"type":"result","status":"success"}', () => {});
    expect(p.finished?.()).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Whole turns through a real host
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("a turn through a real host (the T24 gemini stub)", () => {
  test("success: the prompt is in argv, stdin is closed at once, rows have ids of the new shape, the session id is saved, the host id and launch are reported", async () => {
    const dd = dataDir();
    const prompt = "say hello\nsecond line with 'quotes' é";
    const t = await startTurn(dd, { prompt });
    expect(await t.agent.done).toBe(0);
    const calls = stubLog(dd);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).toEqual([...GEMINI_FLAGS, "--session-id", SESSION, "--yolo", "--skip-trust", "-p", prompt]);
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toEqual(["assistant:Hello from the gemini stub."]);
    expect(t.rows[0]!.id).toMatch(new RegExp(`^gemini:${t.runId}:\\d+:0$`));
    expect(t.sessions).toEqual([SESSION]);
    expect(t.launched).toBe(1);
    expect(t.hostIds).toEqual([t.agent.hostId]);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(cmdTypes(dd, t.agent.hostId)).toEqual([]); // no prompt command: nothing is fed on stdin
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(await findHostsOfRun(dd, t.runId)).toEqual([t.agent.hostId]);
  });

  test("stdin is empty: a CLI that reads it to the end sees zero bytes and does not wait", async () => {
    const dd = dataDir();
    const script = path.join(dd, "read-stdin.ts");
    writeFileSync(
      script,
      [
        "const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);",
        "const n = Buffer.concat(chunks).length;",
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "init", session_id: "s-stdin" }) + "\\n");',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "message", role: "assistant", content: "stdin bytes: " + n }) + "\\n");',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "result", status: "success" }) + "\\n");',
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script, "-p", "x") });
    expect(await t.agent.done).toBe(0);
    expect(t.rows.map((r) => r.data)).toEqual(["stdin bytes: 0"]);
  });

  test("a prompt exactly at the 4 KB argv cap arrives whole; buildCommand's refusal above it is agents.test.ts's", async () => {
    const dd = dataDir();
    const prompt = "é".repeat(GEMINI_PROMPT_ARGV_MAX_BYTES / 2); // 4096 bytes
    expect(Buffer.byteLength(prompt, "utf8")).toBe(GEMINI_PROMPT_ARGV_MAX_BYTES);
    const t = await startTurn(dd, { prompt });
    expect(await t.agent.done).toBe(0);
    expect(stubLog(dd)[0]!.argv.at(-1)).toBe(prompt);
  });

  test("the agent runs with the environment the launch built", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { env: { GEMINI_CLI_HOME: "/pinned/gemini-home" } });
    await t.agent.done;
    const call = stubLog(dd)[0]!;
    expect(call.env.GEMINI_CLI_HOME).toBe("/pinned/gemini-home");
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
      "stderr:gemini stub: crashed",
      "status:DIED",
    ]);
    expect(t.rows.every((r) => r.id !== undefined)).toBe(true);
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(3);
    expect(t.sessions).toEqual([SESSION]); // the id was in `init`, before the crash
  });

  test("a failed turn: the result gives 1 with the error shown and no sentinel; the untrusted-directory refusal (exit 55, no JSON) is the sentinel and its code", async () => {
    const dd = dataDir();
    const failed = await startTurn(dd, { prompt: "__stub_error__" });
    expect(await failed.agent.done).toBe(1);
    expect(failed.rows.map((r) => r.stream)).toEqual(["stderr", "stderr"]);
    expect(failed.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    const untrusted = await startTurn(dd, { prompt: "__stub_untrusted__" });
    expect(await untrusted.agent.done).toBe(55);
    expect(untrusted.rows[0]!.stream).toBe("stderr");
    expect(untrusted.rows[0]!.data).toContain("trusted directory");
    expect(untrusted.rows.at(-1)!.data.startsWith(SESSION_DIED_STATUS_PREFIX)).toBe(true);
    expect(untrusted.sessions).toEqual([]);
    const silent = await startTurn(dd, { prompt: "__stub_silent__" });
    expect(await silent.agent.done).toBe(1);
    expect(silent.rows).toHaveLength(1);
    expect(silent.rows[0]!.data.startsWith(SESSION_DIED_STATUS_PREFIX)).toBe(true);
  });

  test("ids that repeat on every turn never repeat across runs, and a resume reports the same session", async () => {
    const dd = dataDir();
    const taskId = uid("task");
    const first = await startTurn(dd, { taskId, prompt: "turn one" });
    expect(await first.agent.done).toBe(0);
    const second = await startTurn(dd, { taskId, argv: stubArgv("turn two", "--resume", SESSION) });
    expect(await second.agent.done).toBe(0);
    expect(second.sessions).toEqual([SESSION]);
    expect(stubLog(dd).map((c) => c.argv.includes("--resume"))).toEqual([false, true]);
    const ids = [...first.rows, ...second.rows].map((r) => r.id!);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(first.rows[0]!.data).toBe(second.rows[0]!.data); // the same text...
    expect(first.rows[0]!.id).not.toBe(second.rows[0]!.id); // ...is two rows
    expect(ids.every((i) => i.startsWith(`gemini:${first.runId}:`) || i.startsWith(`gemini:${second.runId}:`))).toBe(true);
  });

  test("an agent that cannot start: the host's fail record becomes a stderr row and code 1", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: ["/no/such/gemini-binary", "-p", "x"] });
    expect(await t.agent.done).toBe(1);
    expect(t.rows).toHaveLength(1);
    expect(t.rows[0]!.stream).toBe("stderr");
    expect(t.rows[0]!.data).toMatch(/^failed to start gemini: could not start the agent/);
    expect(t.launched).toBe(0);
    expect(await t.agent.stop(1000)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The core goes away and comes back
// ---------------------------------------------------------------------------------------------------------

/** A gemini that prints `init` and the first message after `gateStart` exists, the rest after `gateEnd` exists ("-" means no wait). */
function writeGated(dir: string): string {
  const script = path.join(dir, "gated-gemini.ts");
  writeFileSync(
    script,
    [
      'import { existsSync } from "node:fs";',
      "const [gateStart, gateEnd] = process.argv.slice(2);",
      'const wait = async (f: string) => { while (f !== "-" && !existsSync(f)) await Bun.sleep(20); };',
      'const line = (o: unknown) => Bun.write(Bun.stdout, JSON.stringify(o) + "\\n");',
      "await wait(gateStart!);",
      'await line({ type: "init", session_id: "sess-gated", model: "auto" });',
      'await line({ type: "message", role: "assistant", content: "first", delta: true });',
      "await wait(gateEnd!);",
      'await line({ type: "tool_use", tool_name: "ls", tool_id: "t1", parameters: {} });',
      'await line({ type: "tool_result", tool_id: "t1", status: "success", output: "x" });',
      'await line({ type: "message", role: "assistant", content: "second", delta: true });',
      'await line({ type: "result", status: "success", stats: {} });',
      "",
    ].join("\n"),
  );
  return script;
}

describe.skipIf(WINDOWS)("a core that goes away and comes back", () => {
  test("the session id appears mid-stream, the core goes, a fresh driver finds the host by run id: same rows as an uninterrupted run", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const whole = await startTurn(dd, { argv: scriptArgv(script, "-", "-") });
    expect(await whole.agent.done).toBe(0);
    expect(whole.rows.map((r) => r.stream)).toEqual(["assistant", "tool_use", "tool_result", "assistant"]);
    const gate = path.join(dd, "gate-end");
    const first = await startTurn(dd, { argv: scriptArgv(script, "-", gate) });
    await waitUntil(() => first.rows.length >= 1 && first.sessions.length === 1, 15_000, "the first rows and the session id");
    expect(first.sessions).toEqual(["sess-gated"]);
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
    const again = await reattachGeminiOnHost({ dataDir: dd, runId: first.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id), onLaunched: () => (launched += 1) });
    expect(again).not.toBeNull();
    expect(again!.hostId).toBe(first.agent.hostId);
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual(["sess-gated"]); // reported again by the replay
    expect(launched).toBe(1);
    expect(withoutRun(c.rows, first.runId)).toEqual(withoutRun(whole.rows, whole.runId)); // identical rows to an uninterrupted run
    expect(c.rows.slice(0, seenBefore.length)).toEqual(seenBefore); // what the first driver saw is a prefix, with the same ids
  });

  test("a crash before the session id is known loses nothing: the replay of the reattach reports it", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const gateStart = path.join(dd, "gate-start");
    const t = await startTurn(dd, { argv: scriptArgv(script, gateStart, "-") });
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "launched"), 15_000, "launched");
    t.agent.detach();
    expect(t.sessions).toEqual([]);
    writeFileSync(gateStart, "");
    const c = collector();
    const sessions: string[] = [];
    const again = await reattachGeminiOnHost({ dataDir: dd, runId: t.runId, hostId: t.agent.hostId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual(["sess-gated"]);
    expect(c.rows.map((r) => r.data)).toEqual(["first", '{"id":"t1","name":"ls","input":{},"serverSide":false}', '{"toolUseId":"t1","content":"x","isError":false}', "second"]);
  });

  test("the replay of any prefix of the log, then the rest, gives the rows of the whole log", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const t = await startTurn(dd, { argv: scriptArgv(script, "-", "-") });
    await t.agent.done;
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.length).toBeGreaterThan(6);
    const feed = (parts: HostRecord[][]) => {
      const c = collector();
      const sessions: string[] = [];
      const run = createOneshotRun({ adapter: geminiAdapter, runId: t.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
      for (const part of parts) for (const r of part) run.feed(r);
      return { rows: c.rows, sessions, run };
    };
    const whole = feed([recs]);
    expect(whole.rows).toEqual(t.rows); // replay equals what the live driver emitted
    expect(whole.sessions).toEqual(["sess-gated"]);
    for (let k = 0; k <= recs.length; k += 1) {
      const split = feed([recs.slice(0, k), recs.slice(k)]);
      expect(split.rows).toEqual(whole.rows);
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
    const again = await reattachGeminiOnHost({ dataDir: dd, runId: t.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(await again!.done).toBe(3);
    expect(c.rows).toEqual(t.rows);
    expect(sessions).toEqual(t.sessions);
    expect(await again!.stop(500)).toBe(true); // nothing to stop
  });

  test("a host that is gone with no end in its log rejects done with where it stopped, and settles nothing", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const t = await startTurn(dd, { argv: scriptArgv(script, "-", path.join(dd, "never")) });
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
    process.kill(agentPid, "SIGKILL");
  });

  test("a reattach for a run no host belongs to is null", async () => {
    const dd = dataDir();
    expect(await reattachGeminiOnHost({ dataDir: dd, runId: "no-such-run", onChunk: () => {} })).toBeNull();
    expect(await findHostsOfRun(dd, "no-such-run")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The terminal event, Stop
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("the terminal event ends the run", () => {
  test("gemini prints result and lingers: the run settles with 0 and the agent and its host are ended by a stop", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi __stub_linger__", lingerGraceMs: 300 });
    const code = await Promise.race([t.agent.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))]);
    expect(code).toBe(0); // "hung" while nothing settles the run at the terminal event
    const agentPid = launchedPid(dd, t.agent.hostId);
    expect(t.rows.some((r) => r.data.includes("Hello from the gemini stub."))).toBe(true);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "exit"), 15_000, "the exit record");
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["stop"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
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
    expect(cmdTypes(dd, t.agent.hostId)).toEqual([]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", code: 0, signal: null });
  });

  test("a core that comes back to a lingering agent replays the turn, settles with 0 at once and stops the agent", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_linger__", lingerGraceMs: 60_000 }); // this core would wait a minute
    const agentPid = await waitUntil(() => {
      const recs = readLogFrom(dd, t.agent.hostId).records;
      return recs.some((r) => r.k === "out" && r.line.includes('"result"')) ? launchedPid(dd, t.agent.hostId) : null;
    }, 15_000, "the terminal event");
    t.agent.detach();
    expect(cmdTypes(dd, t.agent.hostId)).toEqual([]);
    const again = collector();
    const back = await reattachGeminiOnHost({ dataDir: dd, runId: t.runId, onChunk: again.onChunk, lingerGraceMs: 200 });
    expect(back).not.toBeNull();
    expect(await Promise.race([back!.done, new Promise<"hung">((r) => setTimeout(() => r("hung"), 20_000))])).toBe(0);
    await waitUntil(() => !pidAlive(agentPid), 15_000, "the lingering agent to be ended");
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["stop"]);
  });
});

describe.skipIf(WINDOWS)("Stop", () => {
  test("a hung agent is ended by kill(): the stop is logged, SIGINT ends the stub, the run settles with no sentinel, stop() sees the exit", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the hung agent's session id");
    const agentPid = launchedPid(dd, t.agent.hostId);
    t.agent.kill();
    expect(await t.agent.done).toBe(1);
    expect(await t.agent.stop(5000)).toBe(true);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type)).toEqual(["stop"]);
    expect(recs.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    t.agent.kill(); // a second kill is a no-op
    expect(await t.agent.stop(500)).toBe(true);
  });

  test("an agent that ignores SIGINT and SIGTERM is ended after two waits, and stop() resolves only after the exit record", async () => {
    const dd = dataDir();
    const script = path.join(dd, "stubborn-gemini.ts");
    writeFileSync(
      script,
      [
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "init", session_id: "sess-stubborn" }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script, "-p", "x") });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the session id");
    const t0 = Date.now();
    expect(await t.agent.stop(15_000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 300 - 100); // AGETOR_HOST_TERM_WAIT_MS=300: SIGINT, 300 ms, SIGTERM, 300 ms, SIGKILL
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
    expect(await t.agent.done).toBe(1);
  });

  test("stop() with a time limit says false when the exit does not come in time, and the stop stays queued", async () => {
    const dd = dataDir();
    const script = path.join(dd, "slow-gemini.ts");
    writeFileSync(
      script,
      [
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "init", session_id: "sess-slow" }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script, "-p", "x"), hostEnv: { AGETOR_HOST_TERM_WAIT_MS: "1500" } });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the handlers to be installed");
    expect(await t.agent.stop(200)).toBe(false);
    expect(await t.agent.stop(20_000)).toBe(true);
    await t.agent.done;
  });

  test("the agent the host started leads its own process group, and a stop reaches the group", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "started");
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
    const script = path.join(dd, "parent-gemini.ts");
    const pidFile = path.join(dd, "child.pid");
    writeFileSync(
      script,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" }); writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'process.on("SIGINT", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "init", session_id: "sess-parent" }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script, "-p", "x") });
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
