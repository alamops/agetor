import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Plus, Search } from "lucide-react";
import { TaskCard } from "@/components/kanban/TaskCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { queuePlaces, TASK_GROUPS } from "@/lib/crews";
import { FIND_SHORTCUT_BLOCKING_LAYERS, isFindShortcut } from "@/lib/find-shortcut";
import { readCollapsed, TASKS_PANEL_COLLAPSED_KEY, writeCollapsed } from "@/lib/panel-collapse";
import { isMacPlatform } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { COLUMNS, type ColumnId, type HarnessLimitState, type HarnessStack, type Task } from "../../../shared/types.ts";
import { PanelEdgeToggle } from "./PanelEdgeToggle";

interface Props {
  /** The open project; null for the tasks without one. */
  crewId: string | null;
  /** Every task of the board, and those its filters leave. */
  tasks: Task[];
  visibleTasks: Task[];
  statusFilter: readonly ColumnId[];
  filtersActive: boolean;
  /** The board's filter bar, with the search box on `searchRef`. */
  renderFilters: (searchRef: React.Ref<HTMLInputElement>) => React.ReactNode;
  /** The New task form of this project; null while none can start in it. */
  renderNewTask: ((close: () => void) => React.ReactNode) | null;
  homeDir: string;
  stacks: HarnessStack[];
  limitStates: HarnessLimitState[];
  selectedTaskId: string | null;
  menuTaskId: string | null;
  onStart: (t: Task) => void;
  onCancel: (t: Task) => void;
  onOpen: (t: Task) => void;
  onOpenAttention: (t: Task) => void;
  onReviewPipeline: (t: Task) => void;
  onMarkDone: (t: Task) => void;
  onContextMenu: (t: Task, pos: { x: number; y: number }) => void;
}

const LABEL = new Map(COLUMNS.map((c) => [c.id, c.label]));
const NONE: ReadonlyMap<string, number> = new Map();

/** Where each project's list was left: opening a pipeline's run view unmounts it. */
const scrollTops = new Map<string | null, number>();

/** The right side of the project screen: its tasks, grouped by status. */
export function ProjectTasks(props: Props) {
  const { crewId, tasks, visibleTasks, statusFilter, filtersActive, renderFilters, renderNewTask, selectedTaskId, menuTaskId } = props;
  const [collapsed, setCollapsed] = useState(() => readCollapsed(TASKS_PANEL_COLLAPSED_KEY));
  const [searching, setSearching] = useState(false);
  const [folded, setFolded] = useState<ReadonlySet<ColumnId>>(() => new Set<ColumnId>(["done"]));
  // Names the project it was opened in, so switching projects closes it.
  const [newTaskIn, setNewTaskIn] = useState<string | null | undefined>(undefined);
  const searchRef = useRef<HTMLInputElement>(null);

  const setPanel = useCallback((next: boolean) => {
    writeCollapsed(TASKS_PANEL_COLLAPSED_KEY, next);
    setCollapsed(next);
  }, []);

  // Cmd/Ctrl+F, as on the board: an open task owns it, and so does any layer above.
  const taskOpen = selectedTaskId !== null;
  useEffect(() => {
    if (taskOpen) return;
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent) => {
      if (!isFindShortcut(e, isMac) || document.querySelector(FIND_SHORTCUT_BLOCKING_LAYERS)) return;
      e.preventDefault();
      setPanel(false);
      setNewTaskIn(undefined);
      setSearching(true);
      requestAnimationFrame(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [taskOpen, setPanel]);

  const total = useMemo(() => tasks.filter((t) => (t.crewId ?? null) === crewId && t.archivedAt == null).length, [tasks, crewId]);
  const shown = useMemo(() => visibleTasks.filter((t) => (t.crewId ?? null) === crewId), [visibleTasks, crewId]);
  const places = useMemo(() => (crewId === null ? NONE : queuePlaces(tasks)), [tasks, crewId]);
  const scroller = useCallback((el: HTMLDivElement | null) => {
    if (el) el.scrollTop = scrollTops.get(crewId) ?? 0;
  }, [crewId]);
  const groups = statusFilter.length === 0 ? TASK_GROUPS : TASK_GROUPS.filter((id) => statusFilter.includes(id));
  const writing = renderNewTask !== null && newTaskIn === crewId;

  return (
    <aside
      data-testid="tasks-panel"
      aria-label="Tasks"
      className={cn("relative flex h-full shrink-0 flex-col border-l border-border/60 bg-card text-card-foreground", collapsed ? "w-11" : "w-[22rem]")}
    >
      <PanelEdgeToggle side="right" collapsed={collapsed} name="tasks panel" onToggle={() => setPanel(!collapsed)} />
      {collapsed ? (
        <button
          type="button"
          onClick={() => setPanel(false)}
          className="mx-auto rounded-md px-1 py-5 text-2xs font-semibold tracking-wide text-muted-foreground transition-colors [writing-mode:vertical-rl] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Tasks
        </button>
      ) : writing ? (
        renderNewTask(() => setNewTaskIn(undefined))
      ) : (
        <>
          <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border/60 px-4">
            <h2 className="flex-1 text-sm font-semibold">Tasks</h2>
            <span data-testid="tasks-count" className="text-xs tabular-nums text-muted-foreground">
              {filtersActive ? `${shown.length} of ${total}` : `${total} ${total === 1 ? "task" : "tasks"}`}
            </span>
            <Button
              size="icon"
              variant={searching || filtersActive ? "secondary" : "ghost"}
              className="size-7"
              aria-label="Search and filter tasks"
              title="Search and filter tasks"
              aria-expanded={searching}
              data-testid="tasks-search-toggle"
              onClick={() => setSearching(!searching)}
            >
              <Search className="size-3.5" />
            </Button>
            {renderNewTask && (
              <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2.5 text-xs" data-testid="tasks-new" onClick={() => setNewTaskIn(crewId)}>
                <Plus className="size-3.5" /> New task
              </Button>
            )}
          </header>
          {searching && renderFilters(searchRef)}
          <div
            ref={scroller}
            onScroll={(e) => scrollTops.set(crewId, e.currentTarget.scrollTop)}
            className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
          >
            {groups.map((id) => {
              // A line reads from its front.
              const list = shown.filter((t) => t.column === id)
                .sort((a, b) => (places.get(a.id) ?? Infinity) - (places.get(b.id) ?? Infinity) || 0);
              const open = list.length > 0 && !folded.has(id);
              return (
                <section key={id} aria-label={LABEL.get(id)} data-testid={`task-group-${id}`} className="space-y-2">
                  <h3>
                    <button
                      type="button"
                      disabled={list.length === 0}
                      aria-expanded={open}
                      onClick={() => setFolded((cur) => {
                        const next = new Set(cur);
                        if (!next.delete(id)) next.add(id);
                        return next;
                      })}
                      className="flex h-7 w-full items-center gap-1.5 rounded-md px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground transition-colors enabled:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90", list.length === 0 && "invisible")} />
                      <span className="flex-1 text-left">{LABEL.get(id)}</span>
                      <Badge variant="outline">{list.length}</Badge>
                    </button>
                  </h3>
                  {open && (
                    <div className="space-y-2">
                      {list.map((t) => (
                        <TaskCard
                          key={t.id}
                          task={t}
                          draggable={false}
                          queuePlace={places.get(t.id) ?? null}
                          homeDir={props.homeDir}
                          stacks={props.stacks}
                          limitStates={props.limitStates}
                          onStart={props.onStart}
                          onCancel={props.onCancel}
                          onOpen={props.onOpen}
                          onOpenAttention={props.onOpenAttention}
                          onReviewPipeline={props.onReviewPipeline}
                          onMarkDone={props.onMarkDone}
                          isOpen={t.id === selectedTaskId}
                          onContextMenu={props.onContextMenu}
                          menuOpen={t.id === menuTaskId}
                        />
                      ))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
    </aside>
  );
}
