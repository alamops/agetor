import { type CSSProperties, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { Plus } from "lucide-react";
import { type CardDrag, TaskCard } from "@/components/kanban/TaskCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  BOARD_KEYBOARD_CODES,
  BOARD_SCREEN_READER_INSTRUCTIONS,
  boardKeyboardCoordinates,
  cancelBoardDrag,
  cancelBoardDragIfGone,
  isBoardCancelInProgress,
  isOutsideCard,
  makeBoardAnnouncements,
  setBoardDragging,
} from "@/lib/board-keyboard";
import { recordBoardDeparture, restoreBoardScroll, saveBoardScroll } from "@/lib/board-scroll";
import { crewTasks, queuePlaces } from "@/lib/crews";
import { useFindTasks } from "@/lib/use-find-tasks";
import { cn } from "@/lib/utils";
import { COLUMNS, type ColumnId, type Task } from "../../../shared/types.ts";
import type { TaskCardWiring } from "./ChatTaskCard";
import { StopAll } from "./StopAll";

export interface ProjectBoardProps extends TaskCardWiring {
  /** The project; null for the tasks without one. */
  crewId: string | null;
  /** Every task, and those the filters leave. */
  tasks: Task[];
  visibleTasks: Task[];
  statusFilter: readonly ColumnId[];
  filtersActive: boolean;
  /** The filter bar, with the search box on `searchRef` and `trailing` at its end. */
  renderFilters: (searchRef: React.Ref<HTMLInputElement>, trailing: React.ReactNode) => React.ReactNode;
  /** A card was dropped on another column. */
  onMove: (task: Task, column: ColumnId) => void;
  /** Null while no task can start here. */
  onNewTask: (() => void) | null;
  /** Say what the empty columns are for. */
  hints: boolean;
}

/** Review and Done need no explanation. */
const HINTS: Partial<Record<ColumnId, string>> = {
  backlog: "Ideas you haven't queued yet",
  ready: "Tasks return here when a run needs another go",
  running: "Agents working right now",
  blocked: "Needs your attention",
};
/** `DndContext`'s id: it names the text that says how to move a card. */
const DND_ID = "board";

/**
 * The board of a project whose orchestrator is off, and of the tasks without a
 * project (docs/architecture/crews.md#the-board): the six statuses side by
 * side, and cards that are dragged between them.
 */
export function ProjectBoard(props: ProjectBoardProps) {
  const { crewId, tasks, visibleTasks, statusFilter, filtersActive, renderFilters, onMove, onNewTask, hints, onOpen, onOpenAttention, onReviewPipeline } = props;
  const searchRef = useRef<HTMLInputElement>(null);
  useFindTasks(props.selectedTaskId === null, useCallback(() => {
    searchRef.current?.focus();
    searchRef.current?.select();
  }, []));

  const scroller = useCallback((el: HTMLDivElement | null) => {
    if (el) restoreBoardScroll(crewId, el);
  }, [crewId]);
  // A pipeline's task opens a page of its own. The board remembers which card that was.
  const leaving = useCallback((open: (t: Task) => void) => (t: Task) => {
    if (t.pipelineId) recordBoardDeparture(t.id);
    open(t);
  }, []);
  const open = useMemo(() => leaving(onOpen), [leaving, onOpen]);
  const openAttention = useMemo(() => leaving(onOpenAttention), [leaving, onOpenAttention]);
  const review = useMemo(() => leaving(onReviewPipeline), [leaving, onReviewPipeline]);

  // A press has to move 6 px, so a click still opens the card. Space picks a
  // card up, the arrows move it, Space drops it (`lib/board-keyboard.ts`).
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { keyboardCodes: BOARD_KEYBOARD_CODES, coordinateGetter: boardKeyboardCoordinates }),
  );
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  // dnd-kit gives the focus back to the card after a keyboard drag. When the
  // drag ended because the user pressed or went somewhere else, it stays there.
  const [restoreFocus, setRestoreFocus] = useState(true);
  const onDragStart = useCallback(() => {
    setBoardDragging(true);
    setRestoreFocus(true);
  }, []);
  const onDragCancel = useCallback(() => {
    setBoardDragging(false);
    setRestoreFocus(!isBoardCancelInProgress());
  }, []);
  const onDragEnd = useCallback((e: DragEndEvent) => {
    setBoardDragging(false);
    const column = e.over?.id as ColumnId | undefined;
    // Read again: the task may have changed while its card was held.
    const task = tasksRef.current.find((t) => t.id === String(e.active.id));
    if (column && task && task.column !== column && task.archivedAt == null) onMove(task, column);
  }, [onMove]);
  // Leaving the screen with a card in the hand ends the drag without a word from dnd-kit.
  useEffect(() => () => setBoardDragging(false), []);
  const accessibility = useMemo(() => ({
    announcements: makeBoardAnnouncements(
      (id) => tasksRef.current.find((t) => t.id === id)?.title ?? "",
      (id) => COLUMNS.find((c) => c.id === id)?.label ?? "",
    ),
    screenReaderInstructions: { draggable: BOARD_SCREEN_READER_INSTRUCTIONS },
    restoreFocus,
  }), [restoreFocus]);

  const shown = crewTasks(visibleTasks, crewId);
  const total = crewTasks(tasks, crewId).filter((t) => t.archivedAt == null).length;
  const places = useMemo(() => queuePlaces(tasks), [tasks]);
  const columns = statusFilter.length === 0 ? COLUMNS : COLUMNS.filter((c) => statusFilter.includes(c.id));
  return (
    <>
      {renderFilters(searchRef, (
        <div className="ml-auto flex shrink-0 items-center gap-3">
          <span data-testid="tasks-count" className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
            {filtersActive ? `${shown.length} of ${total}` : `${total} ${total === 1 ? "task" : "tasks"}`}
          </span>
          {crewId && <StopAll crewId={crewId} tasks={tasks} />}
          {onNewTask && (
            <Button size="sm" variant="outline" data-testid="tasks-new" onClick={onNewTask}>
              <Plus className="size-3.5" /> New task
            </Button>
          )}
        </div>
      ))}
      <div
        ref={scroller}
        data-testid="project-board"
        className="kanban-scroll min-h-0 flex-1 overflow-y-auto overflow-x-scroll"
        onScroll={(e) => saveBoardScroll(crewId, e.currentTarget.scrollLeft, e.currentTarget.scrollTop)}
      >
        <DndContext id={DND_ID} sensors={sensors} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={onDragCancel} accessibility={accessibility}>
          <div className="flex w-max gap-3 p-4">
            {columns.map((c) => (
              <BoardColumn
                key={c.id}
                id={c.id}
                label={c.label}
                tasks={shown.filter((t) => t.column === c.id)}
                places={places}
                hint={hints ? HINTS[c.id] : undefined}
                homeDir={props.homeDir}
                stacks={props.stacks}
                limitStates={props.limitStates}
                selectedTaskId={props.selectedTaskId}
                menuTaskId={props.menuTaskId}
                onStart={props.onStart}
                onCancel={props.onCancel}
                onOpen={open}
                onOpenAttention={openAttention}
                onReviewPipeline={review}
                onMarkDone={props.onMarkDone}
                onContextMenu={props.onContextMenu}
              />
            ))}
          </div>
        </DndContext>
      </div>
    </>
  );
}

interface ColumnProps extends TaskCardWiring {
  id: ColumnId;
  label: string;
  tasks: Task[];
  places: ReadonlyMap<string, number>;
  hint: string | undefined;
}

function BoardColumn({ id, label, tasks, places, hint, selectedTaskId, menuTaskId, ...card }: ColumnProps) {
  const { setNodeRef, isOver } = useDroppable({ id });
  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      data-testid={`board-column-${id}`}
      className={cn("flex w-72 shrink-0 flex-col gap-3 rounded-lg border border-border/40 bg-muted/30 p-3", isOver && "border-primary/60 bg-muted/60")}
    >
      <div className="flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</h2>
        <Badge variant="outline">{tasks.length}</Badge>
      </div>
      <div className="flex flex-col gap-2">
        {tasks.length === 0 && hint && <p className="px-1 text-xs text-muted-foreground">{hint}</p>}
        {tasks.map((t) => (
          <BoardCard key={t.id} task={t} queuePlace={places.get(t.id) ?? null} isOpen={t.id === selectedTaskId} menuOpen={t.id === menuTaskId} {...card} />
        ))}
      </div>
    </section>
  );
}

type BoardCardProps = Omit<React.ComponentProps<typeof TaskCard>, "drag">;

/** A task card that can be held and moved. */
const BoardCard = memo(function BoardCard(props: BoardCardProps) {
  const { task } = props;
  const archived = task.archivedAt != null;
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging: held } = useDraggable({
    id: task.id,
    // An archived card stays where it is until it is unarchived.
    disabled: archived,
  });
  const card = useRef<HTMLDivElement | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => {
    card.current = node;
    setNodeRef(node);
    setActivatorNodeRef(node);
  }, [setNodeRef, setActivatorNodeRef]);

  // dnd-kit listens for keys on the document and ends a keyboard drag only on
  // its own, so a held card would go on taking keys that are typed elsewhere.
  // A press anywhere, or the focus leaving the card, puts it back.
  useEffect(() => {
    if (!held) return;
    const onPress = () => cancelBoardDrag();
    const onFocusOut = (e: FocusEvent) => {
      if (!isOutsideCard(card.current, e.target) && isOutsideCard(card.current, e.relatedTarget)) cancelBoardDrag();
    };
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("focusout", onFocusOut, true);
    return () => {
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("focusout", onFocusOut, true);
    };
  }, [held]);
  // `disabled` doesn't end a drag that has begun.
  useEffect(() => {
    if (held && archived) cancelBoardDrag();
  }, [held, archived]);
  // Nor does the card going away. One that only changed columns is back under
  // the same id, and its drag goes on.
  const heldRef = useRef(false);
  useEffect(() => {
    heldRef.current = held;
  }, [held]);
  const { id } = task;
  useEffect(() => () => {
    if (heldRef.current) queueMicrotask(() => cancelBoardDragIfGone(id));
  }, [id]);

  const style: CSSProperties | undefined = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  const drag: CardDrag = { ref, style, held, listeners, describedBy: attributes["aria-describedby"] };
  return <TaskCard {...props} drag={drag} />;
});
