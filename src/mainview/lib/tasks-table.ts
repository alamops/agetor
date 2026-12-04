/**
 * The Tasks page's table (docs/architecture/home-page.md): which rows show and
 * in what order. Pure, so the page stays a thin renderer.
 */
import { isHiddenFromWorkViews } from "../../shared/home-chat.ts";
import { COLUMNS, type ColumnId, type Task } from "../../shared/types.ts";
import { taskSearchText } from "./multi-repo-ui.ts";

export type TasksSortKey = "updated" | "title" | "status" | "created";
export type TasksSortDir = "asc" | "desc";

export interface TasksTableQuery {
  text: string;
  /** Empty means every status. */
  statuses: readonly ColumnId[];
  showArchived: boolean;
  sort: TasksSortKey;
  dir: TasksSortDir;
}

export const DEFAULT_TASKS_QUERY: TasksTableQuery = {
  text: "",
  statuses: [],
  showArchived: false,
  sort: "updated",
  dir: "desc",
};

const STATUS_ORDER = new Map(COLUMNS.map((c, i) => [c.id, i]));

/** The rows the table shows: work tasks only (no hidden pipeline steps or
 *  helpers, no Home chats), filtered and sorted. Ties break on id so the
 *  order is stable across polls. */
export function tasksTableRows<T extends Task>(tasks: readonly T[], q: TasksTableQuery): T[] {
  const needle = q.text.trim().toLowerCase();
  const rows = tasks.filter((t) => {
    if (isHiddenFromWorkViews(t)) return false;
    if (!q.showArchived && t.archivedAt != null) return false;
    if (q.statuses.length > 0 && !q.statuses.includes(t.column)) return false;
    if (needle && !taskSearchText(t).includes(needle)) return false;
    return true;
  });
  const sign = q.dir === "asc" ? 1 : -1;
  return rows.sort((a, b) => {
    let c = 0;
    switch (q.sort) {
      case "title":
        c = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        break;
      case "status":
        c = (STATUS_ORDER.get(a.column) ?? 99) - (STATUS_ORDER.get(b.column) ?? 99);
        break;
      case "created":
        c = a.createdAt - b.createdAt;
        break;
      case "updated":
        c = a.updatedAt - b.updatedAt;
        break;
    }
    return c * sign || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
}

/** Clicking a header: the same column flips direction, a new column starts
 *  descending for dates and ascending for text. */
export function nextSort(q: TasksTableQuery, key: TasksSortKey): Pick<TasksTableQuery, "sort" | "dir"> {
  if (q.sort === key) return { sort: key, dir: q.dir === "asc" ? "desc" : "asc" };
  return { sort: key, dir: key === "updated" || key === "created" ? "desc" : "asc" };
}

export function statusLabel(column: ColumnId): string {
  return COLUMNS.find((c) => c.id === column)?.label ?? column;
}

/** The folder name a row shows as its project: a multi-repository task's
 *  repository names joined, else the workdir's last segment. */
export function projectLabel(t: Pick<Task, "workdir" | "repositories" | "multiRepo">): string {
  if (t.multiRepo && t.repositories && t.repositories.length > 0) {
    return t.repositories.map((r) => r.name).join(", ");
  }
  const parts = t.workdir.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? t.workdir;
}

/** "just now", "5m ago", "3h ago", "2d ago", then a short date. */
export function relativeTime(ms: number, now: number): string {
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
