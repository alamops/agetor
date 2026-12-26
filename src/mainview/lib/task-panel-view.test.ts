import { describe, expect, test } from "bun:test";
import {
  diffTotals,
  formatElapsed,
  gitStateLines,
  extensionAsk,
  interactionAsk,
  stepTaskPanelTab,
  taskPanelTabs,
  taskPanelStatus,
  type TaskPanelStatusInput,
} from "./task-panel-view.ts";

const base: TaskPanelStatusInput = {
  column: "ready",
  archived: false,
  pendingInteractions: 0,
  canControl: false,
  latestRun: null,
};

describe("taskPanelStatus", () => {
  test("archived wins over everything", () => {
    expect(taskPanelStatus({ ...base, archived: true, pendingInteractions: 2, canControl: true }).kind).toBe("archived");
  });

  test("a pending card reads as waiting, even mid-run", () => {
    const s = taskPanelStatus({ ...base, column: "running", canControl: true, pendingInteractions: 1 });
    expect(s).toMatchObject({ kind: "waiting", label: "Waiting for you", tone: "warning" });
  });

  test("a live run is running, with its start time", () => {
    const s = taskPanelStatus({ ...base, column: "running", canControl: true, latestRun: { status: "running", startedAt: 1000 } });
    expect(s).toMatchObject({ kind: "running", since: 1000 });
  });

  test("running column held for background work has no start time", () => {
    const s = taskPanelStatus({ ...base, column: "running", latestRun: { status: "succeeded", startedAt: 1000 } });
    expect(s).toMatchObject({ kind: "running", since: null });
  });

  test("review and done columns", () => {
    expect(taskPanelStatus({ ...base, column: "review", latestRun: { status: "succeeded", startedAt: 1 } }).label).toBe("Ready for review");
    expect(taskPanelStatus({ ...base, column: "done", latestRun: { status: "failed", startedAt: 1 } }).kind).toBe("done");
  });

  test("a failed or orphaned last run in Ready says so", () => {
    expect(taskPanelStatus({ ...base, latestRun: { status: "failed", startedAt: 1 } }).kind).toBe("failed");
    expect(taskPanelStatus({ ...base, latestRun: { status: "orphaned", startedAt: 1 } }).tone).toBe("danger");
    expect(taskPanelStatus({ ...base, latestRun: { status: "cancelled", startedAt: 1 } }).kind).toBe("stopped");
  });

  test("never-run tasks", () => {
    expect(taskPanelStatus({ ...base, column: "backlog" }).label).toBe("Not started");
    expect(taskPanelStatus(base).label).toBe("Ready to run");
    expect(taskPanelStatus({ ...base, latestRun: { status: "succeeded", startedAt: 1 } }).label).toBe("Ready");
  });
});

describe("formatElapsed", () => {
  test("seconds, minutes, hours", () => {
    expect(formatElapsed(45_000)).toBe("45s");
    expect(formatElapsed(192_000)).toBe("3m 12s");
    expect(formatElapsed(3_840_000)).toBe("1h 04m");
  });
  test("bad input reads 0s", () => {
    expect(formatElapsed(-5)).toBe("0s");
    expect(formatElapsed(Number.NaN)).toBe("0s");
  });
});

describe("stepTaskPanelTab", () => {
  test("wraps both ways", () => {
    expect(stepTaskPanelTab(taskPanelTabs(false), "conversation", 1)).toBe("changes");
    expect(stepTaskPanelTab(taskPanelTabs(false), "conversation", -1)).toBe("details");
    expect(stepTaskPanelTab(taskPanelTabs(false), "details", 1)).toBe("conversation");
  });
});

describe("diffTotals", () => {
  test("sums lines and counts files", () => {
    expect(diffTotals([{ additions: 3, deletions: 1 }, { additions: 0, deletions: 4 }])).toEqual({ files: 2, additions: 3, deletions: 5 });
    expect(diffTotals([])).toEqual({ files: 0, additions: 0, deletions: 0 });
  });
});

describe("gitStateLines", () => {
  const s = { ignored: false, hasChanges: false, ahead: 0, hasUpstream: false, remoteSynced: false };
  test("unreadable checkout says nothing", () => {
    expect(gitStateLines(null)).toEqual([]);
    expect(gitStateLines({ ...s, ignored: true, hasChanges: true })).toEqual([]);
  });
  test("dirty, unpushed and local-only", () => {
    expect(gitStateLines({ ...s, hasChanges: true, ahead: 2 })).toEqual([
      "Uncommitted changes in the working folder",
      "2 commits not pushed yet",
      "Branch not pushed to the remote",
    ]);
  });
  test("clean and synced", () => {
    expect(gitStateLines({ ...s, hasUpstream: true, remoteSynced: true })).toEqual([
      "No uncommitted changes",
      "No local commits left to push",
    ]);
  });
});

describe("interactionAsk", () => {
  const isPlan = (t: string) => /plan/.test(t);
  test("names the one card", () => {
    expect(interactionAsk([{ kind: "ask_questions" }], isPlan)).toBe("The agent asked you a question");
    expect(interactionAsk([{ kind: "fx_permission" }], isPlan)).toBe("The agent needs your permission to continue");
    expect(interactionAsk([{ kind: "tmux_prompt", paneText: "a plan" }], isPlan)).toBe("The agent wrote a plan for you to approve");
    expect(interactionAsk([{ kind: "tmux_prompt", paneText: "trust?" }], isPlan)).toBe("The agent needs your answer to continue");
  });
  test("counts several", () => {
    expect(interactionAsk([{ kind: "ask_questions" }, { kind: "fx_permission" }], isPlan)).toBe("The agent is waiting on 2 answers from you");
    expect(interactionAsk([], isPlan)).toBe("");
  });
  test("an orchestrator's questions hold nothing up, so it says who asked and no more", () => {
    const ask = { kind: "ask_questions", source: "crew" } as const;
    expect(interactionAsk([ask], isPlan)).toBe("The orchestrator asked you something");
    expect(interactionAsk([ask, ask], isPlan)).toBe("The orchestrator asked you 2 questions");
    expect(interactionAsk([ask, { kind: "tmux_prompt", paneText: "trust?" }], isPlan)).toBe("The agent is waiting on 2 answers from you");
  });
});

describe("extensionAsk", () => {
  test("names the one server, with its name escaped and capped", () => {
    expect(extensionAsk(["crm"])).toBe("The MCP server “crm” is waiting on your answer");
    expect(extensionAsk(["crm\u001b[2J"])).toBe("The MCP server “crm\\u001b[2J” is waiting on your answer");
    expect(extensionAsk(["x".repeat(200)])).toBe(`The MCP server “${"x".repeat(59)}…” is waiting on your answer`);
  });
  test("counts several, and says nothing for none", () => {
    expect(extensionAsk(["crm", "shop"])).toBe("MCP servers are waiting on 2 answers from you");
    expect(extensionAsk([])).toBe("");
  });
});
