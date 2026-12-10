// OpenCode 1.x over the agent host (docs/plans/agent-host-claude-sdk.md T53): the launch it builds, the parser against `createOpencodeLineProcessor`, and whole turns of the T24 opencode1
// stub through a real host process: success, long output, a crash, a failure, a stop, the one relaunch on "Session
// not found", a core that goes away and comes back.

// POSIX-only: real host processes and shell stubs, process groups. Windows skips explicitly.
const WINDOWS = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or CLAUDE_CONFIG_DIR
// makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
// Pinned before anything else loads (CLAUDE.md): nothing here may touch the real home or data dir.
const ROOT = mkdtempSync(path.join(tmpdir(), "ocr-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });

const { buildOpencodeHostLaunch, createOpencodeRunParser, opencodeAdapter, opencodeModelFromArgv, reattachOpencodeOnHost, spawnOpencodeOnHost } = await import("./opencode-run.ts");
const { createOpencodeLineProcessor } = await import("./opencode-run-events.ts");
const { OneshotHostLostError, createOneshotRun, findHostsOfRun } = await import("./oneshot-host.ts");
const { oneshotStubArgv } = await import("./fixtures/oneshot/index.ts");
const { readLogFrom } = await import("./host/client.ts");
const { hostPaths } = await import("./host/paths.ts");
const { makeDataDir, pidAlive, readState, waitUntil } = await import("./host/host-test-util.ts");
const { coreSpawn } = await import("./core-spawn.ts");
const { FX_USAGE_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");
const { opencodeResumeFailedStatusLine } = await import("../shared/opencode.ts");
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
  const d = makeDataDir("ocr-");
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
const stubDir = mkdtempSync(path.join(tmpdir(), "ocs-"));
dirs.push(stubDir);

const RUN_FLAGS = ["run", "--format", "json", "--thinking"];
const stubArgv = (...extra: string[]): string[] => [...oneshotStubArgv("opencode1"), ...RUN_FLAGS, ...extra];
const scriptArgv = (script: string, ...args: string[]): string[] => [process.execPath, script, ...args];

interface Turn {
  dd: string;
  taskId: string;
  runId: string;
  rows: Row[];
  sessions: string[];
  launched: number;
  hostIds: string[];
  agent: Awaited<ReturnType<typeof spawnOpencodeOnHost>>;
}

async function startTurn(
  dd: string,
  over: { argv?: string[]; freshArgv?: string[] | null; prompt?: string; env?: Record<string, string>; runId?: string; taskId?: string; messageId?: string; hostEnv?: Record<string, string>; major?: 1 | 2; spawn?: typeof coreSpawn } = {},
): Promise<Turn> {
  const c = collector();
  const turn: Turn = { dd, taskId: over.taskId ?? uid("task"), runId: over.runId ?? uid("run"), rows: c.rows, sessions: [], launched: 0, hostIds: [], agent: null as never };
  turn.agent = await spawnOpencodeOnHost({
    dataDir: dd,
    taskId: turn.taskId,
    runId: turn.runId,
    argv: over.argv ?? stubArgv(),
    freshArgv: over.freshArgv,
    env: { ONESHOT_STUB_STATE_DIR: stubDir, ONESHOT_STUB_LOG: path.join(dd, "stub.log"), ...over.env },
    cwd: dd,
    promptText: over.prompt ?? "say hello",
    messageId: over.messageId ?? uid("msg"),
    major: over.major ?? 1,
    onChunk: c.onChunk,
    onSessionId: (id) => turn.sessions.push(id),
    onLaunched: () => (turn.launched += 1),
    onHostId: (id) => turn.hostIds.push(id),
    host: { hostEnv: { ...FAST_HOST_ENV, AGETOR_HOST_TMP_BASE: dd, ...over.hostEnv }, launchWaitMs: 30_000, spawn: over.spawn },
  });
  cleanups.push(() => turn.agent.detach());
  return turn;
}

const stubLog = (dd: string): Array<{ argv: string[]; stdin: string | null; env: Record<string, string | boolean> }> =>
  readFileSync(path.join(dd, "stub.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as never);

const SES = /^ses_[A-Za-z0-9]+$/;
const agentOf = (dd: string, hostId: string): number => (readLogFrom(dd, hostId).records.find((r) => r.k === "launched") as Extract<HostRecord, { k: "launched" }>).agent.pid;
const cmdTypes = (dd: string, hostId: string): string[] => readLogFrom(dd, hostId).records.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type);

// ---------------------------------------------------------------------------------------------------------
// The launch: argv, environment and stdin
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("the launch", () => {
  const PROMPTS = [
    "say hello",
    "multi\nline\n  with 'quotes', \"double\", $HOME, `ticks`, \\ and unicode é 😀\n",
    "",
    "no trailing newline -",
  ];
  const ARGVS = [
    ["opencode", "run", "--format", "json", "--thinking"],
    ["opencode", "run", "--format", "json", "--thinking", "-m", "opencode/glm-5.3-flash-free#high", "--auto", "-s", "ses_abc123", "--title=it's a 'title'"],
    ["/opt/open code/bin/opencode", "run", "--format", "json", "--thinking", "--agent", "plan", "weird 'arg' $x"],
  ];

  test("the argv is unchanged, the prompt is the stdin byte for byte, the environment is this process's plus the harness env", () => {
    const processEnv = { PATH: "/usr/bin:/bin", HOME: "/h", AGETOR_API_TOKEN: "master" };
    for (const argv of ARGVS) {
      for (const promptText of PROMPTS) {
        const env = { OPENCODE_CONFIG_CONTENT: '{"a":"b c"}', XDG_DATA_HOME: "/x/data", EMPTY: "" };
        const host = buildOpencodeHostLaunch({ argv, env: { ...env }, promptText }, processEnv);
        expect(host.argv).toEqual(argv);
        expect(host.stdin).toBe(promptText); // byte for byte, no newline added
        for (const [k, v] of Object.entries(env)) expect(host.env[k]).toBe(v);
        expect(host.env.PATH).toBe("/usr/bin:/bin");
        expect(host.env.HOME).toBe("/h");
        expect(host.env.AGETOR_API_TOKEN).toBeUndefined();
      }
    }
  });

  test("the harness env map wins over this process's environment, and Agetor's own tokens never reach the agent", () => {
    const launch = buildOpencodeHostLaunch(
      { argv: ["opencode", "run"], env: { PATH: "/harness/bin", FOO: "1" }, promptText: "p" },
      { PATH: "/proc/bin", HOME: "/h", AGETOR_API_TOKEN: "master", FOO: "0" },
    );
    expect(launch.env).toMatchObject({ PATH: "/harness/bin", HOME: "/h", FOO: "1" });
    expect(launch.env.AGETOR_API_TOKEN).toBeUndefined();
    const ours = buildOpencodeHostLaunch({ argv: ["opencode", "run"], env: {}, promptText: "p" }, { PATH: "/proc/bin" });
    expect(ours.env.PATH).toBe("/proc/bin");
  });

  test("the model of a launch is the -m value of its argv, or none", () => {
    expect(opencodeModelFromArgv(["opencode", "run", "-m", "opencode/x#high"])).toBe("opencode/x#high");
    expect(opencodeModelFromArgv(["opencode", "run"])).toBeNull();
    expect(opencodeModelFromArgv(["opencode", "run", "-m"])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------
// The parser is createOpencodeLineProcessor's
// ---------------------------------------------------------------------------------------------------------

const fixture = (name: string): string[] => readFileSync(path.join(import.meta.dir, "fixtures", "opencode", name), "utf8").split("\n").filter((l) => l.trim() !== "");

describe("the parser", () => {
  for (const name of ["v1-run-tools-todowrite.jsonl", "v1-run-subagent.jsonl", "v1-run-error-bad-model.jsonl"]) {
    test(`${name}: every line gives the chunks the line processor gives, the session id on the first line that carries one`, () => {
      const lines = fixture(name);
      const direct: Array<{ stream: RunEventStream; data: string }> = [];
      const sessionsDirect: string[] = [];
      const proc = createOpencodeLineProcessor({ onChunk: (stream, data) => direct.push({ stream, data }), onSessionId: (id) => sessionsDirect.push(id), major: 1, model: null });
      for (const l of lines) proc.feed(l);
      const parser = createOpencodeRunParser({ major: 1, model: null, attempt: 1 });
      const rows: Row[] = [];
      const found: Array<string | undefined> = [];
      lines.forEach((l, i) => {
        const r = parser.line("out", l, (stream, data, key) => rows.push({ stream, data, id: key ?? `n${i}` }));
        found.push(r?.sessionId);
      });
      expect(rows.map(({ stream, data }) => ({ stream, data }))).toEqual(direct);
      expect(direct.length).toBeGreaterThan(0);
      expect(found.filter(Boolean)).toEqual(sessionsDirect);
      expect(sessionsDirect).toHaveLength(1);
      expect(found.findIndex(Boolean)).toBe(lines.findIndex((l) => /"sessionID":"ses_/.test(l)));
      expect(parser.result()).toMatchObject({ sessionId: sessionsDirect[0] });
    });
  }

  test("a line from stderr goes through the same processor: an ANSI-wrapped `Error: Session not found` is the resume failure", () => {
    const parser = createOpencodeRunParser({ major: 1, model: null, attempt: 1 });
    const rows: string[] = [];
    parser.line("err", "\u001b[91m\u001b[1mError: \u001b[0mSession not found", (stream, data) => rows.push(`${stream}:${data}`));
    expect(parser.result().resumeNotFound).toBe(true);
    expect(parser.result().failed).toBe(true);
    const code = parser.exit({ code: 1, signal: null, stopped: false }, () => {});
    expect(code).toBe(1);
  });

  test("blank lines are dropped", () => {
    const parser = createOpencodeRunParser({ major: 1, model: null, attempt: 1 });
    const rows: string[] = [];
    for (const l of ["", "   "]) parser.line("out", l, (stream, data) => rows.push(`${stream}:${data}`));
    expect(rows).toEqual([]);
  });

  test("a second attempt names its rows by the line they come from, so they never repeat the first attempt's", () => {
    const lines = fixture("v1-run-tools-todowrite.jsonl");
    const ids = (attempt: number): Array<string | undefined> => {
      const parser = createOpencodeRunParser({ major: 1, model: null, attempt });
      const out: Array<string | undefined> = [];
      for (const l of lines) parser.line("out", l, (_s, _d, key) => out.push(key));
      return out;
    };
    expect(ids(1).every((k) => k === undefined)).toBe(true); // the runner names them `opencode:<run>:<seq>:<index>`
    const second = ids(2);
    expect(second.length).toBeGreaterThan(2);
    expect(second.every((k) => /^a2:\d+:\d+$/.test(k ?? ""))).toBe(true);
    expect(new Set(second).size).toBe(second.length);
  });

  test("the verdict: exit 0 is success, an error event or a non-zero exit is not, and a failure with no error line says why", () => {
    const exit = (lines: string[], info: { code: number | null; signal?: string | null; stopped?: boolean }, major: 1 | 2 = 1) => {
      const p = createOpencodeRunParser({ major, model: null, attempt: 1 });
      const out: string[] = [];
      for (const l of lines) p.line("out", l, () => {});
      const code = p.exit({ code: info.code, signal: info.signal ?? null, stopped: info.stopped ?? false }, (stream, data) => out.push(`${stream}:${data}`));
      return { code, out };
    };
    const ok = fixture("v1-run-tools-todowrite.jsonl");
    expect(exit(ok, { code: 0 })).toEqual({ code: 0, out: [] });
    expect(exit(ok, { code: 0 }, 2).code).toBe(0);
    const bad = fixture("v1-run-error-bad-model.jsonl");
    expect(exit(bad, { code: 0 }).code).toBe(1); // an error event wins over exit 0
    expect(exit(bad, { code: 1 })).toMatchObject({ code: 1 });
    expect(exit(bad, { code: 1 }).out.some((l) => l.includes("exited with code"))).toBe(false); // the error line already says why
    expect(exit([], { code: 1 })).toEqual({ code: 1, out: ["status:opencode: exited with code 1"] });
    expect(exit([], { code: 2 }).code).toBe(2);
    const killed = exit(ok, { code: null, signal: "SIGKILL" });
    expect(killed.code).toBe(1);
    expect(killed.out).toHaveLength(1);
    expect(killed.out[0]!.startsWith(`status:${SESSION_DIED_STATUS_PREFIX}`)).toBe(true);
    // a Stop: the signal ends the process and the run settles 130, with nothing added
    expect(exit(ok, { code: null, signal: "SIGINT", stopped: true })).toEqual({ code: 130, out: [] });
    expect(exit(ok, { code: 7, stopped: true })).toEqual({ code: 7, out: [] });
  });

  test("the adapter hands the parser of each run to `capture`", () => {
    let seen = 0;
    const a = opencodeAdapter({ capture: () => (seen += 1) });
    expect(a.kind).toBe("opencode");
    a.createParser({ runId: "r1" });
    a.createParser({ runId: "r2" });
    expect(seen).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Whole turns through a real host
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("a turn through a real host (the T24 opencode1 stub)", () => {
  test("success: the prompt arrives on stdin as is, rows have ids of the new shape, the session id is saved, the host id and launch are reported", async () => {
    const dd = dataDir();
    const prompt = "say hello\nsecond line with 'quotes' é";
    const t = await startTurn(dd, { prompt });
    expect(await t.agent.done).toBe(0);
    const stubCalls = stubLog(dd);
    expect(stubCalls).toHaveLength(1);
    expect(stubCalls[0]!.stdin).toBe(prompt);
    expect(stubCalls[0]!.argv).toEqual(RUN_FLAGS);
    expect(t.rows.map((r) => `${r.stream}:${r.data}`)).toContain("assistant:Hello from the opencode stub.");
    for (const r of t.rows) expect(r.id).toMatch(new RegExp(`^opencode:${t.runId}:\\d+:\\d+$`));
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(t.rows.length);
    expect(t.sessions).toHaveLength(1);
    expect(t.sessions[0]).toMatch(SES);
    expect(t.launched).toBe(1);
    expect(t.hostIds).toEqual([t.agent.hostId]);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs[0]).toMatchObject({ k: "cmd", type: "prompt" });
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(await findHostsOfRun(dd, t.runId)).toEqual([t.agent.hostId]);
    expect(t.agent.writeInput("x")).toBe(false); // a follow-up is a new turn, never input to `opencode run`
  });

  test("the agent runs with the environment the launch built", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "x", env: { XDG_DATA_HOME: "/pinned/xdg", OPENCODE_DISABLE_AUTOUPDATE: "1" } });
    await t.agent.done;
    const call = stubLog(dd)[0]!;
    expect(call.env.XDG_DATA_HOME).toBe("/pinned/xdg");
    expect(call.env.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
    expect(call.env.HOME).toBe(process.env.HOME);
  });

  test("long output: every row has its own id and all of it arrives in order", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "go __stub_long__" });
    expect(await t.agent.done).toBe(0);
    const texts = t.rows.filter((r) => r.stream === "assistant");
    expect(texts).toHaveLength(300);
    expect(texts.map((r) => r.data.split(":")[0])).toEqual(Array.from({ length: 300 }, (_, i) => `line ${i}`));
    expect(new Set(t.rows.map((r) => r.id)).size).toBe(t.rows.length);
    expect(texts.reduce((n, r) => n + r.data.length, 0)).toBeGreaterThan(100_000);
  });

  test("a crash with an exit code: the output so far, the reason, the real code, and the session id was known before the crash", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_crash_7__" });
    expect(await t.agent.done).toBe(7);
    expect(t.rows.map((r) => r.data)).toContain("working on it");
    // OpenCode's stderr is not output: only an `Error:` line is, so the reason is the exit code
    expect(t.rows.some((r) => r.stream === "status" && r.data === "opencode: exited with code 7")).toBe(true);
    expect(t.rows.every((r) => r.id !== undefined)).toBe(true);
    expect(t.sessions).toHaveLength(1);
  });

  test("a failed turn: the error event gives 1 and shows its message; a silent exit 0 is a success with no output", async () => {
    const dd = dataDir();
    const failed = await startTurn(dd, { prompt: "__stub_error__" });
    expect(await failed.agent.done).toBe(1);
    expect(failed.rows.some((r) => r.data.includes("Unexpected server error"))).toBe(true);
    expect(failed.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    const silent = await startTurn(dd, { prompt: "__stub_silent__" });
    expect(await silent.agent.done).toBe(0); // OpenCode 1.x has no terminal event: the exit code is the verdict
    expect(silent.rows).toEqual([]);
    expect(silent.sessions).toEqual([]);
  });

  test("a failure before any session says why: the Error line, and the exit code", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_presession_error__" });
    expect(await t.agent.done).toBe(1);
    expect(t.rows.some((r) => r.data.includes("Unable to connect"))).toBe(true);
    expect(t.sessions).toEqual([]);
  });

  /** A stand-in for `opencode run`: reads the prompt, prints a captured fixture, exits with `code`. */
  function fixtureScript(dd: string, fixtureName: string, code: number): string {
    const script = path.join(dd, `fixture-${uid("s")}.mjs`);
    const file = path.join(import.meta.dir, "fixtures", "opencode", fixtureName);
    writeFileSync(
      script,
      ["import { readFileSync } from \"node:fs\";", "for await (const _ of process.stdin) {}", `process.stdout.write(readFileSync(${JSON.stringify(file)}, "utf8"));`, `process.exit(${code});`, ""].join("\n"),
    );
    return script;
  }

  test("a 402 is hinted from the model of the launch's argv: Zen yes, Go no (the -m value, effort variant included); an explicit model wins", async () => {
    const statusOf = async (model: string, explicit?: string): Promise<string[]> => {
      const dd = dataDir();
      const script = fixtureScript(dd, "v2-run-error-insufficient-funds.jsonl", 1);
      const c = collector();
      const agent = await spawnOpencodeOnHost({
        dataDir: dd, taskId: uid("task"), runId: uid("run"), argv: scriptArgv(script, "run", "-m", model), env: {}, cwd: dd, promptText: "x", messageId: uid("msg"), major: 2,
        onChunk: c.onChunk, ...(explicit ? { model: explicit } : {}),
        host: { hostEnv: { ...FAST_HOST_ENV, AGETOR_HOST_TMP_BASE: dd }, launchWaitMs: 30_000 },
      });
      cleanups.push(() => agent.detach());
      await agent.done;
      return c.rows.filter((r) => r.stream === "status" && r.data.includes("Insufficient account funds")).map((r) => r.data);
    };
    const zen = await statusOf("opencode/deepseek-v4.1-flash#high");
    expect(zen).toHaveLength(1);
    expect(zen[0]).toContain("(OpenCode Go)");
    expect(await statusOf("opencode-go/deepseek-v4.1-flash")).toEqual(["opencode: Upstream request failed: Insufficient account funds"]);
    expect((await statusOf("opencode/x", "opencode-go/x"))[0]).not.toContain("(OpenCode Go)");
  });

  test("v2 `run` with a missing final step_finish: usage is reconciled from the session export before the run settles", async () => {
    const exportMod = await import("./opencode-export.ts");
    const prev = exportMod.__forTest.setExportRunner(async (a) => {
      expect(a.standalone).toBe(true);
      return exportMod.parseOpencodeExport(readFileSync(path.join(import.meta.dir, "fixtures", "opencode", "v2-session-export.json"), "utf8"), 2);
    });
    try {
      const dd = dataDir();
      const script = fixtureScript(dd, "v2-run-tools-todowrite.jsonl", 0);
      const t = await startTurn(dd, { argv: scriptArgv(script, "run", "--standalone"), major: 2 });
      expect(await t.agent.done).toBe(0);
      const rec = t.rows.find((r) => r.id === `opencode:${t.runId}:usage-reconciled`);
      expect(rec).toBeDefined();
      // Sum over the export's assistant messages after its last user message.
      expect(JSON.parse(rec!.data.slice(FX_USAGE_STATUS_PREFIX.length)).turn.inputTokens).toBe(5489 + 498 + 419);
    } finally {
      exportMod.__forTest.setExportRunner(prev);
    }
  });

  test("ids never repeat across runs: two turns that print the same text are two rows", async () => {
    const dd = dataDir();
    const taskId = uid("task");
    const first = await startTurn(dd, { taskId, prompt: "turn one" });
    expect(await first.agent.done).toBe(0);
    const session = first.sessions[0]!;
    const second = await startTurn(dd, { taskId, prompt: "turn two", argv: stubArgv("-s", session) });
    expect(await second.agent.done).toBe(0);
    expect(second.sessions).toEqual([session]);
    expect(stubLog(dd).map((c) => c.argv.includes("-s"))).toEqual([false, true]);
    const a = first.rows.find((r) => r.data === "Hello from the opencode stub.")!;
    const b = second.rows.find((r) => r.data === "Hello from the opencode stub.")!;
    expect(a.id).not.toBe(b.id);
    expect([...first.rows, ...second.rows].every((r) => !r.id!.startsWith("opencode:text:"))).toBe(true);
  });

  test("an agent that cannot start: the host's fail record becomes a stderr row and code 1", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: ["/no/such/opencode-binary", ...RUN_FLAGS] });
    expect(await t.agent.done).toBe(1);
    expect(t.rows.some((r) => r.stream === "stderr")).toBe(true);
    expect(t.launched).toBe(0);
    expect(await t.agent.stop(1000)).toBe(true);
  });

  test("beforeSettle runs before done resolves and is told the code and the session id; a throwing hook does not hang the run", async () => {
    const dd = dataDir();
    const seen: Array<{ code: number; sessionId: string | null }> = [];
    const c = collector();
    const a = await spawnOpencodeOnHost({
      dataDir: dd, taskId: uid("task"), runId: uid("run"), argv: stubArgv(), env: { ONESHOT_STUB_STATE_DIR: stubDir, ONESHOT_STUB_LOG: path.join(dd, "stub.log") }, cwd: dd,
      promptText: "p", messageId: uid("msg"), major: 1, onChunk: c.onChunk,
      beforeSettle: async (info) => {
        seen.push(info);
        throw new Error("hook failed");
      },
      host: { hostEnv: { ...FAST_HOST_ENV, AGETOR_HOST_TMP_BASE: dd }, launchWaitMs: 30_000 },
    });
    cleanups.push(() => a.detach());
    expect(await a.done).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.code).toBe(0);
    expect(seen[0]!.sessionId).toMatch(SES);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The one relaunch on "Session not found"
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("a resume OpenCode does not know is relaunched once, on a new host", () => {
  const UNKNOWN = "ses_0123456789abUNKNOWNsession0";
  const fresh = (...extra: string[]): string[] => stubArgv(...extra, "--title=fresh");

  test("the first host ends with the resume failure; a second host runs the fresh argv with the same prompt and the same message id", async () => {
    const dd = dataDir();
    const messageId = uid("msg");
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: fresh(), messageId, prompt: "retry me" });
    expect(await t.agent.done).toBe(0);
    const calls = stubLog(dd);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.argv).toEqual([...RUN_FLAGS, "-s", UNKNOWN]);
    expect(calls[1]!.argv).toEqual([...RUN_FLAGS, "--title=fresh"]);
    expect(calls[1]!.stdin).toBe("retry me");
    expect(calls[0]!.stdin).toBe("retry me");
    // two hosts, one run; the second carries the same message id
    expect(t.hostIds).toHaveLength(2);
    expect(new Set(t.hostIds).size).toBe(2);
    expect(t.agent.hostId).toBe(t.hostIds[1]!);
    expect((await findHostsOfRun(dd, t.runId)).sort()).toEqual([...t.hostIds].sort());
    for (const hid of t.hostIds) expect(readLogFrom(dd, hid).records.find((r) => r.k === "cmd")).toMatchObject({ type: "prompt", msg: messageId });
    expect(t.launched).toBe(2);
    // the breadcrumb, then the second attempt's rows with their own ids
    const crumb = t.rows.find((r) => r.data === opencodeResumeFailedStatusLine(UNKNOWN));
    expect(crumb?.id).toBe(`opencode:${t.runId}:fresh-retry`);
    expect(t.rows.some((r) => r.data === "Hello from the opencode stub.")).toBe(true);
    const ids = t.rows.map((r) => r.id!);
    expect(new Set(ids).size).toBe(ids.length);
    expect(t.rows.filter((r) => r.data === "Hello from the opencode stub.")[0]!.id).toMatch(new RegExp(`^opencode:${t.runId}:a2:\\d+:\\d+$`));
    // the session id of the fresh session is what is saved
    expect(t.sessions.at(-1)).toMatch(SES);
    expect(t.sessions.at(-1)).not.toBe(UNKNOWN);
  });

  test("it is not a loop: when the second attempt fails the same way, the run ends with its code and no third host starts", async () => {
    const dd = dataDir();
    // the fresh argv resumes another unknown id too, so the second host fails with "Session not found" again
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: stubArgv("-s", "ses_zzzzzzzzzzzzUNKNOWNagain000") });
    expect(await t.agent.done).toBe(1);
    expect(stubLog(dd)).toHaveLength(2);
    expect(t.hostIds).toHaveLength(2);
    expect((await findHostsOfRun(dd, t.runId)).length).toBe(2);
  });

  test("a failure that is not the resume failure is not relaunched", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: fresh(), prompt: "__stub_presession_error__" });
    // the stub reports the pre-session failure for this prompt before it checks the resume id
    expect(await t.agent.done).toBe(1);
    expect(stubLog(dd)).toHaveLength(1);
    expect(t.hostIds).toHaveLength(1);
  });

  test("with no fresh argv there is nothing to relaunch with", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: null });
    expect(await t.agent.done).toBe(1);
    expect(stubLog(dd)).toHaveLength(1);
    expect(t.hostIds).toHaveLength(1);
  });

  test("a known session resumes as is: no relaunch, the same session id", async () => {
    const dd = dataDir();
    const first = await startTurn(dd, { prompt: "turn one" });
    expect(await first.agent.done).toBe(0);
    const t = await startTurn(dd, { argv: stubArgv("-s", first.sessions[0]!), freshArgv: fresh(), prompt: "turn two" });
    expect(await t.agent.done).toBe(0);
    expect(t.sessions).toEqual([first.sessions[0]!]);
    expect(t.hostIds).toHaveLength(1);
    expect(stubLog(dd)).toHaveLength(2);
  });

  test("a Stop never relaunches: kill() settles the first host's end as the run's", async () => {
    const dd = dataDir();
    const gate = path.join(dd, "gate");
    const script = path.join(dd, "slow-notfound.ts");
    // prints the resume failure only after the gate exists, so the Stop lands first
    writeFileSync(
      script,
      [
        'import { existsSync } from "node:fs";',
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});', // the Stop's signals do not end it: it still prints the failure afterwards
        "for await (const _ of process.stdin) {}",
        `while (!existsSync(${JSON.stringify(gate)})) await Bun.sleep(20);`,
        'await Bun.write(Bun.stderr, "Error: Session not found\\n");',
        "process.exitCode = 1;",
        "",
      ].join("\n"),
    );
    // a long wait before the host escalates, so the failure line is printed by the agent itself on a loaded machine too
    const t = await startTurn(dd, { argv: scriptArgv(script), freshArgv: fresh(), hostEnv: { AGETOR_HOST_TERM_WAIT_MS: "20000" } });
    await waitUntil(() => readLogFrom(dd, t.agent.hostId).records.some((r) => r.k === "launched"), 15_000, "launched");
    t.agent.kill();
    await waitUntil(() => cmdTypes(dd, t.agent.hostId).includes("stop"), 15_000, "the stop to be logged");
    writeFileSync(gate, "");
    expect([1, 130]).toContain(await t.agent.done); // its own code when it exits by itself after the Stop, 130 when the signal ends it: never a second host
    expect(t.hostIds).toHaveLength(1);
    expect(await findHostsOfRun(dd, t.runId)).toEqual([t.agent.hostId]);
  });

  test("the reattach replays both hosts, oldest first, with the same rows as the live run", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: fresh(), prompt: "p" });
    expect(await t.agent.done).toBe(0);
    const c = collector();
    const sessions: string[] = [];
    const back = await reattachOpencodeOnHost({ dataDir: dd, runId: t.runId, major: 1, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(back).not.toBeNull();
    expect(back!.hostId).toBe(t.hostIds[1]!);
    expect(await back!.done).toBe(0);
    expect(c.rows).toEqual(t.rows);
    expect(sessions.at(-1)).toBe(t.sessions.at(-1)!);
  });

  test("the reattach orders the hosts by the launches, not by the clock: a log whose times are a day ahead is still the first host", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: fresh(), prompt: "p" });
    expect(await t.agent.done).toBe(0);
    const [first, second] = t.hostIds as [string, string];
    // A clock step between the two launches: the first host's records now read later than the second's.
    const logFile = hostPaths(dd, first).log;
    writeFileSync(logFile, readFileSync(logFile, "utf8").replace(/"at":(\d+)/g, (_m, n: string) => `"at":${Number(n) + 86_400_000}`));
    expect(Math.min(...readLogFrom(dd, first).records.map((r) => r.at))).toBeGreaterThan(Math.max(...readLogFrom(dd, second).records.map((r) => r.at)));
    for (const hostId of [undefined, second]) {
      const c = collector();
      const back = await reattachOpencodeOnHost({ dataDir: dd, runId: t.runId, major: 1, hostId, onChunk: c.onChunk });
      expect(back!.hostId).toBe(second);
      expect(await back!.done).toBe(0);
      expect(c.rows).toEqual(t.rows);
    }
  });

  /** A `spawn` that holds the host of the second launch back until `gate` exists: that launch is then in flight, for as long as a test wants. */
  function gatedSecondLaunch(gate: string): { spawn: typeof coreSpawn; calls: () => number } {
    let calls = 0;
    const spawn = ((argv: string[], o: Parameters<typeof coreSpawn>[1]) => {
      calls += 1;
      if (calls !== 2) return coreSpawn(argv, o);
      return coreSpawn(["/bin/sh", "-c", 'while [ ! -e "$0" ]; do sleep 0.02; done; exec "$@"', gate, ...argv], o);
    }) as typeof coreSpawn;
    return { spawn, calls: () => calls };
  }

  const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out waiting for ${what}`)), ms))]);

  function waitingAgent(dd: string): string {
    const script = path.join(dd, "second-attempt.ts");
    writeFileSync(
      script,
      [
        'import { existsSync } from "node:fs";',
        "const gate = process.argv[2]!;",
        "for await (const _ of process.stdin) {}",
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "step_start", sessionID: "ses_second0123456789abcdefghi", part: { id: "prt_1", type: "step-start" } }) + "\\n");',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "text", sessionID: "ses_second0123456789abcdefghi", part: { id: "prt_2", messageID: "msg_1", type: "text", text: "from the second host", time: { start: 1, end: 2 } } }) + "\\n");',
        "while (!existsSync(gate)) await Bun.sleep(20);",
        "",
      ].join("\n"),
    );
    return script;
  }

  test("a Stop that comes in while the second host is being launched is carried out on it", async () => {
    const dd = dataDir();
    const launchGate = path.join(dd, "launch-gate");
    const endGate = path.join(dd, "end-gate"); // never opened: only the Stop can end the second agent
    const seam = gatedSecondLaunch(launchGate);
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: scriptArgv(waitingAgent(dd), endGate), spawn: seam.spawn });
    await waitUntil(() => seam.calls() === 2, 30_000, "the second host to be launching");
    t.agent.kill(); // the first host is long finished: this reaches nothing, and the second does not exist yet
    writeFileSync(launchGate, "");
    await waitUntil(() => t.hostIds.length === 2, 30_000, "the second host to be launched");
    const agentPid = agentOf(dd, t.hostIds[1]!);
    cleanups.push(() => {
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {
        /* gone */
      }
    });
    const code = await within(t.agent.done, 15_000, "the run to end after the Stop");
    expect([1, 130]).toContain(code);
    expect(cmdTypes(dd, t.hostIds[1]!)).toEqual(["prompt", "stop"]);
    expect(pidAlive(agentPid)).toBe(false);
  });

  test("a stop(timeout) that comes in while the second host is being launched is carried out on it, too", async () => {
    const dd = dataDir();
    const launchGate = path.join(dd, "launch-gate");
    const seam = gatedSecondLaunch(launchGate);
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: scriptArgv(waitingAgent(dd), path.join(dd, "end-gate")), spawn: seam.spawn });
    await waitUntil(() => seam.calls() === 2, 30_000, "the second host to be launching");
    void t.agent.stop(5_000);
    writeFileSync(launchGate, "");
    await waitUntil(() => t.hostIds.length === 2, 30_000, "the second host to be launched");
    cleanups.push(() => {
      try {
        process.kill(agentOf(dd, t.hostIds[1]!), "SIGKILL");
      } catch {
        /* gone */
      }
    });
    expect([1, 130]).toContain(await within(t.agent.done, 15_000, "the run to end after the stop"));
    expect(cmdTypes(dd, t.hostIds[1]!)).toEqual(["prompt", "stop"]);
  });

  test("a detach that comes in while the second host is being launched leaves it running and unfollowed: its rows reach no one until a reattach", async () => {
    const dd = dataDir();
    const launchGate = path.join(dd, "launch-gate");
    const endGate = path.join(dd, "end-gate");
    const seam = gatedSecondLaunch(launchGate);
    const t = await startTurn(dd, { argv: stubArgv("-s", UNKNOWN), freshArgv: scriptArgv(waitingAgent(dd), endGate), spawn: seam.spawn });
    await waitUntil(() => seam.calls() === 2, 30_000, "the second host to be launching");
    const before = t.rows.length;
    t.agent.detach();
    writeFileSync(launchGate, "");
    await waitUntil(() => t.hostIds.length === 2, 30_000, "the second host to be launched");
    await waitUntil(() => readLogFrom(dd, t.hostIds[1]!).records.some((r) => r.k === "out" && r.line.includes("from the second host")), 15_000, "the second agent's output");
    writeFileSync(endGate, "");
    await waitUntil(() => readLogFrom(dd, t.hostIds[1]!).records.some((r) => r.k === "exit"), 15_000, "the second agent to end");
    // A reattach reads the whole log; by the time it is done, a driver still attached would have had every row.
    const c = collector();
    const back = await reattachOpencodeOnHost({ dataDir: dd, runId: t.runId, major: 1, onChunk: c.onChunk });
    expect(await back!.done).toBe(0);
    expect(c.rows.some((r) => r.data === "from the second host")).toBe(true);
    expect(t.rows.slice(before).filter((r) => r.id?.includes(":a2:"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The core goes away and comes back
// ---------------------------------------------------------------------------------------------------------

/** An opencode that prints the session id and the first line after `gateStart` exists, the rest after `gateEnd` exists ("-" means no wait). */
function writeGated(dir: string): string {
  const script = path.join(dir, "gated-opencode.ts");
  writeFileSync(
    script,
    [
      'import { existsSync } from "node:fs";',
      "const [gateStart, gateEnd] = process.argv.slice(2);",
      "const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer);",
      "const prompt = Buffer.concat(chunks).toString('utf8');",
      'const wait = async (f: string) => { while (f !== "-" && !existsSync(f)) await Bun.sleep(20); };',
      'const line = (type: string, part: Record<string, unknown>) => Bun.write(Bun.stdout, JSON.stringify({ type, timestamp: 1, sessionID: "ses_gated0123456789abcdefghij", part }) + "\\n");',
      "await wait(gateStart!);",
      'await line("step_start", { id: "prt_1", messageID: "msg_1", type: "step-start" });',
      'await line("text", { id: "prt_2", messageID: "msg_1", type: "text", text: "first", time: { start: 1, end: 2 } });',
      "await wait(gateEnd!);",
      'await line("text", { id: "prt_3", messageID: "msg_1", type: "text", text: "second (" + prompt.length + ")", time: { start: 3, end: 4 } });',
      'await line("step_finish", { id: "prt_4", reason: "stop", messageID: "msg_1", type: "step-finish", tokens: { total: 3, input: 1, output: 2, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0 });',
      "",
    ].join("\n"),
  );
  return script;
}
const GATED_SESSION = "ses_gated0123456789abcdefghij";

describe.skipIf(WINDOWS)("a core that goes away and comes back", () => {
  test("the session id appears mid-stream, the core goes, a fresh driver finds the host by run id: same rows as an uninterrupted run", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const whole = await startTurn(dd, { argv: scriptArgv(script, "-", "-"), prompt: "same prompt" });
    expect(await whole.agent.done).toBe(0);
    expect(whole.rows.map((r) => r.data).filter((d) => d === "first" || d.startsWith("second"))).toEqual(["first", "second (11)"]);
    const gate = path.join(dd, "gate-end");
    const first = await startTurn(dd, { argv: scriptArgv(script, "-", gate), prompt: "same prompt" });
    await waitUntil(() => first.rows.length >= 1 && first.sessions.length === 1, 15_000, "the first rows and the session id");
    expect(first.sessions).toEqual([GATED_SESSION]);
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
    const again = await reattachOpencodeOnHost({ dataDir: dd, runId: first.runId, major: 1, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id), onLaunched: () => (launched += 1) });
    expect(again).not.toBeNull();
    expect(again!.hostId).toBe(first.agent.hostId);
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual([GATED_SESSION]); // reported again by the replay
    expect(launched).toBe(1);
    expect(withoutRun(c.rows, first.runId)).toEqual(withoutRun(whole.rows, whole.runId)); // identical rows to an uninterrupted run
    expect(c.rows.slice(0, seenBefore.length)).toEqual(seenBefore); // what the first driver saw is a prefix, with the same ids
  });

  test("the session id is saved whenever it appears, including during replay: a crash before it was known loses nothing", async () => {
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
    const again = await reattachOpencodeOnHost({ dataDir: dd, runId: t.runId, hostId: t.agent.hostId, major: 1, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
    expect(await again!.done).toBe(0);
    expect(sessions).toEqual([GATED_SESSION]);
    expect(c.rows.map((r) => r.data).filter((d) => d === "first" || d.startsWith("second"))).toEqual(["first", "second (1)"]);
  });

  test("the replay of any prefix of the log, then the rest, gives the rows of the whole log", async () => {
    const dd = dataDir();
    const script = writeGated(dd);
    const t = await startTurn(dd, { argv: scriptArgv(script, "-", "-"), prompt: "p" });
    await t.agent.done;
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.length).toBeGreaterThan(6);
    const feed = (parts: HostRecord[][]) => {
      const c = collector();
      const sessions: string[] = [];
      const run = createOneshotRun({ adapter: opencodeAdapter({ major: 1 }), runId: t.runId, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
      for (const part of parts) for (const r of part) run.feed(r);
      return { rows: c.rows, sessions, run };
    };
    const whole = feed([recs]);
    expect(whole.rows).toEqual(t.rows); // replay equals what the live driver emitted
    expect(whole.sessions).toEqual([GATED_SESSION]);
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
    const again = await reattachOpencodeOnHost({ dataDir: dd, runId: t.runId, major: 1, onChunk: c.onChunk, onSessionId: (id) => sessions.push(id) });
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
    const agentPid = agentOf(dd, t.agent.hostId);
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
    expect(await reattachOpencodeOnHost({ dataDir: dd, runId: "no-such-run", major: 1, onChunk: () => {} })).toBeNull();
    expect(await findHostsOfRun(dd, "no-such-run")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Stop
// ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS)("Stop", () => {
  test("a hung agent is ended by kill(): the stop is logged, the run settles 130 or the signal's code, with no sentinel, and stop() sees the exit", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the hung agent's session id");
    const agentPid = agentOf(dd, t.agent.hostId);
    t.agent.kill();
    const code = await t.agent.done;
    expect(code === 130 || code === 1).toBe(true);
    expect(await t.agent.stop(5000)).toBe(true);
    const recs = readLogFrom(dd, t.agent.hostId).records;
    expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type)).toEqual(["prompt", "stop"]);
    expect(recs.at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agentPid)).toBe(false);
    expect(t.rows.some((r) => r.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(false);
    t.agent.kill(); // a second kill is a no-op
    expect(await t.agent.stop(500)).toBe(true);
  });

  test("an agent that ignores SIGINT and SIGTERM is ended after two waits, and stop() resolves only after the exit record", async () => {
    const dd = dataDir();
    const script = path.join(dd, "stubborn-opencode.ts");
    writeFileSync(
      script,
      [
        "for await (const _ of process.stdin) {}",
        'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {});',
        'await Bun.write(Bun.stdout, JSON.stringify({ type: "step_start", sessionID: "ses_stubborn0123456789abcdefg", part: { id: "prt_1", type: "step-start" } }) + "\\n");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const t = await startTurn(dd, { argv: scriptArgv(script), prompt: "p" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "the session id");
    const t0 = Date.now();
    expect(await t.agent.stop(15_000)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2 * 300 - 100); // AGETOR_HOST_TERM_WAIT_MS=300: SIGINT, 300 ms, SIGTERM, 300 ms, SIGKILL
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
    await t.agent.done;
  });

  test("a turn whose agent exits by itself is never stopped: its exit code is its own", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "say hi" });
    expect(await t.agent.done).toBe(0);
    expect(cmdTypes(dd, t.agent.hostId)).toEqual(["prompt"]);
    expect(readLogFrom(dd, t.agent.hostId).records.at(-1)).toMatchObject({ k: "exit", code: 0, signal: null });
  });

  test("the agent the host started leads its own process group", async () => {
    const dd = dataDir();
    const t = await startTurn(dd, { prompt: "__stub_hang__" });
    await waitUntil(() => t.sessions.length === 1, 15_000, "started");
    const agentPid = agentOf(dd, t.agent.hostId);
    const ps = coreSpawn(["/bin/ps", "-o", "pgid=", "-p", String(agentPid)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const pgid = Number((await new Response(ps.stdout as ReadableStream<Uint8Array>).text()).trim());
    await ps.exited;
    expect(pgid).toBe(agentPid);
    t.agent.kill();
    await t.agent.done;
  });
});
