import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { SearchInput } from "@/components/ui/search-input";
import { AgentColorDot } from "@/components/ui/agent-color";
import { Switch } from "@/components/ui/switch";
import {
  DEFAULT_TASKS_QUERY,
  nextSort,
  projectLabel,
  relativeTime,
  statusLabel,
  tasksTableRows,
  type TasksSortKey,
  type TasksTableQuery,
} from "@/lib/tasks-table";
import { COLUMNS, type ColumnId, type Harness, type Task } from "../../../shared/types.ts";

const STATUS_TONE: Record<ColumnId, string> = {
  backlog: "bg-muted text-muted-foreground",
  ready: "bg-info/10 text-info",
  running: "bg-success/10 text-success",
  blocked: "bg-warning/10 text-warning",
  review: "bg-info/10 text-info",
  done: "bg-muted text-muted-foreground",
};

/**
 * The Tasks page (docs/architecture/home-page.md): every work task as a
 * searchable, sortable table. Home chats and hidden pipeline steps are left
 * out (`tasksTableRows`). A row opens the task's run panel, as a board card
 * does.
 */
export function TasksPage({
  tasks,
  harnesses,
  selectedId,
  onOpenTask,
}: {
  tasks: readonly Task[];
  harnesses: readonly Harness[];
  selectedId: string | null;
  onOpenTask: (task: Task) => void;
}) {
  const [query, setQuery] = useState<TasksTableQuery>(DEFAULT_TASKS_QUERY);
  const rows = useMemo(() => tasksTableRows(tasks, query), [tasks, query]);
  // "5m ago" ticks without a task change.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const harnessLabel = useMemo(() => new Map(harnesses.map((h) => [h.id, h.label])), [harnesses]);

  const toggleStatus = (id: ColumnId) =>
    setQuery((q) => ({
      ...q,
      statuses: q.statuses.includes(id) ? q.statuses.filter((s) => s !== id) : [...q.statuses, id],
    }));

  const header = (key: TasksSortKey, label: string, className?: string) => {
    const active = query.sort === key;
    const Arrow = query.dir === "asc" ? ArrowUp : ArrowDown;
    return (
      <th
        scope="col"
        aria-sort={active ? (query.dir === "asc" ? "ascending" : "descending") : "none"}
        className={cn("px-3 py-2 text-left font-medium", className)}
      >
        <button
          type="button"
          onClick={() => setQuery((q) => ({ ...q, ...nextSort(q, key) }))}
          className="inline-flex items-center gap-1 hover:text-foreground"
        >
          {label}
          {active && <Arrow className="size-3" aria-hidden />}
        </button>
      </th>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="tasks-page">
      <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-4 py-3">
        <h2 className="mr-2 text-base font-semibold">Tasks</h2>
        <SearchInput
          value={query.text}
          onValueChange={(text) => setQuery((q) => ({ ...q, text }))}
          placeholder="Search title, prompt, folder, branch"
          aria-label="Search tasks"
          testId="tasks-search"
          wrapperClassName="w-72"
        />
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by status">
          {COLUMNS.map((c) => {
            const on = query.statuses.includes(c.id);
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggleStatus(c.id)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                  on ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {c.label}
              </button>
            );
          })}
        </div>
        <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            checked={query.showArchived}
            onCheckedChange={(showArchived) => setQuery((q) => ({ ...q, showArchived }))}
            aria-label="Show archived tasks"
          />
          Show archived
        </label>
        <span className="text-xs text-muted-foreground" data-testid="tasks-count">
          {rows.length} {rows.length === 1 ? "task" : "tasks"}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {tasks.length === 0 ? "No tasks yet. Create one from Home or Kanban." : "No tasks match these filters."}
          </p>
        ) : (
          <table className="w-full border-collapse text-sm">
            <thead className="sticky top-0 z-10 bg-background text-xs text-muted-foreground">
              <tr className="border-b border-border/60">
                {header("title", "Title", "w-[40%]")}
                {header("status", "Status")}
                <th scope="col" className="px-3 py-2 text-left font-medium">Agent</th>
                <th scope="col" className="px-3 py-2 text-left font-medium">Project</th>
                {header("updated", "Updated")}
                {header("created", "Created")}
              </tr>
            </thead>
            <tbody>
              {rows.map((t) => (
                <tr
                  key={t.id}
                  data-testid="tasks-row"
                  data-task-id={t.id}
                  aria-selected={selectedId === t.id}
                  tabIndex={0}
                  onClick={() => onOpenTask(t)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpenTask(t);
                    }
                  }}
                  className={cn(
                    "cursor-pointer border-b border-border/40 outline-none hover:bg-accent/50 focus-visible:bg-accent/60",
                    selectedId === t.id && "bg-accent/60",
                    t.archivedAt != null && "opacity-60",
                  )}
                >
                  <td className="max-w-0 px-3 py-2">
                    <div className="truncate font-medium" title={t.title}>{t.title}</div>
                    <div className="truncate text-xs text-muted-foreground" title={t.prompt}>{t.prompt}</div>
                  </td>
                  <td className="px-3 py-2">
                    <span className={cn("rounded px-2 py-0.5 text-xs", STATUS_TONE[t.column])}>{statusLabel(t.column)}</span>
                  </td>
                  <td className="truncate px-3 py-2 text-xs text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      {t.agentProfile && <AgentColorDot profile={t.agentProfile} />}
                      <span className="truncate">{t.agentProfile?.name ?? harnessLabel.get(t.agent) ?? t.agent}</span>
                    </span>
                  </td>
                  <td className="truncate px-3 py-2 text-xs text-muted-foreground" title={t.workdir}>{projectLabel(t)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">{relativeTime(t.updatedAt, now)}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">{relativeTime(t.createdAt, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
