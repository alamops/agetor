// POSIX-only: the stubs are run as real child processes through a /bin/sh shim.
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly there.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "../../test-data-dir.ts";
import { childEnv, coreSpawn } from "../../core-spawn.ts";
import type { RunEventStream } from "../../../shared/types.ts";
import type { OneshotKind } from "./index.ts";

// Every directory a stub or the code under test could write to is a temp folder, pinned before
// any dynamic import (the drivers import db-path.ts, which freezes the data dir).
const root = mkdtempSync(path.join(tmpdir(), "agetor-oneshot-stubs-"));
const dataDir = path.join(root, "data");
const pinned = {
  HOME: path.join(root, "home"),
  CLAUDE_CONFIG_DIR: path.join(root, "claude"),
  CODEX_HOME: path.join(root, "codex"),
  COPILOT_HOME: path.join(root, "copilot"),
  XDG_CONFIG_HOME: path.join(root, "xdg-config"),
  XDG_DATA_HOME: path.join(root, "xdg-data"),
  XDG_STATE_HOME: path.join(root, "xdg-state"),
  XDG_CACHE_HOME: path.join(root, "xdg-cache"),
  AGETOR_DATA_DIR: dataDir,
  ONESHOT_STUB_STATE_DIR: path.join(root, "stub-state"),
};
for (const dir of Object.values(pinned)) mkdirSync(dir, { recursive: true });
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR = dataDir;

const { codexExitLimitSignal, mapCodexEvent } = await import("../../codex-events.ts");
const { mapGeminiEvent } = await import("../../gemini-events.ts");
const { COPILOT_LOGIN_STATUS_TEXT, createCopilotMapCtx, finalizeCopilotTurn, mapCopilotEvent, parseCopilotUsageFile } = await import("../../copilot-events.ts");
const { createOpencodeMapCtx, mapOpencodeEvent, stripAnsi } = await import("../../opencode-run-events.ts");
const { buildCommand } = await import("../../agents.ts");
const { checkHarness, __testing: statusTesting } = await import("../../agent-status.ts");
const index = await import("./index.ts");
const { oneshotStubArgv, oneshotStubPath, writeOneshotShim, ONESHOT_KINDS, parseScenario, LONG_LINE_COUNT } = index;

afterAll(() => {
  // The data dir holds the shared sqlite once agent-status has loaded db.ts: keep it then.
  rmTestDataDir(dataDir);
  for (const name of readdirSync(root)) if (name !== "data") rmSync(path.join(root, name), { recursive: true, force: true });
  restoreEnv();
});

interface Ran {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  lines: string[];
}

function spawnStub(kind: OneshotKind, args: string[], opts: { stdin?: string | null; env?: Record<string, string> } = {}) {
  const proc = coreSpawn([...oneshotStubArgv(kind), ...args], {
    stdin: opts.stdin === null ? "ignore" : Buffer.from(opts.stdin ?? ""),
    stdout: "pipe",
    stderr: "pipe",
    cwd: root,
    env: childEnv({ ...pinned, ...(opts.env ?? {}) }),
  });
  const stdout = new Response(proc.stdout as ReadableStream<Uint8Array>).text();
  const stderr = new Response(proc.stderr as ReadableStream<Uint8Array>).text();
  return { proc, stdout, stderr };
}

async function run(kind: OneshotKind, args: string[], opts: { stdin?: string | null; env?: Record<string, string> } = {}): Promise<Ran> {
  const { proc, stdout, stderr } = spawnStub(kind, args, opts);
  const [out, err] = await Promise.all([stdout, stderr]);
  await proc.exited;
  return {
    code: proc.exitCode,
    signal: proc.signalCode,
    stdout: out,
    stderr: err,
    lines: out.split("\n").filter((l) => l.trim().length > 0),
  };
}

/** Start a `__stub_hang__` run, wait for its first stdout line, check it is still alive after a
 *  beat, then end it with SIGTERM (the pid this test started). */
async function runHang(kind: OneshotKind, args: string[], stdin: string | null): Promise<Ran & { aliveBeforeSignal: boolean }> {
  const { proc, stdout, stderr } = spawnStub(kind, args, { stdin });
  await new Promise((r) => setTimeout(r, 700));
  const aliveBeforeSignal = proc.exitCode === null && proc.signalCode === null;
  proc.kill("SIGTERM");
  const [out, err] = await Promise.all([stdout, stderr]);
  await proc.exited;
  return { code: proc.exitCode, signal: proc.signalCode, stdout: out, stderr: err, lines: out.split("\n").filter((l) => l.trim()), aliveBeforeSignal };
}

interface Chunk { stream: RunEventStream; data: string; lineUuid?: string }
function collect() {
  const chunks: Chunk[] = [];
  return { chunks, onChunk: (stream: RunEventStream, data: string, lineUuid?: string) => { chunks.push({ stream, data, lineUuid }); } };
}

const CODEX_ARGS = ["exec", "--json", "--color", "never", "--skip-git-repo-check"];

/** Run the real codex mapper over stdout lines: what the driver does with the log. */
function mapCodex(lines: string[]) {
  const { chunks, onChunk } = collect();
  const seq = { n: 0 };
  let threadId: string | undefined;
  let done: number | undefined;
  let nonJson = 0;
  for (const line of lines) {
    let evt: Parameters<typeof mapCodexEvent>[0];
    try {
      evt = JSON.parse(line);
    } catch {
      nonJson++;
      continue;
    }
    const r = mapCodexEvent(evt, onChunk, seq);
    threadId = r.threadId ?? threadId;
    if (typeof r.done === "number") done = r.done;
  }
  return { chunks, threadId, done, nonJson };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("scenario markers", () => {
  test("no marker is a success; the last marker wins; crash carries its code", () => {
    expect(parseScenario("hello")).toEqual({ kind: "success" });
    expect(parseScenario("a __stub_long__ b __stub_error__")).toEqual({ kind: "error" });
    expect(parseScenario("a __stub_error__ b __stub_long__")).toEqual({ kind: "long" });
    expect(parseScenario("x __stub_crash_42__")).toEqual({ kind: "crash", code: 42 });
    for (const [marker, kind] of [["__stub_permission__", "permission"], ["__stub_silent__", "silent"], ["__stub_hang__", "hang"]] as const) {
      expect(parseScenario(marker)).toEqual({ kind });
    }
  });

  test("every stub exists, is executable and starts with the bun shebang", () => {
    for (const kind of ONESHOT_KINDS) {
      const file = oneshotStubPath(kind);
      expect(statSync(file).mode & 0o111).not.toBe(0);
      expect(readFileSync(file, "utf8").startsWith("#!/usr/bin/env bun\n")).toBe(true);
    }
  });

  test("the shim runs the stub through /bin/sh and passes arguments", async () => {
    const dir = mkdtempSync(path.join(root, "shim-"));
    const shim = writeOneshotShim(dir, "codex");
    expect(path.basename(shim)).toBe("codex");
    expect(statSync(shim).mode & 0o111).not.toBe(0);
    const proc = coreSpawn([shim, "--version"], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: childEnv(pinned) });
    expect((await new Response(proc.stdout as ReadableStream<Uint8Array>).text()).trim()).toBe("codex-cli 0.166.0");
    expect(path.basename(writeOneshotShim(dir, "opencode1"))).toBe("opencode");
  });

  test("ONESHOT_STUB_LOG gets one line per invocation: argv, cwd, the stdin text; a token is recorded only as set", async () => {
    const log = path.join(root, "invocations.jsonl");
    await run("codex", [...CODEX_ARGS, "-"], { stdin: "log me", env: { ONESHOT_STUB_LOG: log, GH_TOKEN: "ghp_secret_value" } });
    await run("gemini", ["-p", "second"], { stdin: null, env: { ONESHOT_STUB_LOG: log } });
    const rows = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { kind: string; argv: string[]; cwd: string; stdin: string | null; env: Record<string, unknown> });
    expect(rows.map((r) => r.kind)).toEqual(["codex", "gemini"]);
    expect(rows[0]!.argv).toEqual([...CODEX_ARGS, "-"]);
    expect(rows[0]!.stdin).toBe("log me");
    expect(rows[0]!.env.GH_TOKEN).toBe(true);
    expect(rows[0]!.env.HOME).toBe(pinned.HOME);
    expect(JSON.stringify(rows)).not.toContain("ghp_secret_value");
    expect(rows[1]!.stdin).toBeNull();
    expect(rows[0]!.cwd).toBe(realpathSync(root));
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("codex stub", () => {
  test("--version prints the codex-cli banner", async () => {
    expect((await run("codex", ["--version"])).stdout.trim()).toBe("codex-cli 0.166.0");
  });

  test("a turn reads the prompt from stdin and its JSONL goes through mapCodexEvent: thread id, assistant chunk, done 0", async () => {
    const log = path.join(root, "codex-log.jsonl");
    const r = await run("codex", [...CODEX_ARGS, "--sandbox", "workspace-write", "-"], { stdin: "say hi", env: { ONESHOT_STUB_LOG: log } });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(log, "utf8")).stdin).toBe("say hi");
    const m = mapCodex(r.lines);
    expect(m.nonJson).toBe(0);
    expect(m.threadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(r.lines[0]!)).toEqual({ type: "thread.started", thread_id: m.threadId! });
    expect(m.chunks).toEqual([{ stream: "assistant", data: "Hello from the codex stub.", lineUuid: "item.completed:item_0" }]);
    expect(m.done).toBe(0);
  });

  test("resume keeps the thread id and file of the first turn, and item ids restart at item_0 (F36)", async () => {
    const first = await run("codex", [...CODEX_ARGS, "-"], { stdin: "one" });
    const threadId = mapCodex(first.lines).threadId!;
    const second = await run("codex", [...CODEX_ARGS, "--sandbox", "workspace-write", "resume", threadId, "-"], { stdin: "two" });
    expect(second.code).toBe(0);
    const m2 = mapCodex(second.lines);
    expect(m2.threadId).toBe(threadId);
    expect(m2.done).toBe(0);
    expect(m2.chunks[0]?.lineUuid).toBe("item.completed:item_0");
    expect(mapCodex(first.lines).chunks[0]?.lineUuid).toBe("item.completed:item_0");
  });

  test("resuming a thread the stub never issued fails like codex: stderr text, exit 1, no JSON", async () => {
    const r = await run("codex", [...CODEX_ARGS, "resume", "00000000-0000-4000-8000-000000000000", "-"], { stdin: "x" });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("no rollout found for thread id 00000000-0000-4000-8000-000000000000");
  });

  test("__stub_long__: 300 messages, more than 100 KB, every line parses, done 0", async () => {
    const r = await run("codex", [...CODEX_ARGS, "-"], { stdin: "__stub_long__" });
    expect(r.stdout.length).toBeGreaterThan(100_000);
    const m = mapCodex(r.lines);
    expect(m.nonJson).toBe(0);
    expect(m.chunks.filter((c) => c.stream === "assistant")).toHaveLength(LONG_LINE_COUNT);
    expect(m.done).toBe(0);
  });

  test("__stub_permission__: the read-only sandbox blocks the command (tool_result isError), workspace-write lets it run", async () => {
    const blocked = mapCodex((await run("codex", [...CODEX_ARGS, "--sandbox", "read-only", "-"], { stdin: "__stub_permission__" })).lines);
    const result = blocked.chunks.find((c) => c.stream === "tool_result");
    expect(JSON.parse(result!.data)).toMatchObject({ isError: true, content: expect.stringContaining("Operation not permitted") });
    const allowed = mapCodex((await run("codex", [...CODEX_ARGS, "--sandbox", "workspace-write", "-"], { stdin: "__stub_permission__" })).lines);
    expect(JSON.parse(allowed.chunks.find((c) => c.stream === "tool_use")!.data).input.command).toContain("touch stub-file.txt");
    expect(JSON.parse(allowed.chunks.find((c) => c.stream === "tool_result")!.data).isError).toBe(false);
    expect(allowed.done).toBe(0);
  });

  test("__stub_error__: error then turn.failed, done 1, exit 1", async () => {
    const r = await run("codex", [...CODEX_ARGS, "-"], { stdin: "__stub_error__" });
    expect(r.code).toBe(1);
    const m = mapCodex(r.lines);
    expect(m.done).toBe(1);
    expect(m.chunks.filter((c) => c.stream === "stderr").map((c) => c.data)).toEqual(["stub: the model returned an error", "stub: the model returned an error"]);
  });

  test("__stub_crash_<n>__: the thread id and one message, then the exit code with no terminal event", async () => {
    const r = await run("codex", [...CODEX_ARGS, "-"], { stdin: "__stub_crash_7__" });
    expect(r.code).toBe(7);
    expect(r.stderr).toContain("codex stub: crashed");
    const m = mapCodex(r.lines);
    expect(m.threadId).toBeDefined();
    expect(m.done).toBeUndefined();
    expect(codexExitLimitSignal({ n: 0 })).toBeNull();
  });

  test("__stub_silent__: exit 0 and no output", async () => {
    const r = await run("codex", [...CODEX_ARGS, "-"], { stdin: "__stub_silent__" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("__stub_hang__: the start lines, still running, ended by SIGTERM", async () => {
    const r = await runHang("codex", [...CODEX_ARGS, "-"], "__stub_hang__");
    expect(r.aliveBeforeSignal).toBe(true);
    expect(r.signal).toBe("SIGTERM");
    const m = mapCodex(r.lines);
    expect(m.threadId).toBeDefined();
    expect(m.done).toBeUndefined();
  });
});

const GEMINI_ARGS = ["-m", "gemini-stub-model", "--output-format", "stream-json"];

function mapGemini(lines: string[]) {
  const { chunks, onChunk } = collect();
  const seq = { n: 0 };
  let done: number | undefined;
  let sessionId: string | undefined;
  let nonJson = 0;
  for (const line of lines) {
    let evt: Parameters<typeof mapGeminiEvent>[0];
    try {
      evt = JSON.parse(line);
    } catch {
      nonJson++;
      continue;
    }
    if (evt.type === "init") sessionId = evt.session_id;
    const r = mapGeminiEvent(evt, onChunk, seq);
    if (typeof r.done === "number") done = r.done;
  }
  return { chunks, done, sessionId, nonJson };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("gemini stub", () => {
  test("a turn takes the prompt from -p (not stdin), announces the self-issued session id and goes through mapGeminiEvent", async () => {
    const log = path.join(root, "gemini-log.jsonl");
    const r = await run("gemini", [...GEMINI_ARGS, "--session-id", "sess-1", "--yolo", "--skip-trust", "-p", "say hi"], { stdin: null, env: { ONESHOT_STUB_LOG: log } });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(log, "utf8")).stdin).toBeNull();
    const m = mapGemini(r.lines);
    expect(m.sessionId).toBe("sess-1");
    expect(JSON.parse(r.lines[0]!)).toMatchObject({ type: "init", session_id: "sess-1", model: "gemini-stub-model" });
    expect(JSON.parse(r.lines[1]!)).toMatchObject({ type: "message", role: "user", content: "say hi" });
    expect(m.chunks).toEqual([{ stream: "assistant", data: "Hello from the gemini stub.", lineUuid: "message:0" }]);
    expect(m.done).toBe(0);
  });

  test("--resume reports the same session id; with neither flag the stub issues a uuid", async () => {
    const resumed = await run("gemini", [...GEMINI_ARGS, "--resume", "sess-1", "-p", "again"], { stdin: null });
    expect(mapGemini(resumed.lines).sessionId).toBe("sess-1");
    const fresh = await run("gemini", [...GEMINI_ARGS, "-p", "no id"], { stdin: null });
    expect(mapGemini(fresh.lines).sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("--version prints the bare version", async () => {
    expect((await run("gemini", ["--version"], { stdin: null })).stdout.trim()).toBe("0.54.0");
  });

  test("__stub_long__: 300 deltas, more than 100 KB, done 0", async () => {
    const r = await run("gemini", [...GEMINI_ARGS, "-p", "__stub_long__"], { stdin: null });
    expect(r.stdout.length).toBeGreaterThan(100_000);
    const m = mapGemini(r.lines);
    expect(m.chunks).toHaveLength(LONG_LINE_COUNT);
    expect(m.done).toBe(0);
  });

  test("__stub_permission__: --yolo runs the tool, plan mode gets a denied tool_result and the turn still succeeds", async () => {
    const yolo = mapGemini((await run("gemini", [...GEMINI_ARGS, "--yolo", "-p", "__stub_permission__"], { stdin: null })).lines);
    expect(JSON.parse(yolo.chunks.find((c) => c.stream === "tool_result")!.data).isError).toBe(false);
    const plan = mapGemini((await run("gemini", [...GEMINI_ARGS, "--approval-mode", "plan", "-p", "__stub_permission__"], { stdin: null })).lines);
    expect(JSON.parse(plan.chunks.find((c) => c.stream === "tool_result")!.data)).toMatchObject({ isError: true, content: expect.stringContaining("denied") });
    expect(plan.done).toBe(0);
  });

  test("__stub_error__: a result with status error, done 1, exit 1", async () => {
    const r = await run("gemini", [...GEMINI_ARGS, "-p", "__stub_error__"], { stdin: null });
    expect(r.code).toBe(1);
    const m = mapGemini(r.lines);
    expect(m.done).toBe(1);
    expect(m.chunks.some((c) => c.stream === "stderr" && c.data === "stub: the model returned an error")).toBe(true);
  });

  test("__stub_untrusted__: stderr text and exit 55 with no JSON", async () => {
    const r = await run("gemini", [...GEMINI_ARGS, "-p", "__stub_untrusted__"], { stdin: null });
    expect(r.code).toBe(55);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("trusted directory");
  });

  test("__stub_crash_<n>__: some output, the exit code, no result", async () => {
    const r = await run("gemini", [...GEMINI_ARGS, "-p", "__stub_crash_3__"], { stdin: null });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("gemini stub: crashed");
    expect(mapGemini(r.lines).done).toBeUndefined();
  });

  test("__stub_silent__: exit 0, no output", async () => {
    const r = await run("gemini", [...GEMINI_ARGS, "-p", "__stub_silent__"], { stdin: null });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("__stub_hang__: init is printed, the process keeps running, SIGTERM ends it", async () => {
    const r = await runHang("gemini", [...GEMINI_ARGS, "--session-id", "h1", "-p", "__stub_hang__"], null);
    expect(r.aliveBeforeSignal).toBe(true);
    expect(r.signal).toBe("SIGTERM");
    expect(mapGemini(r.lines).sessionId).toBe("h1");
    expect(mapGemini(r.lines).done).toBeUndefined();
  });
});

const COPILOT_ARGS = ["--output-format", "json", "--no-color", "--no-ask-user"];

function mapCopilot(lines: string[], mode: string | null = null, model = "auto") {
  const { chunks, onChunk } = collect();
  const ctx = createCopilotMapCtx({ runId: "run-stub", model, mode, turnStartedAt: Date.now() });
  let done: number | undefined;
  let sessionId: string | undefined;
  lines.forEach((line, i) => {
    const r = mapCopilotEvent(line, i, ctx);
    for (const c of r.chunks) onChunk(c.stream, c.data, c.lineUuid);
    if (r.done !== undefined) done = r.done;
    sessionId = r.sessionId ?? sessionId;
  });
  return { chunks, ctx, done, sessionId };
}

function copilotRun(extra: string[], stdin: string, env: Record<string, string> = {}) {
  const usage = path.join(root, `usage-${Math.random().toString(36).slice(2)}.json`);
  return run("copilot", [...COPILOT_ARGS, ...extra, "--usage-output-file", usage], { stdin, env }).then((r) => ({ ...r, usage }));
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("copilot stub", () => {
  test("--version carries the GitHub Copilot CLI banner the identity gate matches", async () => {
    const r = await run("copilot", ["--version"]);
    expect(r.stdout.split("\n")[0]).toBe("GitHub Copilot CLI 1.0.104.");
    expect(r.stdout.toLowerCase()).toContain("github copilot cli");
  });

  test("the identity gate (checkHarness) accepts the stub and rejects the AWS identity", async () => {
    const dir = mkdtempSync(path.join(root, "gate-"));
    const shim = writeOneshotShim(dir, "copilot");
    const harness = { id: "copilot", kind: "copilot", label: "copilot", isBuiltin: true, home: null, bin: shim, env: {}, enabled: true } as const;
    statusTesting.clearStatusCache();
    const ok = await checkHarness({ ...harness });
    expect(ok.available).toBe(true);
    expect(ok.version).toBe("GitHub Copilot CLI 1.0.104.");
    statusTesting.clearStatusCache();
    const prev = process.env.ONESHOT_STUB_COPILOT_IDENTITY;
    process.env.ONESHOT_STUB_COPILOT_IDENTITY = "aws";
    try {
      const wrong = await checkHarness({ ...harness, id: "copilot-aws" });
      expect(wrong.available).toBe(false);
      expect(wrong.version).toBe("copilot version: v1.34.0");
      expect(wrong.reason).toContain("isn't GitHub Copilot CLI");
    } finally {
      if (prev === undefined) delete process.env.ONESHOT_STUB_COPILOT_IDENTITY;
      else process.env.ONESHOT_STUB_COPILOT_IDENTITY = prev;
      statusTesting.clearStatusCache();
    }
  });

  test("the AWS identity prints its own version and fails every other invocation", async () => {
    const r = await run("copilot", ["--output-format", "json"], { stdin: "x", env: { ONESHOT_STUB_COPILOT_IDENTITY: "aws" } });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("a turn reads the prompt from stdin; mapCopilotEvent and finalizeCopilotTurn see assistant text, the result, the usage file", async () => {
    const r = await copilotRun(["--session-id", "cs-1", "--model", "auto", "--mode", "interactive"], "say hi");
    expect(r.code).toBe(0);
    const first = JSON.parse(r.lines[0]!);
    expect(first).toMatchObject({ type: "user.message", data: { content: "say hi" } });
    const m = mapCopilot(r.lines, null, "auto");
    expect(m.done).toBe(0);
    expect(m.sessionId).toBe("cs-1");
    expect(m.chunks.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["Hello from the copilot stub."]);
    expect(m.chunks.some((c) => c.stream === "status" && c.data === "GitHub Copilot auto picked claude-sonnet-5.5")).toBe(true);
    const usageText = readFileSync(r.usage, "utf8");
    expect(parseCopilotUsageFile(usageText)).not.toBeNull();
    const emitted = collect();
    finalizeCopilotTurn({ runId: "run-stub", code: 0, mode: null, sessionId: "cs-1", copilotHome: pinned.COPILOT_HOME, turnStartedAt: 0, ctx: m.ctx, usageText, emit: emitted.onChunk });
    expect(emitted.chunks.map((c) => c.lineUuid)).toEqual(["copilot:usage:run-stub"]);
  });

  test("a resume passes the same --session-id and gets the same id in result", async () => {
    const first = await copilotRun(["--session-id", "cs-2", "--model", "m"], "one");
    const second = await copilotRun(["--session-id", "cs-2", "--model", "m"], "two");
    expect(mapCopilot(first.lines).sessionId).toBe("cs-2");
    expect(mapCopilot(second.lines).sessionId).toBe("cs-2");
  });

  test("help config prints the model list only when COPILOT_OFFLINE=true", async () => {
    expect((await run("copilot", ["help", "config"], { env: { COPILOT_OFFLINE: "true" } })).stdout).toContain('"claude-sonnet-5.5"');
    expect((await run("copilot", ["help", "config"], { env: { COPILOT_OFFLINE: "false" } })).code).toBe(3);
  });

  test("__stub_long__: 300 messages, more than 100 KB, done 0", async () => {
    const r = await copilotRun(["--session-id", "cs-3"], "__stub_long__");
    expect(r.stdout.length).toBeGreaterThan(100_000);
    const m = mapCopilot(r.lines);
    expect(m.chunks.filter((c) => c.stream === "assistant")).toHaveLength(LONG_LINE_COUNT);
    expect(m.done).toBe(0);
  });

  test("__stub_permission__: --allow-all (or COPILOT_ALLOW_ALL) runs the tool; without it the tool result is a failure", async () => {
    const denied = mapCopilot((await copilotRun(["--session-id", "cs-4"], "__stub_permission__")).lines);
    expect(JSON.parse(denied.chunks.find((c) => c.stream === "tool_result")!.data)).toMatchObject({ isError: true, content: expect.stringContaining("Permission denied") });
    const flag = mapCopilot((await copilotRun(["--session-id", "cs-4", "--allow-all"], "__stub_permission__")).lines);
    expect(JSON.parse(flag.chunks.find((c) => c.stream === "tool_result")!.data).isError).toBe(false);
    const viaEnv = mapCopilot((await copilotRun(["--session-id", "cs-4"], "__stub_permission__", { COPILOT_ALLOW_ALL: "true" })).lines);
    expect(JSON.parse(viaEnv.chunks.find((c) => c.stream === "tool_result")!.data).isError).toBe(false);
  });

  test("__stub_plan__: the plan content reaches the plan chunk in plan mode", async () => {
    const r = await copilotRun(["--session-id", "cs-5", "--mode", "plan"], "__stub_plan__");
    const m = mapCopilot(r.lines, "plan");
    expect(m.ctx.planContent).toContain("# Stub plan");
    const emitted = collect();
    finalizeCopilotTurn({ runId: "run-stub", code: 0, mode: "plan", sessionId: "cs-5", copilotHome: pinned.COPILOT_HOME, turnStartedAt: 0, ctx: m.ctx, usageText: null, emit: emitted.onChunk });
    expect(emitted.chunks).toHaveLength(1);
    expect(emitted.chunks[0]!.data).toContain("# Stub plan");
  });

  test("__stub_error__: copilot's not-logged-in text, exit 1, and the mapper turns it into the login status", async () => {
    const r = await copilotRun(["--session-id", "cs-6"], "__stub_error__");
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    const m = mapCopilot(r.stderr.split("\n").filter((l) => l.trim()));
    expect(m.chunks.some((c) => c.stream === "status" && c.data === COPILOT_LOGIN_STATUS_TEXT)).toBe(true);
  });

  test("__stub_crash_<n>__: some output, the exit code, no result line", async () => {
    const r = await copilotRun(["--session-id", "cs-7"], "__stub_crash_9__");
    expect(r.code).toBe(9);
    expect(mapCopilot(r.lines).done).toBeUndefined();
    expect(existsSync(r.usage)).toBe(false);
  });

  test("__stub_silent__: exit 0, no output", async () => {
    const r = await copilotRun(["--session-id", "cs-8"], "__stub_silent__");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("__stub_hang__: running until SIGTERM, which ends it as real copilot does: abort, a result with exitCode 0, exit 0 (read as a failed turn)", async () => {
    const r = await runHang("copilot", [...COPILOT_ARGS, "--session-id", "cs-9"], "__stub_hang__");
    expect(r.aliveBeforeSignal).toBe(true);
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    const m = mapCopilot(r.lines);
    expect(m.ctx.aborted).toBe(true);
    expect(m.done).toBe(1);
  });
});

const OPENCODE_ARGS = ["run", "--format", "json", "--thinking"];

function mapOpencode(lines: string[]) {
  const ctx = createOpencodeMapCtx(1);
  const chunks: Chunk[] = [];
  let sessionId: string | undefined;
  lines.forEach((line, i) => {
    const r = mapOpencodeEvent(line, ctx, i);
    chunks.push(...r.chunks.map((c) => ({ stream: c.stream, data: c.data, lineUuid: c.lineUuid })));
    sessionId = r.sessionId ?? sessionId;
  });
  return { chunks, ctx, sessionId };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("opencode 1.x stub", () => {
  test("--version prints a 1.x version", async () => {
    expect((await run("opencode1", ["--version"])).stdout.trim()).toBe("1.19.4");
  });

  test("a turn reads the prompt from stdin; the session id first appears on the step_start line, never on stderr", async () => {
    const log = path.join(root, "opencode-log.jsonl");
    const r = await run("opencode1", [...OPENCODE_ARGS, "--auto"], { stdin: "say hi", env: { ONESHOT_STUB_LOG: log } });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(log, "utf8")).stdin).toBe("say hi");
    const first = JSON.parse(r.lines[0]!);
    expect(first.type).toBe("step_start");
    expect(first.sessionID).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    expect(r.stderr).not.toContain("ses_");
    const m = mapOpencode(r.lines);
    expect(m.sessionId).toBe(first.sessionID);
    expect(m.chunks.find((c) => c.stream === "assistant")?.data).toBe("Hello from the opencode stub.");
    expect(m.chunks.filter((c) => c.stream === "status")).toHaveLength(1);
    expect(m.ctx.failed).toBe(false);
    expect(m.ctx.stepStarts).toBe(1);
    expect(m.ctx.stepFinishes).toBe(1);
  });

  test("-s resumes: every line carries the first turn's session id; an unknown id is 'Session not found' with no JSON", async () => {
    const first = await run("opencode1", [...OPENCODE_ARGS], { stdin: "one" });
    const id = mapOpencode(first.lines).sessionId!;
    const second = await run("opencode1", [...OPENCODE_ARGS, "-s", id], { stdin: "two" });
    expect(second.code).toBe(0);
    expect(second.lines.every((l) => (JSON.parse(l) as { sessionID: string }).sessionID === id)).toBe(true);
    const unknown = await run("opencode1", [...OPENCODE_ARGS, "-s", "ses_000000000000AAAAAAAAAAAAAA"], { stdin: "x" });
    expect(unknown.code).toBe(1);
    expect(unknown.stdout).toBe("");
    const m = mapOpencode(unknown.stderr.split("\n").filter((l) => l.trim()));
    expect(stripAnsi(unknown.stderr).trim()).toBe("Error: Session not found");
    expect(m.ctx.resumeNotFound).toBe(true);
    expect(m.ctx.failed).toBe(true);
  });

  test("__stub_long__: 300 text parts, more than 100 KB", async () => {
    const r = await run("opencode1", [...OPENCODE_ARGS], { stdin: "__stub_long__" });
    expect(r.stdout.length).toBeGreaterThan(100_000);
    const m = mapOpencode(r.lines);
    expect(m.chunks.filter((c) => c.stream === "assistant")).toHaveLength(LONG_LINE_COUNT);
  });

  test("__stub_permission__: with --auto the tool completes; otherwise its state is the rejected-permission error and the turn goes on", async () => {
    const auto = mapOpencode((await run("opencode1", [...OPENCODE_ARGS, "--auto"], { stdin: "__stub_permission__" })).lines);
    expect(JSON.parse(auto.chunks.find((c) => c.stream === "tool_result")!.data).isError).toBe(false);
    const rejected = await run("opencode1", [...OPENCODE_ARGS, "--agent", "plan"], { stdin: "__stub_permission__" });
    expect(rejected.code).toBe(0);
    const m = mapOpencode(rejected.lines);
    expect(JSON.parse(m.chunks.find((c) => c.stream === "tool_result")!.data)).toMatchObject({ isError: true, content: "The user rejected permission to use this specific tool call." });
    expect(m.chunks.find((c) => c.stream === "assistant")?.data).toBe("The command was not allowed.");
    expect(m.ctx.stepFinishes).toBe(2);
  });

  test("__stub_error__: an error event after the session id, failed, exit 1", async () => {
    const r = await run("opencode1", [...OPENCODE_ARGS], { stdin: "__stub_error__" });
    expect(r.code).toBe(1);
    const m = mapOpencode(r.lines);
    expect(m.sessionId).toMatch(/^ses_/);
    expect(m.ctx.failed).toBe(true);
    expect(m.ctx.lastError).toContain("Unexpected server error");
  });

  test("__stub_presession_error__: a failure with no session at all", async () => {
    const r = await run("opencode1", [...OPENCODE_ARGS], { stdin: "__stub_presession_error__" });
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    const m = mapOpencode(r.stderr.split("\n").filter((l) => l.trim()));
    expect(m.sessionId).toBeUndefined();
    expect(m.ctx.failed).toBe(true);
  });

  test("__stub_crash_<n>__: the session id and one part, then the exit code", async () => {
    const r = await run("opencode1", [...OPENCODE_ARGS], { stdin: "__stub_crash_5__" });
    expect(r.code).toBe(5);
    expect(r.stderr).toContain("opencode stub: crashed");
    const m = mapOpencode(r.lines);
    expect(m.sessionId).toBeDefined();
    expect(m.ctx.stepFinishes).toBe(0);
  });

  test("__stub_silent__: exit 0, no output", async () => {
    const r = await run("opencode1", [...OPENCODE_ARGS], { stdin: "__stub_silent__" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("__stub_hang__: the step_start is printed, the process keeps running, SIGTERM ends it", async () => {
    const r = await runHang("opencode1", [...OPENCODE_ARGS], "__stub_hang__");
    expect(r.aliveBeforeSignal).toBe(true);
    expect(r.signal).toBe("SIGTERM");
    expect(mapOpencode(r.lines).sessionId).toMatch(/^ses_/);
  });

  test("an unsupported subcommand is a usage error, never a turn", async () => {
    const r = await run("opencode1", ["serve"], { stdin: null });
    expect(r.code).toBe(1);
  });
});

// The argv the real `buildCommand` composes (agents.ts) is what each stub must accept: a driver
// launches the stub exactly as it would launch the real CLI, through the harness `bin`.
describe.skipIf(AGETOR_WINDOWS_SKIP)("invoked with the argv buildCommand builds", () => {
  const shimDir = mkdtempSync(path.join(root, "bin-"));
  const harness = (kind: "codex" | "gemini" | "copilot" | "opencode", stub: OneshotKind) => ({
    id: kind, kind, label: kind, isBuiltin: true, home: null, bin: writeOneshotShim(shimDir, stub), env: {}, enabled: true,
  }) as const;

  async function runBuilt(cmd: string[], stdin: string | null, env: Record<string, string> = {}): Promise<Ran> {
    const proc = coreSpawn(cmd, { stdin: stdin === null ? "ignore" : Buffer.from(stdin), stdout: "pipe", stderr: "pipe", cwd: root, env: childEnv({ ...pinned, ...env }) });
    const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text()]);
    await proc.exited;
    return { code: proc.exitCode, signal: proc.signalCode, stdout: out, stderr: err, lines: out.split("\n").filter((l) => l.trim()) };
  }

  test("codex: a first turn and a resume turn, the prompt on stdin", async () => {
    const first = buildCommand(harness("codex", "codex"), "hi", { model: "gpt-5.2-codex", effort: "low", mode: "auto" });
    expect(first.cmd.at(-1)).toBe("-");
    const r1 = await runBuilt(first.cmd, "first prompt");
    expect(r1.code).toBe(0);
    const threadId = mapCodex(r1.lines).threadId!;
    const resumed = buildCommand(harness("codex", "codex"), "hi", { model: "gpt-5.2-codex", effort: "low", mode: "auto", resumeSessionId: threadId });
    expect(resumed.cmd.slice(-3)).toEqual(["resume", threadId, "-"]);
    const r2 = await runBuilt(resumed.cmd, "second prompt");
    expect(mapCodex(r2.lines)).toMatchObject({ threadId, done: 0 });
  });

  test("gemini: the prompt on stdin; --session-id then --resume give one session id", async () => {
    const first = buildCommand(harness("gemini", "gemini"), "hello gemini", { model: "gemini-3.1-pro-preview", sessionId: "g-sess", mode: "auto" });
    const r1 = await runBuilt(first.cmd, "hello gemini");
    expect(mapGemini(r1.lines)).toMatchObject({ sessionId: "g-sess", done: 0 });
    expect(r1.lines[1]).toContain("hello gemini");
    const resumed = buildCommand(harness("gemini", "gemini"), "again", { model: "gemini-3.1-pro-preview", resumeSessionId: "g-sess", mode: "ask" });
    expect(mapGemini((await runBuilt(resumed.cmd, "again")).lines).sessionId).toBe("g-sess");
  });

  test("copilot: --session-id and --usage-output-file are honoured, the prompt on stdin", async () => {
    const { cmd, env } = buildCommand(harness("copilot", "copilot"), "hi", { model: "auto", runId: "run-built", sessionId: "c-sess", mode: "auto" });
    const usageFile = cmd[cmd.indexOf("--usage-output-file") + 1]!;
    mkdirSync(path.dirname(usageFile), { recursive: true }); // the driver creates the log folder before launch
    const r = await runBuilt(cmd, "hello copilot", { ...env, COPILOT_HOME: pinned.COPILOT_HOME });
    expect(r.code).toBe(0);
    expect(mapCopilot(r.lines).sessionId).toBe("c-sess");
    expect(JSON.parse(r.lines[0]!).data.content).toBe("hello copilot");
    expect(parseCopilotUsageFile(readFileSync(usageFile, "utf8"))).not.toBeNull();
  });

  test("opencode 1.x: run argv with the prompt on stdin, then -s resumes the issued session", async () => {
    const first = buildCommand(harness("opencode", "opencode1"), "hi", { cliVersion: "1.19.4", mode: "auto" });
    expect(first.cmd.slice(1, 5)).toEqual(["run", "--format", "json", "--thinking"]);
    const r1 = await runBuilt(first.cmd, "first", first.env);
    expect(r1.code).toBe(0);
    const id = mapOpencode(r1.lines).sessionId!;
    const resumed = buildCommand(harness("opencode", "opencode1"), "hi", { cliVersion: "1.19.4", mode: "auto", resumeSessionId: id });
    expect(resumed.cmd).toContain("-s");
    expect(mapOpencode((await runBuilt(resumed.cmd, "second", resumed.env)).lines).sessionId).toBe(id);
  });
});
