/**
 * Pure rows for the run panel's list of background commands (docs/specs/session-survival.md, "Stop"; docs/plans/
 * agent-host-claude-sdk.md §8: "A command Claude forgot runs for days: it is listed on the task with a Stop button").
 * The source is `GET /tasks/:id/background-tasks`, the host's own list. Subagents and monitors have tabs of their own,
 * so the list holds what has no tab: a background command, and a workflow, which stops as a whole.
 */
import type { BackgroundTaskItem, BackgroundTasksResponse } from "./api.ts";

export type BackgroundCommandKind = "command" | "workflow";

export interface BackgroundCommandRow {
  /** The host's task id: what the stop route takes. */
  id: string;
  kind: BackgroundCommandKind;
  /** What Claude said it runs (a command line or a workflow name), shortened for one row. */
  text: string;
  /** The accessible name of the row's Stop button. */
  stopLabel: string;
}

/** SDK `task_type` values this list shows. */
const KIND_BY_TASK_TYPE: Record<string, BackgroundCommandKind> = {
  local_bash: "command",
  local_workflow: "workflow",
};

export const BACKGROUND_COMMANDS_HEADING = "Background commands";
export const BACKGROUND_COMMAND_TEXT_MAX = 160;

const KIND_LABEL: Record<BackgroundCommandKind, string> = { command: "Command", workflow: "Workflow" };

export function backgroundKindLabel(kind: BackgroundCommandKind): string {
  return KIND_LABEL[kind];
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > BACKGROUND_COMMAND_TEXT_MAX ? `${flat.slice(0, BACKGROUND_COMMAND_TEXT_MAX - 1)}…` : flat;
}

function rowOf(item: BackgroundTaskItem): BackgroundCommandRow | null {
  // An ambient item is Claude's own housekeeping: the stop route refuses it, so it is not offered.
  if (item.ambient) return null;
  const kind = KIND_BY_TASK_TYPE[item.type];
  if (!kind) return null;
  const text = oneLine(item.description) || KIND_LABEL[kind].toLowerCase();
  return { id: item.id, kind, text, stopLabel: `Stop ${KIND_LABEL[kind].toLowerCase()}: ${text}` };
}

/** The rows to show for the host's list; `null` (no host serves the task, or the read failed) shows none. */
export function backgroundCommandRows(res: BackgroundTasksResponse | null): BackgroundCommandRow[] {
  if (!res) return [];
  const rows: BackgroundCommandRow[] = [];
  for (const item of res.tasks) {
    const row = rowOf(item);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Whether the panel asks the host for its list: a Claude task with work in flight. The route answers 409 for a task no
 * host serves, so asking for any other task would only repeat a refusal.
 */
export function shouldPollBackgroundCommands(task: { column: string; runningSubagents?: number; archivedAt: number | null }, kind: string): boolean {
  if (kind !== "claude-code" || task.archivedAt != null) return false;
  return task.column === "running" || (task.runningSubagents ?? 0) > 0;
}
