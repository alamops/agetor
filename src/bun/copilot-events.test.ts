// GitHub Copilot's `--output-format json` mapper, the usage-file and plan helpers and the turn's settle-order tail
// (copilot-events.ts), ported from the old tmux driver's test file (docs/plans/agent-host-claude-sdk.md T70).
// Plain files under a temp dir; no tmux, no host, no database (copilot-events.ts only computes the log folder).
import { test, expect, describe, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import type { RunEventStream } from "../shared/types.ts";
import type { CopilotMapCtx, CopilotSubagentSink } from "./copilot-events.ts";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// copilot-events.ts takes the log folder from db-path.ts: pin the data dir (and the homes) to a temp dir first.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "cpev-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const {
  COPILOT_LOGIN_STATUS_TEXT,
  COPILOT_PLAN_TOOL_NAME,
  copilotPlanChunk,
  copilotUsagePath,
  createCopilotMapCtx,
  finalizeCopilotTurn,
  mapCopilotEvent,
  parseCopilotUsageFile,
  readCopilotPlanFile,
  shouldUnsetAllowAll,
} = await import("./copilot-events.ts");

const scratch = mkdtempSync(path.join(tmpdir(), "agetor-copilot-scratch-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Chunk = { stream: RunEventStream; data: string; lineUuid?: string };
function collect() {
  const chunks: Chunk[] = [];
  const onChunk = (stream: RunEventStream, data: string, lineUuid?: string) =>
    chunks.push({ stream, data, lineUuid });
  return { chunks, onChunk };
}

type SinkCall =
  | { kind: "started"; info: Parameters<CopilotSubagentSink["started"]>[0] }
  | { kind: "event"; parent: string; stream: RunEventStream; data: string; lineUuid: string }
  | { kind: "settled"; toolCallId: string; status: string }
  | { kind: "settleAll"; status: string };
function recordingSink() {
  const calls: SinkCall[] = [];
  const sink: CopilotSubagentSink = {
    started: (info) => calls.push({ kind: "started", info }),
    event: (parent, stream, data, lineUuid) => calls.push({ kind: "event", parent, stream, data, lineUuid }),
    settled: (toolCallId, status) => calls.push({ kind: "settled", toolCallId, status }),
    settleAll: (status) => calls.push({ kind: "settleAll", status }),
  };
  return { sink, calls };
}

function ctxFor(init: Partial<Parameters<typeof createCopilotMapCtx>[0]> = {}): CopilotMapCtx {
  return createCopilotMapCtx({
    runId: "run-1",
    model: "claude-sonnet-5.5",
    mode: "auto",
    turnStartedAt: 0,
    ...init,
  });
}

let evSeq = 0;
function ev(type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  evSeq += 1;
  return JSON.stringify({ type, data, id: `evt-${evSeq}`, timestamp: 1, parentId: null, ...extra });
}

/* ────────────────────────────────────────────────────────────────────────── *
 * mapCopilotEvent
 * ────────────────────────────────────────────────────────────────────────── */

describe("mapCopilotEvent", () => {
  test("assistant.message with content emits assistant under copilot:<id>", () => {
    const res = mapCopilotEvent(
      JSON.stringify({ type: "assistant.message", id: "abc", data: { messageId: "m", content: "Hello" } }),
      0,
      ctxFor(),
    );
    expect(res.chunks).toEqual([{ stream: "assistant", data: "Hello", lineUuid: "copilot:abc" }]);
    expect(res.done).toBeUndefined();
  });

  test("assistant.message with empty content and tool requests emits nothing", () => {
    const res = mapCopilotEvent(
      ev("assistant.message", { messageId: "m", content: "", toolRequests: [{ toolCallId: "c1" }] }),
      0,
      ctxFor(),
    );
    expect(res.chunks).toEqual([]);
  });

  test("assistant.reasoning emits thinking; reasoningText fallback only when no reasoning event preceded", () => {
    const ctx = ctxFor();
    const r = mapCopilotEvent(ev("assistant.reasoning", { reasoningId: "r1", content: "thinking hard" }), 0, ctx);
    expect(r.chunks.map((c) => [c.stream, c.data])).toEqual([["thinking", "thinking hard"]]);

    // Message right after a reasoning event: reasoningText must NOT duplicate it.
    const m1 = mapCopilotEvent(
      ev("assistant.message", { messageId: "m1", content: "A", reasoningText: "thinking hard" }),
      1,
      ctx,
    );
    expect(m1.chunks.map((c) => c.stream)).toEqual(["assistant"]);

    // Next message has no reasoning event before it: the fallback fires first.
    const m2 = mapCopilotEvent(
      ev("assistant.message", { messageId: "m2", content: "B", reasoningText: "late thought" }),
      2,
      ctx,
    );
    expect(m2.chunks.map((c) => [c.stream, c.data])).toEqual([
      ["thinking", "late thought"],
      ["assistant", "B"],
    ]);
    expect(m2.chunks[0]!.lineUuid).toMatch(/:thinking$/);
  });

  test("tool.execution_start maps to tool_use, MCP tools are named '<server> · <tool>'", () => {
    const plain = mapCopilotEvent(
      JSON.stringify({
        type: "tool.execution_start",
        id: "t1",
        data: { toolCallId: "call_1", toolName: "bash", arguments: { command: "ls" } },
      }),
      0,
      ctxFor(),
    );
    expect(plain.chunks).toHaveLength(1);
    expect(plain.chunks[0]!.stream).toBe("tool_use");
    expect(plain.chunks[0]!.lineUuid).toBe("copilot:t1");
    expect(JSON.parse(plain.chunks[0]!.data)).toMatchObject({
      id: "call_1",
      name: "bash",
      input: { command: "ls" },
    });

    const mcp = mapCopilotEvent(
      ev("tool.execution_start", {
        toolCallId: "call_2",
        toolName: "github-mcp-server-search",
        mcpServerName: "github",
        mcpToolName: "search_issues",
        arguments: { q: "bug" },
      }),
      1,
      ctxFor(),
    );
    expect(JSON.parse(mcp.chunks[0]!.data).name).toBe("github · search_issues");
  });

  test("tool.execution_complete maps success, failure and error.message", () => {
    const ok = mapCopilotEvent(
      ev("tool.execution_complete", { toolCallId: "call_1", success: true, result: { content: "out" } }),
      0,
      ctxFor(),
    );
    expect(ok.chunks[0]!.stream).toBe("tool_result");
    expect(JSON.parse(ok.chunks[0]!.data)).toEqual({ toolUseId: "call_1", content: "out", isError: false });

    const denied = mapCopilotEvent(
      ev("tool.execution_complete", {
        toolCallId: "call_2",
        success: false,
        error: { message: "Permission denied because no interactive user response was available" },
      }),
      1,
      ctxFor(),
    );
    expect(JSON.parse(denied.chunks[0]!.data)).toEqual({
      toolUseId: "call_2",
      content: "Permission denied because no interactive user response was available",
      isError: true,
    });
  });

  test("events with parentToolCallId route to the sink, never the main stream", () => {
    const { sink, calls } = recordingSink();
    const ctx = ctxFor({ sink });
    const lines = [
      ev("tool.execution_start", { toolCallId: "n1", toolName: "grep", arguments: {}, parentToolCallId: "sub1" }),
      ev("tool.execution_complete", { toolCallId: "n1", success: true, result: { content: "x" }, parentToolCallId: "sub1" }),
      ev("assistant.message", { messageId: "nm", content: "nested", parentToolCallId: "sub1" }),
    ];
    for (const [i, l] of lines.entries()) {
      expect(mapCopilotEvent(l, i, ctx).chunks).toEqual([]);
    }
    expect(calls.map((c) => (c.kind === "event" ? [c.parent, c.stream] : [c.kind]))).toEqual([
      ["sub1", "tool_use"],
      ["sub1", "tool_result"],
      ["sub1", "assistant"],
    ]);
    const first = calls[0] as Extract<SinkCall, { kind: "event" }>;
    expect(first.lineUuid).toMatch(/^copilot:evt-/);
  });

  test("subagent events with no sink are dropped, not leaked to the main stream", () => {
    const res = mapCopilotEvent(
      ev("assistant.message", { messageId: "nm", content: "nested", parentToolCallId: "sub1" }),
      0,
      ctxFor(),
    );
    expect(res.chunks).toEqual([]);
  });

  test("subagent.started / completed / failed / cancelled drive the sink", () => {
    const { sink, calls } = recordingSink();
    const ctx = ctxFor({ sink });
    mapCopilotEvent(
      ev("subagent.started", {
        toolCallId: "s1",
        agentName: "explore",
        agentDisplayName: "Explore",
        agentDescription: "Scan the repo",
        agentType: "explore",
      }),
      0,
      ctx,
    );
    mapCopilotEvent(ev("subagent.completed", { toolCallId: "s1", agentName: "explore", agentDisplayName: "Explore" }), 1, ctx);
    mapCopilotEvent(ev("subagent.failed", { toolCallId: "s2", agentName: "x", agentDisplayName: "X", error: "boom" }), 2, ctx);
    mapCopilotEvent(
      ev("subagent.completed", { toolCallId: "s3", agentName: "y", agentDisplayName: "Y", cancelled: true }),
      3,
      ctx,
    );
    expect(calls).toEqual([
      {
        kind: "started",
        info: { toolCallId: "s1", name: "Explore", description: "Scan the repo", agentType: "explore" },
      },
      { kind: "settled", toolCallId: "s1", status: "completed" },
      { kind: "settled", toolCallId: "s2", status: "failed" },
      { kind: "settled", toolCallId: "s3", status: "failed" },
    ]);
  });

  test("session.error / session.warning / compaction become status lines", () => {
    const ctx = ctxFor();
    const err = mapCopilotEvent(
      ev("session.error", { errorType: "query", message: "Model unavailable", remediation: "Try again later", statusCode: 500 }),
      0,
      ctx,
    );
    expect(err.chunks).toHaveLength(1);
    expect(err.chunks[0]!.stream).toBe("status");
    expect(err.chunks[0]!.data).toBe("⚠ GitHub Copilot: Model unavailable — Try again later");

    const warn = mapCopilotEvent(ev("session.warning", { warningType: "effort", message: "Effort high unsupported" }), 1, ctx);
    expect(warn.chunks.map((c) => [c.stream, c.data])).toEqual([["status", "⚠ Effort high unsupported"]]);

    expect(mapCopilotEvent(ev("session.compaction_start", {}), 2, ctx).chunks[0]!.data).toBe("context compacting…");
    expect(mapCopilotEvent(ev("session.compaction_complete", {}), 3, ctx).chunks[0]!.data).toBe("context compacted");
  });

  test("retry notices dedupe per distinct message; unrelated session.info is ignored", () => {
    const ctx = ctxFor();
    const retry1 = mapCopilotEvent(
      ev("assistant.turn_retry", { message: "Retrying (attempt 1)" }, { ephemeral: true }),
      0,
      ctx,
    );
    expect(retry1.chunks).toHaveLength(1);
    expect(retry1.chunks[0]!.data).toContain("Retrying (attempt 1)");
    const retry1Again = mapCopilotEvent(
      ev("assistant.turn_retry", { message: "Retrying (attempt 1)" }, { ephemeral: true }),
      1,
      ctx,
    );
    expect(retry1Again.chunks).toEqual([]);
    const retry2 = mapCopilotEvent(
      ev("session.info", { message: "Retrying… (attempt 2)" }, { ephemeral: true }),
      2,
      ctx,
    );
    expect(retry2.chunks).toHaveLength(1);

    expect(mapCopilotEvent(ev("session.info", { message: "Connected to workspace" }, { ephemeral: true }), 3, ctx).chunks).toEqual([]);
    const effort = mapCopilotEvent(
      ev("session.info", { message: "Reasoning effort high is not supported by this model" }, { ephemeral: true }),
      4,
      ctx,
    );
    expect(effort.chunks).toHaveLength(1);
    expect(effort.chunks[0]!.stream).toBe("status");
  });

  test("exit_plan_mode.requested (ephemeral) stashes planContent without emitting", () => {
    const ctx = ctxFor({ mode: "plan" });
    const res = mapCopilotEvent(
      ev("exit_plan_mode.requested", { requestId: "r", summary: "s", planContent: "# Plan\n1. do it", actions: [], recommendedAction: "x" }, { ephemeral: true }),
      0,
      ctx,
    );
    expect(res.chunks).toEqual([]);
    expect(ctx.planContent).toBe("# Plan\n1. do it");
  });

  test("result maps to done with the exit code and session id", () => {
    const ok = mapCopilotEvent(ev("result", { sessionId: "sess-1", exitCode: 0, usage: {} }), 0, ctxFor());
    expect(ok.done).toBe(0);
    expect(ok.sessionId).toBe("sess-1");
    expect(mapCopilotEvent(ev("result", { sessionId: "s", exitCode: 1 }), 0, ctxFor()).done).toBe(1);
    // A result with no exitCode field reads as success.
    expect(mapCopilotEvent(ev("result", { sessionId: "s" }), 0, ctxFor()).done).toBe(0);
  });

  test("the real 1.0.104 result shape (top-level exitCode, no data/id) is honoured", () => {
    // Captured from a provider-500 run: session.error, then this line, rc 1.
    const line = JSON.stringify({
      type: "result",
      timestamp: "2026-10-27T03:28:27.852Z",
      sessionId: "af36f550-3d71-4b4a-81bb-738bbb14ee2a",
      exitCode: 1,
      usage: { premiumRequests: 0, totalApiDurationMs: 0, sessionDurationMs: 16510 },
    });
    const res = mapCopilotEvent(line, 37, ctxFor());
    expect(res.done).toBe(1);
    expect(res.sessionId).toBe("af36f550-3d71-4b4a-81bb-738bbb14ee2a");
  });

  test("a turn_retry with only a machine reason reads as a retry notice", () => {
    const res = mapCopilotEvent(
      ev("assistant.turn_retry", { turnId: "0", model: "gpt-5.4", reason: "api_error" }, { ephemeral: true }),
      0,
      ctxFor(),
    );
    expect(res.chunks.map((c) => [c.stream, c.data])).toEqual([
      ["status", "↻ GitHub Copilot: retrying request (api_error)…"],
    ]);
  });

  test("an abort makes the later result non-zero (Copilot exits 0 after SIGINT)", () => {
    const ctx = ctxFor();
    const abort = mapCopilotEvent(ev("abort", { reason: "user_initiated" }), 0, ctx);
    expect(abort.chunks.map((c) => [c.stream, c.data])).toEqual([["status", "turn aborted"]]);
    expect(ctx.aborted).toBe(true);
    expect(mapCopilotEvent(ev("assistant.idle", { aborted: true }), 1, ctx).chunks).toEqual([]);
    expect(mapCopilotEvent(ev("result", { sessionId: "s", exitCode: 0 }), 2, ctx).done).toBe(1);
  });

  test("user.message, ephemeral deltas, unknown types and blank lines are ignored", () => {
    const ctx = ctxFor();
    for (const line of [
      ev("user.message", { content: "hi" }),
      ev("assistant.message_delta", { deltaContent: "x" }, { ephemeral: true }),
      ev("assistant.message", { messageId: "m", content: "should be skipped" }, { ephemeral: true }),
      ev("tool.shell_output", { chunk: "x" }, { ephemeral: true }),
      ev("some.future.event", { a: 1 }),
      "",
      "   ",
    ]) {
      expect(mapCopilotEvent(line, 0, ctx)).toEqual({ chunks: [] });
    }
  });

  test("non-JSON lines become stderr; the login status fires once per run", () => {
    const ctx = ctxFor();
    const a = mapCopilotEvent("Error: No authentication information found.", 0, ctx);
    expect(a.chunks).toEqual([
      { stream: "stderr", data: "Error: No authentication information found.", lineUuid: "copilot:raw:run-1:0" },
      { stream: "status", data: COPILOT_LOGIN_STATUS_TEXT, lineUuid: "copilot:login:run-1" },
    ]);
    const b = mapCopilotEvent("Error: No authentication information found. (again)", 1, ctx);
    expect(b.chunks.map((c) => c.stream)).toEqual(["stderr"]);
    const other = mapCopilotEvent("some other banner", 2, ctxFor());
    expect(other.chunks.map((c) => c.stream)).toEqual(["stderr"]);
    // Valid JSON that isn't an event envelope is treated as plain text too.
    expect(mapCopilotEvent("42", 3, ctxFor()).chunks[0]!.stream).toBe("stderr");
  });

  test("'auto picked' status fires once, on the first main-stream message with a model", () => {
    const ctx = ctxFor({ model: "auto" });
    const first = mapCopilotEvent(
      JSON.stringify({ type: "assistant.message", id: "e1", data: { messageId: "m", content: "Hi", model: "gpt-6.1-sol" } }),
      0,
      ctx,
    );
    expect(first.chunks.map((c) => [c.stream, c.data])).toEqual([
      ["status", "GitHub Copilot auto picked gpt-6.1-sol"],
      ["assistant", "Hi"],
    ]);
    const second = mapCopilotEvent(
      ev("assistant.message", { messageId: "m2", content: "Again", model: "gpt-6.1-sol" }),
      1,
      ctx,
    );
    expect(second.chunks.map((c) => c.stream)).toEqual(["assistant"]);

    const explicit = ctxFor({ model: "claude-sonnet-5.5" });
    const res = mapCopilotEvent(ev("assistant.message", { messageId: "m", content: "Hi", model: "claude-sonnet-5.5" }), 0, explicit);
    expect(res.chunks.map((c) => c.stream)).toEqual(["assistant"]);

    // A subagent's message never claims the "auto picked" line.
    const { sink } = recordingSink();
    const subCtx = ctxFor({ model: "auto", sink });
    mapCopilotEvent(
      ev("assistant.message", { messageId: "m", content: "n", model: "x", parentToolCallId: "s" }),
      0,
      subCtx,
    );
    expect(subCtx.autoReported).toBe(false);
  });

  test("line uuids are stable across re-mapping and fall back to the line index without an id", () => {
    const line = JSON.stringify({ type: "assistant.message", id: "stable-id", data: { messageId: "m", content: "x" } });
    const a = mapCopilotEvent(line, 3, ctxFor());
    const b = mapCopilotEvent(line, 3, ctxFor());
    expect(a.chunks[0]!.lineUuid).toBe("copilot:stable-id");
    expect(b.chunks[0]!.lineUuid).toBe(a.chunks[0]!.lineUuid);
    const noId = mapCopilotEvent(JSON.stringify({ type: "assistant.message", data: { messageId: "m", content: "x" } }), 7, ctxFor());
    expect(noId.chunks[0]!.lineUuid).toBe("copilot:line:run-1:7");
    // Reattach seeds a TASK-wide seen set, so two runs of one task must never
    // share an index-only fallback uuid (id-less JSON and non-JSON lines).
    const noIdLine = JSON.stringify({ type: "assistant.message", data: { messageId: "m", content: "x" } });
    const otherRun = mapCopilotEvent(noIdLine, 7, ctxFor({ runId: "run-2" }));
    expect(otherRun.chunks[0]!.lineUuid).toBe("copilot:line:run-2:7");
    const raw1 = mapCopilotEvent("plain stderr", 0, ctxFor());
    const raw2 = mapCopilotEvent("plain stderr", 0, ctxFor({ runId: "run-2" }));
    expect(raw1.chunks[0]!.lineUuid).not.toBe(raw2.chunks[0]!.lineUuid);
  });
});

/* ────────────────────────────────────────────────────────────────────────── *
 * Usage + plan helpers
 * ────────────────────────────────────────────────────────────────────────── */

describe("parseCopilotUsageFile", () => {
  test("sums token metrics across models and never surfaces the unverified nano-AIU credits", () => {
    const text = JSON.stringify({
      modelMetrics: {
        "claude-sonnet-5.5": {
          usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 5, reasoningTokens: 3 },
        },
        "gpt-6-luna": { usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      },
      totalNanoAiu: 3_000_000_000,
      aiCreditsStatus: "available",
    });
    expect(parseCopilotUsageFile(text)).toEqual({
      turn: { inputTokens: 120, outputTokens: 12, cacheReadTokens: 50, cacheWriteTokens: 5, reasoningTokens: 3 },
    });
  });

  test("ignores every credits field, keeps tokens", () => {
    const base = { modelMetrics: { m: { usage: { inputTokens: 1, outputTokens: 2 } } } };
    for (const extra of [
      { totalNanoAiu: 5e9, aiCreditsStatus: "unavailable" },
      { totalNanoAiu: 0, aiCreditsStatus: "available" },
      {},
    ]) {
      const res = parseCopilotUsageFile(JSON.stringify({ ...base, ...extra }));
      expect(res).toEqual({ turn: { inputTokens: 1, outputTokens: 2 } });
    }
  });

  test("a credits-only file (no token fields) yields no payload", () => {
    const res = parseCopilotUsageFile(
      JSON.stringify({
        modelMetrics: { a: { totalNanoAiu: 1e9 }, b: { totalNanoAiu: 2e9 } },
        totalNanoAiu: 3e9,
        aiCreditsStatus: "available",
      }),
    );
    expect(res).toBeNull();
  });

  test("returns null for junk and for payloads with nothing usable", () => {
    expect(parseCopilotUsageFile("not json")).toBeNull();
    expect(parseCopilotUsageFile("[]")).toBeNull();
    expect(parseCopilotUsageFile("{}")).toBeNull();
    expect(parseCopilotUsageFile(JSON.stringify({ modelMetrics: { m: { usage: { inputTokens: "x" } } } }))).toBeNull();
  });
});

describe("readCopilotPlanFile", () => {
  function planDir(sessionId: string, content: string): { home: string; file: string } {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const dir = path.join(home, "session-state", sessionId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "plan.md");
    writeFileSync(file, content);
    return { home, file };
  }

  test("returns the content when mtime is at/after sinceMs, else null", () => {
    const { home, file } = planDir("sess-a", "# The plan\n");
    const mtime = statSync(file).mtimeMs;
    expect(readCopilotPlanFile(home, "sess-a", mtime)).toBe("# The plan\n");
    expect(readCopilotPlanFile(home, "sess-a", mtime - 5_000)).toBe("# The plan\n");
    expect(readCopilotPlanFile(home, "sess-a", mtime + 5_000)).toBeNull();
    // A stale plan from an earlier turn is ignored.
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(file, old, old);
    expect(readCopilotPlanFile(home, "sess-a", Date.now() - 60_000)).toBeNull();
  });

  test("null for a missing file, blank content, or an unsafe session id", () => {
    const { home } = planDir("sess-b", "   \n");
    expect(readCopilotPlanFile(home, "sess-b", 0)).toBeNull();
    expect(readCopilotPlanFile(home, "nope", 0)).toBeNull();
    expect(readCopilotPlanFile(home, "../sess-b", 0)).toBeNull();
    expect(readCopilotPlanFile(home, "a/b", 0)).toBeNull();
    expect(readCopilotPlanFile(home, "", 0)).toBeNull();
  });
});

test("copilotPlanChunk is a copilot_plan tool_use with a stable id and line uuid", () => {
  const chunk = copilotPlanChunk("run-9", "# Plan");
  expect(chunk.stream).toBe("tool_use");
  expect(chunk.lineUuid).toBe("copilot:plan:run-9");
  expect(JSON.parse(chunk.data)).toMatchObject({
    id: "copilot-plan:run-9",
    name: COPILOT_PLAN_TOOL_NAME,
    input: { plan: "# Plan" },
  });
  expect(COPILOT_PLAN_TOOL_NAME).toBe("copilot_plan");
});

describe("finalizeCopilotTurn", () => {
  const usageText = JSON.stringify({ modelMetrics: { m: { usage: { inputTokens: 5, outputTokens: 1 } } } });

  function run(over: Partial<Parameters<typeof finalizeCopilotTurn>[0]> = {}) {
    const { chunks, onChunk } = collect();
    const { sink, calls } = recordingSink();
    const ctx = ctxFor({ mode: over.mode ?? "auto" });
    finalizeCopilotTurn({
      runId: "run-1",
      code: 0,
      mode: "auto",
      sessionId: "sess",
      copilotHome: scratch,
      turnStartedAt: 0,
      ctx,
      usageText,
      emit: onChunk,
      sink,
      ...over,
    });
    return { chunks, calls, ctx };
  }

  test("emits the usage sentinel, then the plan chunk, then settles subagents", () => {
    const ctx = ctxFor({ mode: "plan" });
    ctx.planContent = "# Stashed plan";
    const { chunks, calls } = run({ mode: "plan", ctx });
    expect(chunks.map((c) => c.stream)).toEqual(["status", "tool_use"]);
    expect(chunks[0]!.data.startsWith(FX_USAGE_STATUS_PREFIX)).toBe(true);
    expect(JSON.parse(chunks[0]!.data.slice(FX_USAGE_STATUS_PREFIX.length))).toEqual({
      turn: { inputTokens: 5, outputTokens: 1 },
    });
    expect(chunks[0]!.lineUuid).toBe("copilot:usage:run-1");
    expect(JSON.parse(chunks[1]!.data).input.plan).toBe("# Stashed plan");
    expect(calls).toEqual([{ kind: "settleAll", status: "completed" }]);
  });

  test("falls back to plan.md written this turn; no plan chunk outside Plan mode or on failure", () => {
    const home = mkdtempSync(path.join(scratch, "fhome-"));
    mkdirSync(path.join(home, "session-state", "sess"), { recursive: true });
    writeFileSync(path.join(home, "session-state", "sess", "plan.md"), "# From file");
    const planned = run({ mode: "plan", ctx: ctxFor({ mode: "plan" }), copilotHome: home });
    expect(planned.chunks.filter((c) => c.stream === "tool_use")).toHaveLength(1);

    const auto = run({ mode: "auto", copilotHome: home });
    expect(auto.chunks.filter((c) => c.stream === "tool_use")).toHaveLength(0);

    const failed = run({ mode: "plan", ctx: ctxFor({ mode: "plan" }), copilotHome: home, code: 1 });
    expect(failed.chunks.filter((c) => c.stream === "tool_use")).toHaveLength(0);
    expect(failed.calls).toEqual([{ kind: "settleAll", status: "orphaned" }]);
  });

  test("a throwing emitter never blocks subagent settlement", () => {
    const { sink, calls } = recordingSink();
    finalizeCopilotTurn({
      runId: "run-1",
      code: 0,
      mode: "auto",
      sessionId: "sess",
      copilotHome: scratch,
      turnStartedAt: 0,
      ctx: ctxFor(),
      usageText,
      emit: () => {
        throw new Error("boom");
      },
      sink,
    });
    expect(calls).toEqual([{ kind: "settleAll", status: "completed" }]);
  });
});

describe("the launch guard", () => {
  test("shouldUnsetAllowAll fails closed: every mode but auto unsets an ambient COPILOT_ALLOW_ALL", () => {
    expect(shouldUnsetAllowAll("auto", { COPILOT_ALLOW_ALL: "true" })).toBe(false);
    expect(shouldUnsetAllowAll("auto", {})).toBe(false);
    // Plan, Read-only, a foreign mode id (fx's `yolo` — normally reset by a
    // cross-kind PATCH; guarded here as defense in depth), an unknown id, or null.
    for (const mode of ["plan", "ask", "yolo", "full-access", "bogus", null, undefined]) {
      expect(shouldUnsetAllowAll(mode, {})).toBe(true);
    }
    // A value the harness env sets explicitly always wins.
    expect(shouldUnsetAllowAll("ask", { COPILOT_ALLOW_ALL: "false" })).toBe(false);
    expect(shouldUnsetAllowAll("yolo", { COPILOT_ALLOW_ALL: "true" })).toBe(false);
    // Only an own key counts, never one inherited from the prototype chain.
    expect(shouldUnsetAllowAll("ask", Object.create({ COPILOT_ALLOW_ALL: "true" }))).toBe(true);
  });
});

test("the usage file of a run lives under <dataDir>/copilot-logs, next to nothing else of the run", async () => {
  const { dataDir } = await import("./db-path.ts");
  expect(copilotUsagePath("r1")).toBe(path.join(dataDir, "copilot-logs", "r1.usage.json"));
});
