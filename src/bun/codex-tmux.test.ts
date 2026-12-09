// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts captures AGETOR_DATA_DIR at first import; codex-tmux imports dataDir
// from it. Set a temp dir before importing.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-codex-tmux-"));

const { mapCodexEvent, codexLogPath, spawnCodexViaTmux } = await import("./codex-tmux.ts");
import type { RunEventStream } from "../shared/types.ts";

type Chunk = { stream: RunEventStream; data: string; lineUuid?: string };
function collect() {
  const chunks: Chunk[] = [];
  const onChunk = (stream: RunEventStream, data: string, lineUuid?: string) =>
    chunks.push({ stream, data, lineUuid });
  return { chunks, onChunk };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("thread.started returns the thread_id and emits nothing", () => {
  const { chunks, onChunk } = collect();
  const r = mapCodexEvent({ type: "thread.started", thread_id: "abc-123" }, onChunk, { n: 0 });
  expect(r.threadId).toBe("abc-123");
  expect(chunks).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("agent_message item maps to an assistant chunk keyed by event-type:item-id", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "hi there" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks).toEqual([{ stream: "assistant", data: "hi there", lineUuid: "item.completed:item_0" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reasoning item maps to a thinking chunk", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_1", type: "reasoning", text: "let me think" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks).toEqual([{ stream: "thinking", data: "let me think", lineUuid: "item.completed:item_1" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("error item maps to a stderr chunk", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_2", type: "error", message: "boom" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks).toEqual([{ stream: "stderr", data: "boom", lineUuid: "item.completed:item_2" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("command_execution emits tool_use + tool_result with DISTINCT line_uuids", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    {
      type: "item.completed",
      item: { id: "item_3", type: "command_execution", command: "ls -la", aggregated_output: "file.txt", exit_code: 0 },
    },
    onChunk,
    { n: 0 },
  );
  expect(chunks).toHaveLength(2);
  expect(chunks[0]?.stream).toBe("tool_use");
  expect(chunks[0]?.lineUuid).toBe("item.completed:item_3:use");
  expect(JSON.parse(chunks[0]!.data)).toMatchObject({ name: "shell", input: { command: "ls -la" } });
  expect(chunks[1]?.stream).toBe("tool_result");
  expect(chunks[1]?.lineUuid).toBe("item.completed:item_3:result");
  expect(JSON.parse(chunks[1]!.data)).toMatchObject({ toolUseId: "item_3", isError: false });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("command_execution with non-zero exit marks the tool_result as an error", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    {
      type: "item.completed",
      item: { id: "item_4", type: "command_execution", command: "false", aggregated_output: "", exit_code: 1 },
    },
    onChunk,
    { n: 0 },
  );
  const result = chunks.find((c) => c.stream === "tool_result");
  expect(result).toBeDefined();
  expect(JSON.parse(result!.data).isError).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("item.started and turn.started are silent (avoid double-render)", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent({ type: "item.started", item: { id: "item_0", type: "agent_message" } }, onChunk, { n: 0 });
  mapCodexEvent({ type: "turn.started" }, onChunk, { n: 0 });
  expect(chunks).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("started and completed of the same item never collide on line_uuid", () => {
  // The whole point of the `${event.type}:${id}` scheme: item.started and
  // item.completed share `item.id` but must produce distinct keys so the
  // (run_id, line_uuid) unique index doesn't drop the completed event.
  const startKey = "item.started:item_9";
  const { chunks, onChunk } = collect();
  // item.started is silent, so assert via a hypothetical: the completed key is
  // namespaced by event type and so differs from any started key.
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_9", type: "agent_message", text: "x" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks[0]?.lineUuid).toBe("item.completed:item_9");
  expect(chunks[0]?.lineUuid).not.toBe(startKey);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("turn.completed resolves done=0; turn.failed emits stderr + done=1", () => {
  const a = collect();
  expect(mapCodexEvent({ type: "turn.completed" }, a.onChunk, { n: 0 }).done).toBe(0);
  expect(a.chunks).toHaveLength(0);

  const b = collect();
  const r = mapCodexEvent({ type: "turn.failed", error: { message: "model 400" } }, b.onChunk, { n: 0 });
  expect(r.done).toBe(1);
  expect(b.chunks).toEqual([{ stream: "stderr", data: "model 400", lineUuid: "turn.failed:0" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("id-less events (error, turn.failed) get a deterministic per-run seq suffix", () => {
  const { chunks, onChunk } = collect();
  const seq = { n: 0 };
  mapCodexEvent({ type: "error", message: "first" }, onChunk, seq);
  mapCodexEvent({ type: "error", message: "second" }, onChunk, seq);
  // Two distinct keys → both rows survive INSERT OR IGNORE on (run_id, line_uuid).
  expect(chunks.map((c) => c.lineUuid)).toEqual(["error:0", "error:1"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("unknown item type with text falls back to an assistant chunk", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_5", type: "web_search", text: "searched X" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks[0]).toMatchObject({ stream: "assistant", data: "searched X" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("unknown item type without text falls back to a generic tool_use", () => {
  const { chunks, onChunk } = collect();
  mapCodexEvent(
    { type: "item.completed", item: { id: "item_6", type: "file_change", path: "a.ts" } },
    onChunk,
    { n: 0 },
  );
  expect(chunks[0]?.stream).toBe("tool_use");
  expect(JSON.parse(chunks[0]!.data)).toMatchObject({ name: "file_change", input: { path: "a.ts" } });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("codexLogPath is derivable from runId alone (so reattach can recompute it)", () => {
  const p = codexLogPath("run-xyz");
  expect(p.endsWith(path.join("codex-logs", "run-xyz.jsonl"))).toBe(true);
});

/* ────────────────────────────────────────────────────────────────────────── *
 * spawnCodexViaTmux's `new-session` argv — regression guard for the fixed
 * `-x 200 -y 50` pin (docs/plans/fix-minimized-agent-tmux-attach.md §2: codex
 * never sets `window-size manual`, so it was never subject to the stuck-pin
 * bug claude-code's pane-grow scraper could leave behind; this just locks in
 * that the fixed size itself never regresses). No real tmux involved — a fake
 * `tmux` (Bun/Node script under a `#!` shebang) logs the full argv of every
 * invocation and always fails `new-session`, which makes
 * `spawnCodexViaTmux` bail out synchronously right after logging (no tailer,
 * no timers to clean up) — same "fail the spawn to keep the observation
 * synchronous" trick `claude-turn-routing.test.ts` uses for its fake tmux.
 * ────────────────────────────────────────────────────────────────────────── */

function fakeFailingTmuxBin(): { bin: string; logPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-codex-faketmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + "\\n");\n` +
      `process.exit(1);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath };
}

function readArgvLog(logPath: string): Array<{ argv: string[] }> {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnCodexViaTmux's new-session argv pins -x 200 -y 50 (fixed size, never window-size manual)", async () => {
  const { bin, logPath } = fakeFailingTmuxBin();
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = bin;
  try {
    const { chunks, onChunk } = collect();
    const taskId = `task-codexsize-${randomUUID()}`;
    const runId = `run-codexsize-${randomUUID()}`;
    await spawnCodexViaTmux({
      taskId,
      runId,
      argv: ["codex", "exec", "-"],
      env: {},
      cwd: "/tmp",
      promptText: "hello",
      onChunk,
    });
    // Sanity: the deliberately-failing new-session surfaced as a stderr chunk
    // (proves we exercised the real spawn path, not a short-circuit).
    expect(chunks.some((c) => c.stream === "stderr")).toBe(true);

    const entries = readArgvLog(logPath);
    const newSession = entries.find((e) => e.argv.includes("new-session"));
    expect(newSession).toBeDefined();
    const argv = newSession!.argv;
    const xIdx = argv.indexOf("-x");
    const yIdx = argv.indexOf("-y");
    expect(xIdx).toBeGreaterThan(-1);
    expect(yIdx).toBeGreaterThan(-1);
    expect(argv[xIdx + 1]).toBe("200");
    expect(argv[yIdx + 1]).toBe("50");
  } finally {
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  }
});

// ── the env file (a secret codex reads from its environment) ──

const STEP_TOKEN = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/** A fake tmux that logs its argv, records the env file's mode, optionally runs
 *  the launch's `sh -c` script as tmux would, then fails so the driver returns. */
function fakeEnvTmuxBin(envFile: string, runInner: boolean): { bin: string; logPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-codex-env-tmux-"));
  const logPath = path.join(dir, "argv.jsonl");
  const bin = path.join(dir, "tmux");
  writeFileSync(
    bin,
    `#!${process.execPath}\n`
      + `import { appendFileSync, existsSync, statSync } from "node:fs";\n`
      + `const argv = process.argv.slice(2);\n`
      + `if (argv.includes("new-session")) {\n`
      + `  const mode = existsSync(${JSON.stringify(envFile)}) ? statSync(${JSON.stringify(envFile)}).mode & 0o777 : null;\n`
      + `  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv, mode }) + "\\n");\n`
      + (runInner ? `  Bun.spawnSync(argv.slice(argv.indexOf("--") + 1), { env: { PATH: "/usr/bin:/bin" } });\n` : "")
      + `}\n`
      + `process.exit(1);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath };
}

async function launchWithEnvFile(runInner: boolean) {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-codex-env-"));
  const envFile = path.join(dir, "step.codex.env");
  writeFileSync(envFile, `export PIPELINE_MCP_TOKEN='${STEP_TOKEN}'\n`, { mode: 0o600 });
  const { bin, logPath } = fakeEnvTmuxBin(envFile, runInner);
  const prevBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = bin;
  const runId = `run-codexenv-${randomUUID()}`;
  try {
    await spawnCodexViaTmux({
      taskId: `task-codexenv-${randomUUID()}`,
      runId,
      // Stands in for codex: print the variable it was launched with, and
      // whether the env file was still there when it started.
      argv: ["/bin/sh", "-c", 'printf "%s " "$PIPELINE_MCP_TOKEN"; test -e "$1" && printf present || printf gone', "sh", envFile],
      env: {},
      cwd: "/tmp",
      promptText: "hello",
      onChunk: () => {},
      envFile,
    });
  } finally {
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
  }
  const entry = JSON.parse(readFileSync(logPath, "utf8").split("\n").filter(Boolean)[0]!) as { argv: string[]; mode: number };
  return { envFile, runId, entry };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnCodexViaTmux: the launching sh sources the env file and deletes it; no token reaches argv or tmux -e", async () => {
  const { envFile, runId, entry } = await launchWithEnvFile(true);
  expect(entry.mode).toBe(0o600);
  expect(entry.argv.join("\u0000")).not.toContain(STEP_TOKEN);
  expect(entry.argv.some((a) => a.startsWith("PIPELINE_MCP_TOKEN="))).toBe(false);
  // The program the script exec'd saw the variable, with the file already
  // deleted (its stdout is the run log).
  expect(readFileSync(codexLogPath(runId), "utf8")).toBe(`${STEP_TOKEN} gone`);
  expect(existsSync(envFile)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnCodexViaTmux: a launch tmux refuses deletes the env file", async () => {
  const { envFile } = await launchWithEnvFile(false);
  expect(existsSync(envFile)).toBe(false);
});

// The launch as production reaches it: `spawnAgent` with a pipeline step's
// registration, the real codex driver (no fake) and a fake tmux that runs the
// launching sh. A spawn that dropped the env file would start codex without
// the token, and leave the file behind.
test.skipIf(AGETOR_WINDOWS_SKIP)("spawnAgent hands a codex step's env file to the launch: argv names only the variable, codex reads the token, and the file is gone before it starts", async () => {
  const { spawnAgent } = await import("./agents.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-codex-spawn-env-"));
  const envFile = path.join(dir, "pipeline-mcp.step-1.codex.env");
  writeFileSync(envFile, `export PIPELINE_MCP_TOKEN='${STEP_TOKEN}'\n`, { mode: 0o600 });
  // Stands in for codex, as above.
  const codex = path.join(dir, "codex");
  writeFileSync(codex, `#!/bin/sh\nprintf "%s " "$PIPELINE_MCP_TOKEN"; test -e '${envFile}' && printf present || printf gone\n`);
  chmodSync(codex, 0o755);
  const { bin, logPath } = fakeEnvTmuxBin(envFile, true);
  const prevBin = process.env.AGETOR_TMUX_BIN;
  const prevDriver = process.env.AGETOR_CODEX_DRIVER;
  process.env.AGETOR_TMUX_BIN = bin;
  delete process.env.AGETOR_CODEX_DRIVER;
  const runId = `run-codexspawn-${randomUUID()}`;
  try {
    const agent = await spawnAgent({
      taskId: `task-codexspawn-${randomUUID()}`,
      runId,
      harness: { id: "codex-spawn-env", kind: "codex", label: "codex", isBuiltin: false, home: null, bin: codex, env: {}, enabled: true },
      prompt: "hello",
      cwd: dir,
      onChunk: () => {},
      opts: {
        model: "gpt-5.5",
        effort: "high",
        pipelineMcp: { url: "http://127.0.0.1:4317/mcp/pipeline/step-1", token: STEP_TOKEN, stepTaskId: "step-1", envFile },
      },
    });
    // The fake tmux runs the script, then refuses the session.
    expect(await agent.done).toBe(1);
  } finally {
    if (prevBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = prevBin;
    if (prevDriver !== undefined) process.env.AGETOR_CODEX_DRIVER = prevDriver;
  }
  try {
    const entry = JSON.parse(readFileSync(logPath, "utf8").split("\n").filter(Boolean)[0]!) as { argv: string[]; mode: number };
    expect(entry.mode).toBe(0o600);
    const script = entry.argv[entry.argv.length - 1]!;
    expect(script).toContain(`mcp_servers.pipeline.bearer_token_env_var="PIPELINE_MCP_TOKEN"`);
    expect(entry.argv.join("\u0000")).not.toContain(STEP_TOKEN);
    expect(readFileSync(codexLogPath(runId), "utf8")).toBe(`${STEP_TOKEN} gone`);
    expect(existsSync(envFile)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
