import { type CSSProperties, memo, useMemo } from "react";
import type { DraggableSyntheticListeners } from "@dnd-kit/core";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { AWAITING_RING_CLASS } from "@/lib/awaiting";
import { AwaitingGlow } from "@/components/ui/awaiting-glow";
import { taskTypeIcon } from "@/lib/task-type-icon";
import { handleCardKeyDown } from "@/lib/board-keyboard";
import { promptPreview } from "@/lib/prompt-preview";
import { taskActionFlags } from "@/lib/task-card-actions";
import { PipelineHat } from "@/components/pipelines/PipelineHat";
import { taskTypeMeta, type HarnessLimitState, type HarnessStack, type Task } from "../../../shared/types.ts";
import { TaskCardActions } from "./TaskCardActions";
import { TaskCardMeta } from "./TaskCardMeta";
import { TaskCardIdentity, TaskCardStatus } from "./TaskCardStatus";

/** What makes a card draggable: `BoardCard` in `projects/ProjectBoard.tsx`. */
export interface CardDrag {
  ref: (node: HTMLDivElement | null) => void;
  style?: CSSProperties;
  held: boolean;
  listeners: DraggableSyntheticListeners;
  /** The id of the text that says how to move it. */
  describedBy: string;
}

/**
 * A task card (layout C1; contract: docs/architecture/task-card.md).
 *
 * Order: pipeline hat (pipeline parents) · title with an inline type icon ·
 * identity line · status row · preview · `repo · branch` · actions. Nothing
 * sits in a fixed-width slot beside variable text, so no long name or badge
 * can push a sibling out of the 233 px content box. `e2e/task-card-bounds.spec.ts`
 * enforces that in every state.
 *
 * The card is a labelled `group`, not a button: it holds buttons, and a button
 * in a button is invalid. Enter on the card opens it. On a board (`drag`) it
 * can also be dragged, and Space picks it up (`lib/board-keyboard.ts`).
 */
interface Props {
  task: Task;
  homeDir: string;
  /** Machine-local stacks: a task that has never failed over has no
   *  `harnessState`, so its badge is derived from the account's membership. */
  stacks?: HarnessStack[];
  /** Account-global cooldowns, so the stack chip can mark a cooling current
   *  account even before the task itself blocks (review nit). */
  limitStates?: HarnessLimitState[];
  onStart: (t: Task) => void;
  /** Stop. Does not confirm: App's `stopFromBoard` asks first for a pipeline
   *  parent, for the card's Stop and the menu's Stop alike. */
  onCancel: (t: Task) => void;
  onOpen: (t: Task) => void;
  /** The amber "waiting on you" button (Answer / Answer (N) / Review). Kept
   *  separate from `onOpen` because the two land differently for a
   *  pipeline parent: the card body and the plain Open button browse the
   *  run view, while this one also opens the step that needs the user
   *  (App.tsx's `openAttention`). For any other task App routes both to the
   *  same `openTask`. */
  onOpenAttention: (t: Task) => void;
  /** A pipeline parent in Review with a pending human gate: open the run
   *  view with the gate focused. Separate from `onOpen` so the card can
   *  offer both Open (browse) and Review (decide). */
  onReviewPipeline: (t: Task) => void;
  onMarkDone: (t: Task) => void;
  /** True when this task is the one currently open in the run panel — App.tsx
   *  passes `task.id === selected?.id`. Suppresses the unread dot while the
   *  user is actively watching the task (messages streamed while open are
   *  marked seen on close, not shown as unread in the meantime). */
  isOpen?: boolean;
  /** Opens the task menu (Diff, Archive, Unarchive, Delete…): right-click or
   *  the menu key on the card, or the card's `⋯` button, which anchors it at
   *  the button. Diff/Archive/Delete are no longer card buttons, so there is
   *  no per-action prop for them. `pos` is where App.tsx's task context menu
   *  should anchor — omitted entirely when the caller doesn't wire it up (no
   *  menu to open). */
  onContextMenu?: (t: Task, pos: { x: number; y: number }) => void;
  /** True while this task's menu is open (App's `menuTaskId`): drives the
   *  `⋯` button's `aria-expanded`, per the ARIA menu-button pattern. */
  menuOpen?: boolean;
  /** Its place in its project's line, from 1. */
  queuePlace?: number | null;
  /** Only on a board. */
  drag?: CardDrag;
}

function TaskCardImpl({ task, homeDir, stacks = [], limitStates = [], onStart, onCancel, onOpen, onOpenAttention, onReviewPipeline, onMarkDone, isOpen, onContextMenu, menuOpen = false, queuePlace = null, drag }: Props) {
  const { archived, awaiting } = taskActionFlags(task);
  const type = taskTypeMeta(task.taskType);
  const TypeIcon = taskTypeIcon(type.icon);
  const preview = useMemo(() => promptPreview(task.prompt), [task.prompt]);

  return (
    <Card
      // The root is also the keyboard activator: dnd-kit starts a drag only
      // when the key's target is that node, so Space on a nested button stays
      // with the button.
      ref={drag?.ref}
      style={drag?.style}
      // The board finds a card by it (`lib/board-scroll.ts`), and so do e2e specs.
      data-task-id={task.id}
      className={cn(
        "relative select-none border-border/60 border-l-4 hover:border-border transition-colors",
        // `[outline-style:solid]`, not Tailwind v3's `outline`: `cn`'s
        // tailwind-merge 3 reads `outline` as a width and drops it beside
        // `outline-2`, which left the browser's own focus ring in place.
        "focus-visible:[outline-style:solid] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        type.borderClass,
        awaiting && AWAITING_RING_CLASS,
        // An archived card stays where it is until it is unarchived.
        drag && !archived ? "cursor-grab" : "cursor-pointer",
        drag?.held && "opacity-50",
        archived && "opacity-60",
      )}
      // `onClick` (open) stays untouched by the addition below — a
      // right-click never opens the panel, only `onContextMenu` fires for it.
      onClick={() => onOpen(task)}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!onContextMenu) return;
        // Keyboard-invoked context menus (Shift+F10 / the menu key) report
        // clientX/Y = 0,0 — anchor those to the card instead of the
        // viewport corner.
        const fromKeyboard = e.clientX === 0 && e.clientY === 0;
        const r = e.currentTarget.getBoundingClientRect();
        onContextMenu(task, fromKeyboard ? { x: r.left, y: r.top } : { x: e.clientX, y: e.clientY });
      }}
      // The card is focusable, so a right-click would otherwise focus it and
      // WebKit scrolls a partially-visible card into view: the list would
      // visibly jump under the freshly-opened menu. Left-click focus is
      // untouched.
      onMouseDown={(e) => {
        if (e.button === 2) e.preventDefault();
      }}
      {...drag?.listeners}
      role="group"
      aria-roledescription={drag && !archived ? "draggable task" : undefined}
      aria-describedby={drag && !archived ? drag.describedBy : undefined}
      tabIndex={0}
      aria-label={archived ? `${task.title} (archived)` : task.title}
      // After the listeners, whose own key handler it calls. A key on a nested
      // button belongs to that button.
      onKeyDown={(e) => {
        // Space would scroll the list.
        if (e.key === " " && e.target === e.currentTarget && (!drag || archived)) e.preventDefault();
        handleCardKeyDown(e, () => onOpen(task), () => drag?.listeners?.onKeyDown?.(e), drag?.held);
      }}
    >
      {task.unread && !isOpen && (
        // Static dot for "has assistant messages you haven't read yet" —
        // deliberately unanimated (the awaiting pulse is the only animated
        // attention state). It sits on the card corner, over the hat on a
        // pipeline card; the -1.5 offsets keep its halo clear of the awaiting
        // ring instead of notching it.
        <span
          data-card-overlay
          className="absolute -right-1.5 -top-1.5 z-10 size-2.5 rounded-full bg-info ring-2 ring-background"
          title="New messages"
          role="img"
          aria-label="New messages"
        />
      )}
      {/* A pipeline task's header is the hat (name, distinct-step progress,
       *  what it is on); the profile is per step, so the identity line below
       *  drops the agent for it. */}
      {task.pipelineRun && <PipelineHat run={task.pipelineRun} />}
      <div className="flex flex-col gap-2 p-3">
        <h3 data-part="title" data-must-not-truncate className="text-sm font-semibold leading-snug text-card-foreground [overflow-wrap:anywhere]">
          <TypeIcon className={cn("mr-1.5 inline-block size-3.5 align-[-2px]", type.iconClass)} role="img" aria-label={type.label} />
          {task.title}
        </h3>
        <TaskCardIdentity task={task} />
        <TaskCardStatus task={task} stacks={stacks} limitStates={limitStates} queuePlace={queuePlace} />
        {preview && (
          <p data-part="preview" className="line-clamp-2 text-xs leading-normal text-muted-foreground">
            {preview}
          </p>
        )}
        <TaskCardMeta task={task} homeDir={homeDir} />
        <TaskCardActions
          task={task}
          menuOpen={menuOpen}
          onStart={onStart}
          onCancel={onCancel}
          onOpen={onOpen}
          onOpenAttention={onOpenAttention}
          onReviewPipeline={onReviewPipeline}
          onMarkDone={onMarkDone}
          onMore={onContextMenu}
        />
      </div>
      {/* The "waiting on you" glow — an opacity-pulsed overlay (see
          `AwaitingGlow` for why it isn't a filter/box-shadow animation). */}
      {awaiting && <AwaitingGlow />}
    </Card>
  );
}

// The default shallow-props comparator is correct here: `task` is a single
// object whose identity App.tsx's `reconcileById` preserves across polls when
// unchanged, and every other prop is either a primitive or a
// `useCallback`-stabilized handler.
export const TaskCard = memo(TaskCardImpl);
