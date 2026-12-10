// The mapper of `opencode run --format json` lines (opencode-run-events.ts), ported from the old tmux driver's test
// file (docs/plans/agent-host-claude-sdk.md T70): the captured v1 and v2 fixtures, the line processor, line ids on
// replay. Pure functions: no tmux, no host, no database.
import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RunEventStream } from "../shared/types.ts";
import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import { deriveTodoProgress } from "../shared/todo-progress.ts";
import { opencodeResumeFailedStatusLine } from "../shared/opencode.ts";
import { createOpencodeLineProcessor, createOpencodeMapCtx, mapOpencodeEvent } from "./opencode-run-events.ts";

const FIXTURES = path.join(import.meta.dir, "fixtures", "opencode");
function fixtureLines(name: string): string[] {
  return readFileSync(path.join(FIXTURES, name), "utf8").split("\n").filter((l) => l.trim() !== "");
}

type Chunk = { stream: RunEventStream; data: string; lineUuid?: string };
function runFixture(name: string, major: 1 | 2, model?: string | null) {
  const chunks: Chunk[] = [];
  const subagents: unknown[] = [];
  const sessionIds: string[] = [];
  const seen = new Set<string>();
  const proc = createOpencodeLineProcessor({
    onChunk: (stream, data, lineUuid) => chunks.push({ stream, data, lineUuid }),
    onSessionId: (id) => sessionIds.push(id),
    onSubagent: (n) => subagents.push(n),
    seenLineUuids: seen,
    major,
    model,
  });
  for (const l of fixtureLines(name)) proc.feed(l);
  return { chunks, subagents, sessionIds, proc, seen };
}
function toolUses(chunks: Chunk[]) {
  return chunks.filter((c) => c.stream === "tool_use").map((c) => ({ ...JSON.parse(c.data), lineUuid: c.lineUuid }));
}
function toolResults(chunks: Chunk[]) {
  return chunks.filter((c) => c.stream === "tool_result").map((c) => ({ ...JSON.parse(c.data), lineUuid: c.lineUuid }));
}
function usages(chunks: Chunk[]) {
  return chunks
    .filter((c) => c.stream === "status" && c.data.startsWith(FX_USAGE_STATUS_PREFIX))
    .map((c) => ({ ...JSON.parse(c.data.slice(FX_USAGE_STATUS_PREFIX.length)), lineUuid: c.lineUuid }));
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Mapper (D-8 table, A4) against the captured v1 and v2 fixtures.
 * ────────────────────────────────────────────────────────────────────────── */

describe("mapOpencodeEvent — v2 fixtures", () => {
  test("basic run: session id, reasoning → thinking, text → assistant, read tool pair, cumulative usage", () => {
    const { chunks, sessionIds, proc } = runFixture("v2-run-basic.jsonl", 2);
    expect(sessionIds).toEqual(["ses_e82633d29ffe0DoEvC6EOxs6O7"]);
    const thinking = chunks.filter((c) => c.stream === "thinking");
    expect(thinking).toHaveLength(2);
    expect(thinking[0]!.lineUuid).toBe("opencode:reasoning:prt_17d9cca19001LOmo4QD9hoqaAf");
    const assistant = chunks.filter((c) => c.stream === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]!.lineUuid).toBe("opencode:text:prt_17d9cd735002vKr34jY075yQpG");
    expect(assistant[0]!.data).toContain("Directory contents");

    // v2: part.partID is the prt_ id (line uuid), part.id the call id (toolUseId).
    const [use] = toolUses(chunks);
    expect(use).toMatchObject({
      id: "f9f995c1-6ca1-4cfd-979a-1db375e9ffc3",
      name: "read",
      input: { path: "/Users/test/project" },
      lineUuid: "opencode:tool:prt_17d9cce30001uzhNcFAHImflvg:use",
    });
    expect(use.title).toBeUndefined(); // title equal to the tool name is dropped
    const [res] = toolResults(chunks);
    expect(res).toMatchObject({
      toolUseId: "f9f995c1-6ca1-4cfd-979a-1db375e9ffc3",
      isError: false,
      lineUuid: "opencode:tool:prt_17d9cce30001uzhNcFAHImflvg:result",
    });
    expect(res.content).toContain("a.txt");

    const u = usages(chunks);
    expect(u.map((x) => x.lineUuid)).toEqual([
      "opencode:usage:prt_17d9cce8c001ebJ6aykMaNmxAa",
      "opencode:usage:prt_17d9ce28b001CoKEnr7tKrUnQu",
    ]);
    // Cumulative over the run: 5164+546 input, 84+59 output, 191+145 reasoning, 0+4992 cache read.
    expect(u[1]).toMatchObject({
      turn: { inputTokens: 5710, outputTokens: 143, reasoningTokens: 336, cacheReadTokens: 4992, cacheWriteTokens: 0 },
      cost: { amount: 0, currency: "USD" },
    });
    expect(proc.result()).toEqual({ failed: false, lastError: null, sessionId: "ses_e82633d29ffe0DoEvC6EOxs6O7", resumeNotFound: false });
    expect(proc.stats()).toMatchObject({ stepStarts: 2, stepFinishes: 2 });
  });

  test("todowrite → a TodoWrite tool_use that deriveTodoProgress counts; shell exit 1 still completed", () => {
    const { chunks, proc } = runFixture("v2-run-tools-todowrite.jsonl", 2);
    const uses = toolUses(chunks);
    expect(uses.map((u) => u.name)).toEqual(["shell", "shell", "TodoWrite"]);
    expect(uses[2]!.input).toEqual({ todos: [{ content: "alpha", status: "completed" }, { content: "beta", status: "pending" }] });
    expect(toolResults(chunks).every((r) => r.isError === false)).toBe(true);
    const progress = deriveTodoProgress(chunks);
    expect(progress?.todos.map((i) => [i.content, i.status])).toEqual([["alpha", "completed"], ["beta", "pending"]]);
    expect(progress).toMatchObject({ completed: 1, total: 2 });
    // The last step has no step_finish (spike Q3b): two step_finish for three step_start.
    expect(proc.stats()).toMatchObject({ stepStarts: 3, stepFinishes: 2 });
  });

  test("foreground subagent: child id from metadata.metadata.sessionID; read error is isError with the message", () => {
    const { chunks, subagents } = runFixture("v2-run-subagent.jsonl", 2);
    expect(subagents).toEqual([{
      childSessionId: "ses_e82612922ffe6VVY5SiPNRsanX",
      description: "List files in current directory",
      agentType: "explore",
      toolUseId: "e378f6ce-23b8-41aa-b25a-5da46ebae15a",
      background: false,
    }]);
    const err = toolResults(chunks).find((r) => r.isError);
    expect(err).toMatchObject({ toolUseId: "1de40417-3388-46a1-9960-9d3a91f9b7d2", content: "File not found: ./missing-file.txt" });
  });

  test("background subagent is flagged background", () => {
    const { subagents } = runFixture("v2-run-subagent-background.jsonl", 2);
    expect(subagents).toEqual([expect.objectContaining({
      childSessionId: "ses_e8250f036ffepNNRrhaD7yBOwE",
      background: true,
      agentType: "explore",
      description: "Sleep then list files",
    })]);
  });

  test("error rows: in-session free-limit (with retry hint), pre-session (no session id), bad model, unknown variant", () => {
    const inSession = runFixture("v2-run-error-in-session.jsonl", 2);
    const st = inSession.chunks.filter((c) => c.stream === "status");
    expect(st).toHaveLength(1);
    expect(st[0]!.data).toMatch(/^opencode: Free usage limit reached\..* \(retry after 10h 5m\)$/);
    expect(st[0]!.lineUuid).toBe("opencode:error:1");
    expect(inSession.proc.result()).toMatchObject({ failed: true, sessionId: "ses_e825ffffffffUnknownSpike01", resumeNotFound: false });

    const pre = runFixture("v2-run-error-pre-session.jsonl", 2);
    expect(pre.sessionIds).toEqual([]);
    expect(pre.proc.result()).toEqual({ failed: true, lastError: "File not found: /nonexistent-spike-file", sessionId: null, resumeNotFound: false });

    expect(runFixture("v2-run-error-bad-model.jsonl", 2).proc.result().lastError).toBe("Model unavailable: nope/nothing");
    expect(runFixture("v2-run-error-unknown-variant.jsonl", 2).proc.result().lastError)
      .toBe("Variant unavailable for opencode/deepseek-v4.1-flash-free: bogus");
  });

  test("provider.quota 402 (empty Zen balance): the status line carries the Zen-vs-Go hint, lastError stays raw", () => {
    const { chunks, proc } = runFixture("v2-run-error-insufficient-funds.jsonl", 2, "opencode/deepseek-v4.1-flash");
    const st = chunks.filter((c) => c.stream === "status");
    expect(st).toHaveLength(1);
    expect(st[0]!.data).toStartWith("opencode: Upstream request failed: Insufficient account funds — ");
    expect(st[0]!.data).toContain("opencode-go/");
    expect(st[0]!.lineUuid).toBe("opencode:error:1");
    expect(proc.result()).toMatchObject({ failed: true, lastError: "Upstream request failed: Insufficient account funds" });
    // The 429 free-limit error is a different failure and gets no hint.
    const free = runFixture("v2-run-error-in-session.jsonl", 2).chunks.filter((c) => c.stream === "status");
    expect(free[0]!.data).not.toContain("opencode-go/");
  });

  test("402 on a Go model, a BYOK model or an unknown model: the status line has no Zen/Go hint", () => {
    for (const model of ["opencode-go/deepseek-v4.1-flash", "anthropic/claude-sonnet-5", null, undefined]) {
      const st = runFixture("v2-run-error-insufficient-funds.jsonl", 2, model).chunks.filter((c) => c.stream === "status");
      expect(st).toHaveLength(1);
      expect(st[0]!.data).toBe("opencode: Upstream request failed: Insufficient account funds");
    }
  });

  test("interrupted Shared run: only step_start, no error", () => {
    const { chunks, proc } = runFixture("v2-run-interrupted-shared.jsonl", 2);
    expect(chunks).toEqual([]);
    expect(proc.result().failed).toBe(false);
  });
});

describe("mapOpencodeEvent — v1 fixtures", () => {
  test("todowrite: v1 part.id is the line uuid, callID the toolUseId; priority dropped; every step closed", () => {
    const { chunks, proc } = runFixture("v1-run-tools-todowrite.jsonl", 1);
    const uses = toolUses(chunks);
    expect(uses.map((u) => u.name)).toEqual(["bash", "bash", "TodoWrite"]);
    expect(uses[0]).toMatchObject({ id: "d50a0b2c-967f-42f1-b8ba-1c0dffc83cdf", lineUuid: "opencode:tool:prt_17da0f1000011Qqeu11vOK26j0:use" });
    expect(uses[2]!.input).toEqual({ todos: [{ content: "alpha", status: "completed" }, { content: "beta", status: "pending" }] });
    expect(deriveTodoProgress(chunks)).toMatchObject({ completed: 1, total: 2 });
    expect(proc.stats()).toMatchObject({ stepStarts: 3, stepFinishes: 3 });
    // tokens.total is ignored; cumulative input 7813+272+250.
    expect(usages(chunks).at(-1)!.turn.inputTokens).toBe(8335);
  });

  test("task subagent: child id from metadata.sessionId; string state.error", () => {
    const { chunks, subagents } = runFixture("v1-run-subagent.jsonl", 1);
    expect(subagents).toEqual([{
      childSessionId: "ses_e825eafb7ffeOjjZhBrQwKVqet",
      description: "List files in directory",
      agentType: "explore",
      toolUseId: "chatcmpl-tool-b739a89a2a4b11d4",
      background: false,
    }]);
    expect(toolResults(chunks).find((r) => r.isError)?.content).toBe("File not found: /Users/test/project/missing-file.txt");
  });

  test("v1 error shape {name, data.message}", () => {
    const { proc } = runFixture("v1-run-error-bad-model.jsonl", 1);
    expect(proc.result()).toMatchObject({ failed: true, lastError: "Unexpected server error. Check server logs for details." });
  });

  test("non-JSON: plain chatter skipped; ANSI Error: line becomes the turn error; resume-not-found only without a session id", () => {
    const ctx = createOpencodeMapCtx(1);
    expect(mapOpencodeEvent("some yargs help text", ctx, 0).chunks).toEqual([]);
    const pre = readFileSync(path.join(FIXTURES, "v1-run-error-pre-session.txt"), "utf8");
    const r1 = mapOpencodeEvent(pre, ctx, 1);
    expect(r1.chunks).toEqual([{ stream: "status", data: "opencode: File not found: /nonexistent-spike-file", lineUuid: "opencode:error:1" }]);
    expect(r1.resumeNotFound).toBeUndefined();

    const notFound = readFileSync(path.join(FIXTURES, "v1-resume-not-found.txt"), "utf8");
    const ctx2 = createOpencodeMapCtx(1);
    const r2 = mapOpencodeEvent(notFound, ctx2, 0);
    expect(r2.resumeNotFound).toBe(true);
    expect(ctx2.resumeNotFound).toBe(true);

    const ctx3 = createOpencodeMapCtx(1);
    ctx3.sessionId = "ses_already";
    expect(mapOpencodeEvent(notFound, ctx3, 0).resumeNotFound).toBeUndefined();
  });

  test("v1 `Error: Unexpected error` takes its cause from the next non-blank line (live W4 smoke)", () => {
    // Captured from v1.19.4 run in a HOME whose opencode.db v2 had created.
    const log = "\x1b[91m\x1b[1mError: \x1b[0mUnexpected error\n\nDatabase is not empty and has no session table\n";
    const { chunks, proc } = (() => {
      const out: { stream: string; data: string }[] = [];
      const p = createOpencodeLineProcessor({ onChunk: (stream, data) => out.push({ stream, data }), major: 1 });
      for (const line of log.split("\n")) p.feed(line);
      return { chunks: out, proc: p };
    })();
    expect(chunks).toEqual([
      { stream: "status", data: "opencode: Unexpected error" },
      { stream: "status", data: "opencode: Database is not empty and has no session table" },
    ]);
    expect(proc.result()).toMatchObject({
      failed: true,
      lastError: "Unexpected error: Database is not empty and has no session table",
      resumeNotFound: false,
    });
    // Only the line right after the generic error is taken; later chatter and a
    // JSON line in between end the wait.
    const ctx = createOpencodeMapCtx(1);
    mapOpencodeEvent("Error: Unexpected error", ctx, 0);
    mapOpencodeEvent(JSON.stringify({ type: "step_start", sessionID: "ses_x" }), ctx, 1);
    expect(mapOpencodeEvent("some chatter", ctx, 2).chunks).toEqual([]);
    const ctx2 = createOpencodeMapCtx(1);
    mapOpencodeEvent("Error: File not found: /x", ctx2, 0);
    expect(mapOpencodeEvent("some chatter", ctx2, 1).chunks).toEqual([]);
    expect(ctx2.lastError).toBe("File not found: /x");
  });

  test("unknown types skipped; the attempt marker resets the failure state", () => {
    const ctx = createOpencodeMapCtx(2);
    expect(mapOpencodeEvent(JSON.stringify({ type: "something_new", sessionID: "ses_x" }), ctx, 0).chunks).toEqual([]);
    expect(ctx.sessionId).toBe("ses_x");
    mapOpencodeEvent(JSON.stringify({ type: "error", sessionID: "ses_x", error: { message: "boom" } }), ctx, 1);
    expect(ctx.failed).toBe(true);
    mapOpencodeEvent(JSON.stringify({ type: "agetor_attempt", attempt: 2 }), ctx, 2);
    expect(ctx.failed).toBe(false);
    expect(ctx.lastError).toBeNull();
  });
});

test("line uuids are stable on replay: a second pass with the same seen set emits nothing", () => {
  const first = runFixture("v2-run-subagent.jsonl", 2);
  expect(first.chunks.length).toBeGreaterThan(0);
  const replay: Chunk[] = [];
  const proc = createOpencodeLineProcessor({
    onChunk: (stream, data, lineUuid) => replay.push({ stream, data, lineUuid }),
    seenLineUuids: first.seen,
    major: 2,
  });
  for (const l of fixtureLines("v2-run-subagent.jsonl")) proc.feed(l);
  expect(replay).toEqual([]);
  // And a fresh pass reproduces exactly the same uuids.
  const again = runFixture("v2-run-subagent.jsonl", 2);
  expect(again.chunks.map((c) => c.lineUuid)).toEqual(first.chunks.map((c) => c.lineUuid));
});

test("todowrite: cancelled reads as completed", () => {
  const ctx = createOpencodeMapCtx(2);
  const line = JSON.stringify({
    type: "tool_use",
    sessionID: "ses_t",
    part: {
      partID: "prt_1", id: "call_1", type: "tool", tool: "todowrite",
      state: { status: "completed", input: { todos: [{ content: "x", status: "cancelled", priority: "high" }] }, output: "ok" },
    },
  });
  const use = JSON.parse(mapOpencodeEvent(line, ctx, 0).chunks[0]!.data);
  expect(use.input).toEqual({ todos: [{ content: "x", status: "completed" }] });
});
