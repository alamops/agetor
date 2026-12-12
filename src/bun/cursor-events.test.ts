// The row ids and row bodies the Cursor ACP driver saves (docs/plans/agent-host-claude-sdk.md §3.1, T40, F36, F37):
// an id is a function of the run and of the host record it comes from, never of a counter two runs share, a
// clock or a random number.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-cursor-events-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const events = await import("./cursor-events.ts");
const { FX_USAGE_STATUS_PREFIX } = await import("../shared/types.ts");

afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

describe("row ids", () => {
  test("a text, status or stderr id is <kind>:<run>:<record seq>:<index>", () => {
    expect(events.cursorRowLineUuid("assistant", "run-1", 12, 0)).toBe("assistant:run-1:12:0");
    expect(events.cursorRowLineUuid("thinking", "run-1", 12, 3)).toBe("thinking:run-1:12:3");
    expect(events.cursorRowLineUuid("status", "run-1", 40, 0)).toBe("status:run-1:40:0");
    expect(events.cursorRowLineUuid("stderr", "run-1", 7, 1)).toBe("stderr:run-1:7:1");
  });

  test("a tool id carries the run id and the tool call id, and is the same for the started and the completed row's lookups", () => {
    expect(events.cursorToolLineUuid("run-1", "call-1", "started")).toBe("tool_call:run-1:call-1:started");
    expect(events.cursorToolLineUuid("run-1", "call-1", "completed")).toBe("tool_call:run-1:call-1:completed");
    expect(events.cursorToolLineUuid("run-2", "call-1", "started")).not.toBe(events.cursorToolLineUuid("run-1", "call-1", "started"));
  });

  test("the index counts the ids this driver issued for one kind and record, so a record that makes two rows names them apart", () => {
    const ids = new events.CursorRowIds("run-1");
    expect(ids.next("status", 5)).toBe("status:run-1:5:0");
    expect(ids.next("status", 5)).toBe("status:run-1:5:1");
    expect(ids.next("stderr", 5)).toBe("stderr:run-1:5:0"); // another kind: its own count
    expect(ids.next("status", 6)).toBe("status:run-1:6:0"); // another record: its own count
    expect(ids.tool("t", "started")).toBe("tool_call:run-1:t:started");
  });

  test("the nth host of a run (n above 1) puts h<n> after the run id; the first host's ids are unchanged (S12)", () => {
    expect(events.cursorRowLineUuid("status", "run-1", 5, 0, 1)).toBe("status:run-1:5:0");
    expect(events.cursorRowLineUuid("status", "run-1", 5, 0, 2)).toBe("status:run-1:h2:5:0");
    const second = new events.CursorRowIds("run-1", 2);
    expect(second.next("stderr", 5)).toBe("stderr:run-1:h2:5:0");
    expect(second.next("stderr", 5)).toBe("stderr:run-1:h2:5:1");
    expect(second.next("stderr", 5)).not.toBe(new events.CursorRowIds("run-1").next("stderr", 5));
  });

  test("two drivers of the same run walking the same records issue the same ids; no counter is shared between runs", () => {
    const walk = (run: string) => {
      const ids = new events.CursorRowIds(run);
      return [ids.next("assistant", 3), ids.next("assistant", 3), ids.next("thinking", 3), ids.next("status", 9)];
    };
    expect(walk("run-a").map((s) => s.replace("run-a", "R"))).toEqual(walk("run-b").map((s) => s.replace("run-b", "R")));
    const once = walk("run-a");
    expect(walk("run-a")).toEqual(once);
  });
});

describe("row bodies", () => {
  test("chunk text comes from the string, the text block or the text field, and is empty otherwise", () => {
    expect(events.acpChunkText({ content: "a" })).toBe("a");
    expect(events.acpChunkText({ content: { type: "text", text: "b" } })).toBe("b");
    expect(events.acpChunkText({ text: "c" })).toBe("c");
    expect(events.acpChunkText({ content: { type: "image" } })).toBe("");
  });

  test("the pinned ask and plan rows keep the shapes the UI and detectCursorPlan read", () => {
    const ask = JSON.parse(events.acpAskToolData("c1", "Pick", [{ id: "q" }])) as Record<string, unknown>;
    expect(ask).toEqual({ id: "c1", name: "askQuestionToolCall", input: { askQuestionToolCall: { args: { title: "Pick", questions: [{ id: "q" }] } }, toolCallId: "c1" }, serverSide: false });
    const plan = JSON.parse(events.acpPlanToolData("p1", "Ship", "do it")) as Record<string, unknown>;
    expect(plan).toEqual({ id: "p1", name: "createPlanToolCall", input: { createPlanToolCall: { args: { name: "Ship", plan: "do it" } } }, serverSide: false });
    expect(JSON.parse(events.acpGenericToolData("s1", "Run ls", { command: "ls" }))).toEqual({ id: "s1", name: "Run ls", input: { command: "ls" }, serverSide: false });
    expect(JSON.parse(events.acpToolResultData("s1", { stdout: "x" }, true))).toEqual({ toolUseId: "s1", content: { stdout: "x" }, isError: true });
  });

  test("usage becomes the shared sentinel only when a count is there", () => {
    const status = events.acpUsageStatusData({ stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 4, cachedReadTokens: 1, cachedWriteTokens: 2 } });
    expect(status).not.toBeNull();
    expect(status!.startsWith(FX_USAGE_STATUS_PREFIX)).toBe(true);
    expect(JSON.parse(status!.slice(FX_USAGE_STATUS_PREFIX.length))).toEqual({ turn: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 2 } });
    expect(events.acpUsageStatusData({ stopReason: "end_turn" })).toBeNull();
    expect(events.acpUsageStatusData({ usage: { size: 10, used: 4 } })).toBeNull();
    expect(events.acpUsageStatusData("nope")).toBeNull();
  });
});

describe("the stream-json mapper (the rest of its tests are in cursor-stream-events.test.ts)", () => {
  test("an init event reports the session id", () => {
    const chunks: Array<[string, string]> = [];
    const r = events.mapCursorEvent({ type: "system", subtype: "init", session_id: "sess-1" }, (stream, data) => chunks.push([stream, data]), 0);
    expect(r.sessionId).toBe("sess-1");
    expect(chunks).toHaveLength(0);
  });
});
