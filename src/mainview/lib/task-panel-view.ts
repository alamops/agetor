/**
 * Pure view helpers for the task panel's header, tabs and Changes tab
 * (docs/architecture/run-panel.md, "Layout"). No DOM and no React, so the rules
 * are unit-tested in `task-panel-view.test.ts`.
 */
import { escapeCapped } from "../../shared/terminal-text.ts";
import type { ColumnId, DiffFile, RunStatus, TaskGitStatus } from "../../shared/types.ts";

/** What the header's status pill says. */
export type TaskPanelStatusKind =
  | "archived"
  | "waiting"
  | "queued"
  | "running"
  | "blocked"
  | "failed"
  | "stopped"
  | "review"
  | "done"
  | "ready"
  | "backlog";

export type TaskPanelTone = "info" | "warning" | "success" | "danger" | "muted";

export interface TaskPanelStatus {
  kind: TaskPanelStatusKind;
  label: string;
  tone: TaskPanelTone;
  /** Epoch ms the live run started, so the header can tick an elapsed time.
   *  Set only for `running`. */
  since: number | null;
}

export interface TaskPanelStatusInput {
  column: ColumnId;
  archived: boolean;
  /** Cards (question, permission, plan) open on the task. */
  pendingInteractions: number;
  /** A live turn the user can Stop. */
  canControl: boolean;
  /** It waits for a free place in its project. */
  queued?: boolean;
  /** The newest run, if any. */
  latestRun: { status: RunStatus; startedAt: number } | null;
}

/**
 * One status for the whole task, in the order a person needs it: an archived
 * task is archived whatever its last run did, a card waiting on the person
 * beats "running" (the turn is parked on them), and a failed last run is said
 * out loud only while the task sits back in Ready (a later move to Review or
 * Done means the person has moved on).
 */
export function taskPanelStatus(input: TaskPanelStatusInput): TaskPanelStatus {
  const { column, archived, pendingInteractions, canControl, latestRun, queued } = input;
  if (archived) return { kind: "archived", label: "Archived", tone: "muted", since: null };
  if (pendingInteractions > 0) {
    return { kind: "waiting", label: "Waiting for you", tone: "warning", since: null };
  }
  if (canControl || column === "running") {
    const since = latestRun?.status === "running" ? latestRun.startedAt : null;
    return { kind: "running", label: "Running", tone: "info", since };
  }
  if (queued) return { kind: "queued", label: "Waiting in line", tone: "muted", since: null };
  if (column === "blocked") return { kind: "blocked", label: "Blocked", tone: "warning", since: null };
  if (column === "review") return { kind: "review", label: "Ready for review", tone: "success", since: null };
  if (column === "done") return { kind: "done", label: "Done", tone: "success", since: null };
  if (latestRun?.status === "failed" || latestRun?.status === "orphaned") {
    return { kind: "failed", label: "Last run failed", tone: "danger", since: null };
  }
  if (latestRun?.status === "cancelled") {
    return { kind: "stopped", label: "Stopped", tone: "muted", since: null };
  }
  if (column === "backlog") return { kind: "backlog", label: latestRun ? "Backlog" : "Not started", tone: "muted", since: null };
  return { kind: "ready", label: latestRun ? "Ready" : "Ready to run", tone: "muted", since: null };
}

/** `3m 12s`, `1h 04m`, `45s`. Negative or non-finite input reads `0s`. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

/** The panel's tabs, in display order. */
export const TASK_PANEL_TABS = ["conversation", "changes", "tests", "terminal", "runs", "details"] as const;
export type TaskPanelTab = (typeof TASK_PANEL_TABS)[number];

export const TASK_PANEL_TAB_LABEL: Record<TaskPanelTab, string> = {
  conversation: "Conversation",
  changes: "Changes",
  tests: "Tests",
  terminal: "Terminal",
  runs: "Runs",
  details: "Details",
};

/** The ones a task has: Tests only where its project has end-to-end tests. */
export const taskPanelTabs = (hasTests: boolean): readonly TaskPanelTab[] => TASK_PANEL_TABS.filter((t) => hasTests || t !== "tests");

/** The tab after (`+1`) or before (`-1`) `tab`, wrapping, for arrow-key moves
 *  in the tab list. */
export function stepTaskPanelTab(tabs: readonly TaskPanelTab[], tab: TaskPanelTab, delta: 1 | -1): TaskPanelTab {
  const n = tabs.length;
  return tabs[(tabs.indexOf(tab) + delta + n) % n]!;
}

export interface DiffTotals {
  files: number;
  additions: number;
  deletions: number;
}

export function diffTotals(files: readonly Pick<DiffFile, "additions" | "deletions">[]): DiffTotals {
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { files: files.length, additions, deletions };
}

/**
 * One plain line per fact about the task's checkout, for the Changes tab:
 * uncommitted work, unpushed commits, and whether the branch is on the remote.
 * Empty when the checkout can't be read.
 */
export function gitStateLines(status: Pick<TaskGitStatus, "ignored" | "hasChanges" | "ahead" | "hasUpstream" | "remoteSynced"> | null): string[] {
  if (!status || status.ignored) return [];
  const lines: string[] = [];
  lines.push(status.hasChanges ? "Uncommitted changes in the working folder" : "No uncommitted changes");
  if (status.ahead > 0) {
    lines.push(`${status.ahead} commit${status.ahead === 1 ? "" : "s"} not pushed yet`);
  }
  if (!status.hasUpstream) lines.push("Branch not pushed to the remote");
  else if (status.remoteSynced) lines.push("No local commits left to push");
  return lines;
}

/** What a pending card asks of the person, for the "Waiting for you" bar. */
export function interactionAsk(
  items: readonly ({ kind: "ask_questions"; source?: string } | { kind: "tmux_prompt"; paneText: string } | { kind: "fx_permission" })[],
  isPlanPrompt: (paneText: string) => boolean,
): string {
  if (items.length === 0) return "";
  // Nothing waits for one of these, so it isn't "waiting on" anybody.
  if (items.every((it) => it.kind === "ask_questions" && it.source === "crew")) {
    return items.length > 1 ? `The orchestrator asked you ${items.length} questions` : "The orchestrator asked you something";
  }
  if (items.length > 1) return `The agent is waiting on ${items.length} answers from you`;
  const it = items[0]!;
  switch (it.kind) {
    case "ask_questions":
      return "The agent asked you a question";
    case "fx_permission":
      return "The agent needs your permission to continue";
    case "tmux_prompt":
      return isPlanPrompt(it.paneText) ? "The agent wrote a plan for you to approve" : "The agent needs your answer to continue";
  }
}

/** What the MCP servers ask between turns, for the same bar: those requests
 *  have no card. A server's name is the server's own text, so it is escaped. */
export function extensionAsk(servers: readonly string[]): string {
  if (servers.length === 0) return "";
  if (servers.length > 1) return `MCP servers are waiting on ${servers.length} answers from you`;
  return `The MCP server “${escapeCapped(servers[0]!, 60)}” is waiting on your answer`;
}
