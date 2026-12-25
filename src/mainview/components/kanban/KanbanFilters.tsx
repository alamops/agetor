import { Cpu, Folder, Search, Shapes, Tag } from "lucide-react";
import { AgentIcon } from "@/components/kanban/AgentIcon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MultiSearchSelect } from "@/components/ui/multi-search-select";
import { Select } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { IDENTIFIER_INPUT_PROPS } from "@/lib/identifier-input";
import { taskTypeIcon } from "@/lib/task-type-icon";
import { COLUMNS, TASK_TYPES, type ColumnId, type Harness, type Project, type TaskType } from "../../../shared/types.ts";

export type ArchivedView = "active" | "all" | "archived";

interface Props {
  textQuery: string;
  onTextQueryChange: (v: string) => void;
  repoFilter: string[];
  onRepoFilterChange: (v: string[]) => void;
  statusFilter: ColumnId[];
  onStatusFilterChange: (v: ColumnId[]) => void;
  archivedView: ArchivedView;
  onArchivedViewChange: (v: ArchivedView) => void;
  harnessFilter: string[];
  onHarnessFilterChange: (v: string[]) => void;
  typeFilter: TaskType[];
  onTypeFilterChange: (v: TaskType[]) => void;
  projects: Project[];
  harnesses: Harness[];
  /** Distinct harness ids referenced by any current task. Used to surface
   *  orphan ids (referenced by tasks but no longer registered) as filter
   *  options, so users can still narrow to historical runs of a removed
   *  harness. */
  taskAgentIds: string[];
  /** Attaches directly to the free-text search `<Input>` — the Tasks panel's
   *  Cmd/Ctrl+F handler focuses (and selects) the box through it. */
  searchInputRef?: React.Ref<HTMLInputElement>;
  /** On a board: one row that wraps, with this at its end. Without it, the grid of the Tasks panel. */
  trailing?: React.ReactNode;
}

const basename = (p: string) => {
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
};

export function KanbanFilters({
  textQuery,
  onTextQueryChange,
  repoFilter,
  onRepoFilterChange,
  statusFilter,
  onStatusFilterChange,
  archivedView,
  onArchivedViewChange,
  harnessFilter,
  onHarnessFilterChange,
  typeFilter,
  onTypeFilterChange,
  projects,
  harnesses,
  taskAgentIds,
  searchInputRef,
  trailing,
}: Props) {
  const repoItems = projects.map((p) => ({
    value: p.path,
    label: p.name || basename(p.path) || p.path,
    hint: p.path,
  }));
  const statusItems = COLUMNS.map((c) => ({ value: c.id, label: c.label } as const));
  // Order: enabled harnesses first, then disabled (marked with a hint), then
  // orphan ids referenced by tasks but no longer registered as a harness — so
  // historical runs of a removed harness stay filterable.
  const known = new Set(harnesses.map((h) => h.id));
  const enabledItems = harnesses.filter((h) => h.enabled).map((h) => ({
    value: h.id,
    label: h.label,
    icon: <AgentIcon kind={h.kind} className="size-3.5" />,
  }));
  const disabledItems = harnesses.filter((h) => !h.enabled).map((h) => ({
    value: h.id,
    label: h.label,
    hint: "disabled",
    icon: <AgentIcon kind={h.kind} className="size-3.5" />,
  }));
  const orphanItems = taskAgentIds
    .filter((id) => !known.has(id))
    .map((id) => ({ value: id, label: id, hint: "removed" }));
  const harnessItems = [...enabledItems, ...disabledItems, ...orphanItems];
  const typeItems = TASK_TYPES.map((t) => {
    const Icon = taskTypeIcon(t.icon);
    return {
      value: t.id,
      label: t.label,
      icon: <Icon className={cn("size-3.5", t.iconClass)} />,
    };
  });
  const bar = trailing !== undefined;
  const anyActive =
    textQuery !== ""
    || repoFilter.length > 0
    || statusFilter.length > 0
    || archivedView !== "active"
    || harnessFilter.length > 0
    || typeFilter.length > 0;

  return (
    <div
      className={cn(
        "min-w-0 shrink-0 items-center gap-2 border-b border-border/60 px-4 py-2",
        // Every control may shrink to the row, so a narrow window or large text wraps them and never widens the page.
        bar ? "flex flex-wrap [&>*]:max-w-full" : "grid grid-cols-2 [&>*]:w-full [&>*]:min-w-0",
      )}
    >
      <MultiSearchSelect
        values={harnessFilter}
        onChange={onHarnessFilterChange}
        items={harnessItems}
        emptyLabel="All harnesses"
        placeholder="Search harnesses…"
        leadingIcon={<Cpu className="size-3.5" />}
        className={bar ? "w-40" : undefined}
      />
      <div className={cn("relative", bar ? "min-w-[min(10rem,100%)] max-w-md flex-1" : "-order-1 col-span-2")}>
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          {...IDENTIFIER_INPUT_PROPS}
          ref={searchInputRef}
          value={textQuery}
          onChange={(e) => onTextQueryChange(e.target.value)}
          placeholder="Search title, prompt, workdir, branch…"
          aria-label="Search tasks"
          className="pl-8"
          dictate="search"
          // Escape here blurs the box (below): a recording in another field yields that key to it (lib/dictation/escape-layer.ts, R6-M1).
          data-escape-self=""
          onKeyDown={(e) => {
            // Owner decision: Escape leaves the field but keeps the query
            // (no clear) — just blur so focus leaves the field.
            // `preventDefault` only, no `stopPropagation`: document-level
            // Escape listeners in this app coordinate through DOM markers
            // (see the comment block in RunPanel.tsx ~line 381-392), and
            // `ui/dialog.tsx` already honors `defaultPrevented`.
            if (e.key !== "Escape") return;
            // A dismissable layer above the panel — any dialog (modal or
            // not, e.g. the Harnesses panel), an open popover, or the floating quote pill — owns this
            // Escape first: the box yields WITHOUT `preventDefault` so that
            // layer's own listener closes it, and the NEXT Escape blurs the
            // box. Without this bail, a chord that focused the box while
            // such a layer was open would blur the box AND close the layer
            // on one keypress.
            if (document.querySelector('[role="dialog"], [data-popover-open], [data-quote-open]')) return;
            e.preventDefault();
            e.currentTarget.blur();
          }}
        />
      </div>
      <MultiSearchSelect
        values={repoFilter}
        onChange={onRepoFilterChange}
        items={repoItems}
        emptyLabel="All repos"
        placeholder="Search repos and folders…"
        leadingIcon={<Folder className="size-3.5" />}
        className={bar ? "w-40" : undefined}
      />
      <MultiSearchSelect
        values={statusFilter}
        onChange={onStatusFilterChange}
        items={statusItems}
        emptyLabel="All statuses"
        placeholder="Search statuses…"
        leadingIcon={<Tag className="size-3.5" />}
        className={bar ? "w-40" : undefined}
      />
      <MultiSearchSelect
        values={typeFilter}
        onChange={onTypeFilterChange}
        items={typeItems}
        emptyLabel="All types"
        placeholder="Search types…"
        leadingIcon={<Shapes className="size-3.5" />}
        className={bar ? "w-36" : undefined}
      />
      <div className={bar ? "w-32" : undefined}>
        <Select
          value={archivedView}
          onChange={(e) => onArchivedViewChange(e.target.value as ArchivedView)}
          title="Filter by archive state"
        >
          <option value="active">Active only</option>
          <option value="all">All</option>
          <option value="archived">Archived only</option>
        </Select>
      </div>
      {anyActive && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            onTextQueryChange("");
            onRepoFilterChange([]);
            onStatusFilterChange([]);
            onArchivedViewChange("active");
            onHarnessFilterChange([]);
            onTypeFilterChange([]);
          }}
        >
          Clear
        </Button>
      )}
      {trailing}
    </div>
  );
}
