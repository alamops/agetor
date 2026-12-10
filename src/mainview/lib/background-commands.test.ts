import { describe, expect, test } from "bun:test";
import {
  BACKGROUND_COMMAND_TEXT_MAX,
  backgroundCommandRows,
  backgroundKindLabel,
  shouldPollBackgroundCommands,
} from "./background-commands.ts";
import type { BackgroundTaskItem } from "./api.ts";

const item = (over: Partial<BackgroundTaskItem> = {}): BackgroundTaskItem => ({
  id: "b1",
  type: "local_bash",
  description: "npm run dev",
  ambient: false,
  ...over,
});

describe("backgroundCommandRows", () => {
  test("a command and a workflow are listed, each with the id its Stop sends", () => {
    const rows = backgroundCommandRows({
      tasks: [item(), item({ id: "w1", type: "local_workflow", description: "release" })],
      wakeups: 0,
    });
    expect(rows.map((r) => [r.id, r.kind, r.text])).toEqual([
      ["b1", "command", "npm run dev"],
      ["w1", "workflow", "release"],
    ]);
    expect(rows[0]!.stopLabel).toBe("Stop command: npm run dev");
    expect(rows[1]!.stopLabel).toBe("Stop workflow: release");
  });

  test("subagents and monitors have tabs of their own and are not listed", () => {
    const rows = backgroundCommandRows({
      tasks: [item({ id: "a", type: "local_agent" }), item({ id: "m", type: "monitor_mcp" }), item({ id: "x", type: "" })],
      wakeups: 0,
    });
    expect(rows).toEqual([]);
  });

  test("an ambient item is not offered: its stop route answers 409", () => {
    expect(backgroundCommandRows({ tasks: [item({ ambient: true })], wakeups: 0 })).toEqual([]);
  });

  test("no host (null) shows nothing", () => {
    expect(backgroundCommandRows(null)).toEqual([]);
  });

  test("a long multi-line command is flattened to one shortened line", () => {
    const [row] = backgroundCommandRows({ tasks: [item({ description: `while true;\n  do sleep 1;\n done ${"x".repeat(400)}` })], wakeups: 0 });
    expect(row!.text.includes("\n")).toBe(false);
    expect(row!.text.length).toBe(BACKGROUND_COMMAND_TEXT_MAX);
    expect(row!.text.endsWith("…")).toBe(true);
  });

  test("an empty description falls back to the kind's name", () => {
    const [row] = backgroundCommandRows({ tasks: [item({ description: "  " })], wakeups: 0 });
    expect(row!.text).toBe("command");
    expect(backgroundKindLabel("workflow")).toBe("Workflow");
  });
});

describe("shouldPollBackgroundCommands", () => {
  const task = { column: "running", runningSubagents: 0, archivedAt: null as number | null };
  test("a Claude task with work in flight is polled", () => {
    expect(shouldPollBackgroundCommands(task, "claude-code")).toBe(true);
    expect(shouldPollBackgroundCommands({ ...task, column: "review", runningSubagents: 2 }, "claude-code")).toBe(true);
  });
  test("an idle, archived or non-Claude task is not", () => {
    expect(shouldPollBackgroundCommands({ ...task, column: "review" }, "claude-code")).toBe(false);
    expect(shouldPollBackgroundCommands({ ...task, archivedAt: 5 }, "claude-code")).toBe(false);
    expect(shouldPollBackgroundCommands(task, "codex")).toBe(false);
  });
});
