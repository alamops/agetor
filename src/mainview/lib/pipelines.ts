/**
 * Webview-side helpers for {@link Pipeline}s: a module-cached list hook
 * mirroring `useAgentProfiles` (`src/mainview/lib/agent-profiles.ts`), plus
 * pure functions that turn a {@link PipelineRunState} into per-node/per-edge
 * visual states for the canvas editor and the run view, and React Flow
 * node/edge conversion + dagre auto-layout. Kept free of any component
 * imports so `pipelines.test.ts` can exercise every pure function with no
 * DOM. See `docs/plans/pipelines.md` §3 (D6/D12) for the design this
 * supports.
 */
import { useCallback, useEffect, useState } from "react";
import dagre from "@dagrejs/dagre";
import type { Edge, Node } from "@xyflow/react";
import { api } from "./api";
import { awaitingLabel } from "./awaiting";
import { stepNameById } from "../../shared/pipeline.ts";
import type {
  DelegationHelper,
  Pipeline,
  PipelineEdge,
  PipelineGraph,
  PipelineActiveStep,
  PipelineRunState,
  PipelineStep,
  PipelineStepRecord,
  Task,
} from "../../shared/types.ts";

// ---------------------------------------------------------------------------
// usePipelines — module-cached list, modelled on useAgentProfiles.
// ---------------------------------------------------------------------------

let cache: Pipeline[] | null = null;
let inFlight: Promise<Pipeline[]> | null = null;
let lastError: string | null = null;
let loaded = false;
const subscribers = new Set<() => void>();

function notify(): void {
  for (const fn of subscribers) fn();
}

// Each fetch takes a number; only the newest one may publish, so an older
// response that lands last can't replace a newer list.
let fetchSeq = 0;

async function fetchPipelines(): Promise<void> {
  const seq = ++fetchSeq;
  const promise = api.listPipelines();
  inFlight = promise;
  try {
    const pipelines = await promise;
    if (seq !== fetchSeq) return;
    cache = pipelines;
    lastError = null;
    loaded = true;
  } catch (err) {
    if (seq !== fetchSeq) return;
    lastError = err instanceof Error ? err.message : String(err);
  } finally {
    if (inFlight === promise) inFlight = null;
    notify();
  }
}

/**
 * Module-cached `Pipeline[]` list — same cache/refresh semantics as
 * `useAgentProfiles`: the first mount (across the whole app) triggers the
 * fetch, every later mount reads the already-resolved cache instantly, and
 * `refresh()` refetches and re-renders every subscribed component. A failed
 * fetch leaves the previous `cache` in place (stale-but-known) and only
 * sets `error`; `loaded` stays `true` once any fetch has ever succeeded.
 *
 * `opts.enabled: false` (default `true`) skips fetching entirely and always
 * reports an empty, non-loading, error-free, not-`loaded` result.
 */
export function usePipelines(opts?: { enabled?: boolean }): {
  pipelines: Pipeline[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
} {
  const enabled = opts?.enabled ?? true;
  const [, bump] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const listener = () => bump((n) => n + 1);
    subscribers.add(listener);
    if (cache === null && inFlight === null) void fetchPipelines();
    return () => {
      subscribers.delete(listener);
    };
  }, [enabled]);

  const refresh = useCallback(() => fetchPipelines(), []);

  if (!enabled) {
    return { pipelines: [], loading: false, loaded: false, error: null, refresh };
  }
  return {
    pipelines: cache ?? [],
    loading: cache === null && lastError === null,
    loaded,
    error: lastError,
    refresh,
  };
}

/**
 * Module-level refetch, callable from outside a `usePipelines()` consumer
 * (e.g. `App.tsx` after creating a pipeline task, to pick up the bound
 * pipeline's freshly-bumped `taskCount`) — identical to the `refresh()`
 * returned by the hook, just reachable without mounting one.
 */
export function refreshPipelines(): Promise<void> {
  return fetchPipelines();
}

// ---------------------------------------------------------------------------
// Visual state derivation
// ---------------------------------------------------------------------------

/** Per-step-node rendering state, derived from a live {@link PipelineRunState}
 *  (or `null`/`undefined` before the first Run) — see {@link stepVisualState}. */
export type StepVisualState = "idle" | "active" | "done" | "blocked" | "failed" | "cancelled";

/** Per-edge rendering state — see {@link edgeVisualState}. */
export type EdgeVisualState = "idle" | "traversed" | "flowing";

/**
 * Resolve a single step's visual state for the canvas/run view. A step
 * currently in `run.active` is `"active"`, unless either a `run.blocked`
 * entry names it (by `stepId` or by the active execution's `taskId`) or its
 * own step task's board `column` reads `"blocked"`, in which case it's
 * `"blocked"`. Otherwise the most recent `run.history` record for this step
 * decides: `succeeded`/`advanced-manually` → `"done"`, `failed` →
 * `"failed"`, `cancelled` → `"cancelled"`; no history at all (or an
 * unresolved/`null` outcome) → `"idle"`. `run` may be `null`/`undefined`
 * (no run has started yet), which always yields `"idle"`.
 */
export function stepVisualState(
  run: PipelineRunState | null | undefined,
  stepId: string,
  steps: Task[],
): StepVisualState {
  if (!run) return "idle";

  // A pending human gate reads `active` (the info look) — it is what the
  // owner must act on, and it has no task row to consult.
  if ((run.humanSteps ?? []).some((g) => g.stepId === stepId)) return "active";

  const activeEntry = run.active.find((a) => a.stepId === stepId);
  if (activeEntry) {
    const blockedForStep = run.blocked.some(
      (b) => b.stepId === stepId || (b.taskId != null && b.taskId === activeEntry.taskId),
    );
    const stepTask = steps.find((t) => t.id === activeEntry.taskId);
    if (blockedForStep || stepTask?.column === "blocked") return "blocked";
    return "active";
  }

  let latest: PipelineStepRecord | null = null;
  for (const record of run.history) {
    if (record.stepId === stepId) latest = record;
  }
  if (!latest) return "idle";

  switch (latest.outcome) {
    case "succeeded":
    case "advanced-manually":
    case "returned":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "idle";
  }
}

/**
 * Resolve an edge's visual state. `"traversed"` when ANY history record from
 * `edge.from` recorded `edge.to` in its `nextStepIds` (covers a cycle that
 * took this edge on an earlier generation, even if the most recent one took
 * a different branch). `"flowing"` — a stronger state, painted as the
 * animated "in flight" edge — additionally requires that the *latest*
 * history record from `edge.from` named `edge.to` AND `edge.to` is
 * currently active (i.e. this is the transition that's actively in
 * progress right now, not a stale earlier one). Otherwise `"idle"`.
 */
export function edgeVisualState(run: PipelineRunState | null | undefined, edge: PipelineEdge): EdgeVisualState {
  if (!run) return "idle";

  let latestFromRecord: PipelineStepRecord | null = null;
  let traversed = false;
  for (const record of run.history) {
    if (record.stepId !== edge.from) continue;
    if (record.nextStepIds.includes(edge.to)) traversed = true;
    latestFromRecord = record;
  }
  if (!traversed) return "idle";

  const flowing = !!latestFromRecord?.nextStepIds.includes(edge.to)
    && run.active.some((a) => a.stepId === edge.to);
  return flowing ? "flowing" : "traversed";
}

/**
 * The most recent handoff transition recorded in `run.history` — the run
 * view animates a token along EVERY edge it took (`fromStepId` → each of
 * `toStepIds`, deduplicated: a `transition: "all"` fan-out launches several
 * targets off one record, and each of those edges gets its own token),
 * keyed by `seq` so a later transition (even a repeat of the same edge on a
 * cycle) replays the animation. `null` before any transition has happened
 * (empty history, or every record so far was terminal/failed with no
 * `nextStepIds`).
 */
export function latestTransition(
  run: PipelineRunState | null | undefined,
): { fromStepId: string; toStepIds: string[]; seq: number } | null {
  if (!run) return null;
  for (let i = run.history.length - 1; i >= 0; i -= 1) {
    const record = run.history[i]!;
    if (record.nextStepIds.length > 0) {
      return { fromStepId: record.stepId, toStepIds: [...new Set(record.nextStepIds)], seq: record.seq };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Attention — what a step needs from the user
// ---------------------------------------------------------------------------

/**
 * What a step needs from the user right now, for the run view's amber
 * "waiting on you" look (the board card's own ring + glow, see
 * `@/lib/awaiting`). Deliberately separate from {@link StepVisualState}: a
 * run-level block highlights a node whose lifecycle state is `idle`/`done`,
 * and the node also carries a label and a tooltip, which one enum can't —
 * so `data-visual` keeps meaning "lifecycle" and attention rides alongside
 * it. `kind: "answer"` when the step's task has a pending question,
 * `"review"` when it's blocked with nothing answerable (an error, a missing
 * or invalid handoff, a run-level block). `label` is the card button's own
 * wording ({@link awaitingLabel}); `message` is the matching block's
 * message (the node's tooltip), when there is one.
 */
export interface StepAttention {
  kind: "answer" | "review";
  label: string;
  message: string | null;
}

/**
 * Resolve {@link StepAttention} for one step of `run`, or `null` when it
 * needs nothing. Pending questions are counted across EVERY execution of
 * `stepId` — each `run.active` entry (several on a fan-in that launched it
 * more than once) plus every `run.history` record's task — so a question
 * left pending after its execution settled still glows (the runner never
 * cancels pending cards when a step settles; only Restart does), even once
 * a cycle has re-run the step since. That's the same set
 * {@link pipelineAttentionStepTask} scans, so a card reading `Answer`
 * always has a glowing node to land on. Then, in order: any pending
 * interaction on one of those rows (looked up in `steps`) → `answer` with
 * `Answer`/`Answer (N)`; else a `run.blocked`
 * entry naming this step (by `stepId`, which also covers a run-level block
 * like `step-cap` stuck at a step that isn't active, or by one of its
 * active executions' `taskId`), or an active execution whose own board
 * column reads `blocked` → `review`; else `null`. An active execution
 * sitting in `review` for a manual Advance with no block reads `null`, the
 * same as the board card (it doesn't glow for that either).
 */
export function stepAttention(
  run: PipelineRunState | null | undefined,
  stepId: string,
  steps: Task[],
): StepAttention | null {
  if (!run) return null;

  // A human gate is not an amber "waiting on you" step — it is the info-tinted
  // review the owner decides at, surfaced by the run view's own panel.
  if (run.snapshot?.graph.steps.find((s) => s.id === stepId)?.type === "human") return null;

  const activeTaskIds = run.active.filter((a) => a.stepId === stepId).map((a) => a.taskId);
  // A Set: an execution that's still active also has its (open) history
  // record, and must not be counted twice.
  const candidateIds = new Set(activeTaskIds);
  for (const record of run.history) {
    if (record.stepId === stepId && record.taskId !== null) candidateIds.add(record.taskId);
  }

  let pending = 0;
  let columnBlocked = false;
  for (const id of candidateIds) {
    const row = steps.find((t) => t.id === id);
    if (!row) continue;
    pending += Math.max(0, row.pendingInteractionCount ?? 0);
    if (activeTaskIds.includes(id) && row.column === "blocked") columnBlocked = true;
  }

  const block = run.blocked.find(
    (b) => b.stepId === stepId || (b.taskId != null && activeTaskIds.includes(b.taskId)),
  );
  const message = block?.message ?? null;

  if (pending > 0) return { kind: "answer", label: awaitingLabel(pending), message };
  if (block || columnBlocked) return { kind: "review", label: awaitingLabel(0), message };
  return null;
}

/** Structural equality for {@link StepAttention} (`null` and `undefined`
 *  both mean "no attention" and compare equal). {@link stepAttention}
 *  returns a fresh object every call, so the run view's identity-stable
 *  node merge must compare through this — never by reference — or every
 *  poll would churn node identities (the React Flow update-depth crash). */
export function sameStepAttention(
  a: StepAttention | null | undefined,
  b: StepAttention | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  return a.kind === b.kind && a.label === b.label && a.message === b.message;
}

/**
 * Which hidden step task an "attention" landing on a pipeline parent should
 * open (the card's amber Answer/Review button, the "Waiting on you" /
 * "Pipeline needs you" toasts, the OS-notification click) — resolved at
 * click time from App's already-polled `tasks` list, never fetched. `null`
 * means "land on the run view only" (nothing to open, or the step row
 * hasn't been polled yet).
 *
 * With `preferredStepTaskId` (the "Waiting on you" toast names the step
 * that asked) that row — when it's in `tasks` and is one of `parent`'s
 * steps — wins outright while it still has a pending question. If it no
 * longer asks but is still blocked (a `blocked` column on a still-active
 * execution, or a `run.blocked` entry naming its task), it wins only
 * AFTER the question tiers 1–3: another open question outranks it,
 * since the toast is about a question and the card reads Answer. A named
 * step that needs nothing any more (answered since — the parent-keyed
 * toast outlives its first asker while another step's question is still
 * open) or isn't polled in yet falls through to the tiers below, so the
 * toast lands on whichever step needs the user now, or on the run view
 * alone when none does.
 * The tiers, over `parent.pipelineRun` and its hidden rows:
 * 1. the first `run.active` execution (array order is launch order) whose
 *    row has a pending interaction — a question beats everything;
 * 2. the latest `run.history` execution (scanning from the end) whose row
 *    still has a pending interaction — a leftover card on a settled step.
 *    Still a question, so it ranks above every block: the card reads
 *    Answer whenever any step row has one pending, and Answer must open a
 *    row that asks (the same order {@link stepNodeTaskFor} uses per step);
 * 3. a helper task (`helperOfTaskId`) with a pending question — helpers are
 *    in neither list above, and their questions count on the card too;
 * 4. the first `run.blocked` entry with a `taskId` whose row is present;
 * 5. the first `run.active` execution whose row's column is `blocked` (the
 *    card already reads Review from the optimistic column patch, but the
 *    refetched `run.blocked` hasn't landed yet);
 * 6. `null` — e.g. only run-level blocks, which have no step task.
 * Every row must belong to `parent` (`pipelineParentId`).
 */
export function pipelineAttentionStepTask(
  parent: Task,
  tasks: readonly Task[],
  preferredStepTaskId?: string | null,
): Task | null {
  const byId = new Map<string, Task>();
  for (const t of tasks) {
    if (t.pipelineParentId === parent.id) byId.set(t.id, t);
  }

  const run = parent.pipelineRun;
  const preferred = preferredStepTaskId != null ? byId.get(preferredStepTaskId) : undefined;

  if (preferred && preferred.pendingInteractionCount > 0) return preferred;

  if (!run) return null;

  for (const entry of run.active) {
    const row = byId.get(entry.taskId);
    if (row && row.pendingInteractionCount > 0) return row;
  }
  for (let i = run.history.length - 1; i >= 0; i -= 1) {
    const taskId = run.history[i]!.taskId;
    if (taskId === null) continue;
    const row = byId.get(taskId);
    if (row && row.pendingInteractionCount > 0) return row;
  }

  for (const row of byId.values()) {
    if (row.helperOfTaskId != null && row.pendingInteractionCount > 0) return row;
  }

  // No step asks: a named step that is still blocked beats the other
  // blocks. A `blocked` column only counts on a still-active execution —
  // the same rule as tier 5 and {@link stepAttention}; a settled
  // execution's row can keep reading `blocked` long after the run moved
  // past it.
  if (preferred) {
    const activeBlocked =
      preferred.column === "blocked" && run.active.some((a) => a.taskId === preferred.id);
    if (activeBlocked || run.blocked.some((b) => b.taskId === preferred.id)) return preferred;
  }
  for (const block of run.blocked) {
    if (block.taskId == null) continue;
    const row = byId.get(block.taskId);
    if (row) return row;
  }
  for (const entry of run.active) {
    const row = byId.get(entry.taskId);
    if (row && row.column === "blocked") return row;
  }
  return null;
}

// ---------------------------------------------------------------------------
// React Flow conversion
// ---------------------------------------------------------------------------

/** Node data shape shared by every {@link toFlowNodes} caller: the source
 *  {@link PipelineStep} plus whatever per-consumer extras (profile,
 *  visual state, …) the caller's `extra` callback attaches. */
export type StepFlowNodeData = Record<string, unknown> & { step: PipelineStep };
export type StepFlowNode = Node<StepFlowNodeData, "step">;

/** Edge data shape shared by every {@link toFlowEdges} caller. */
export type StepFlowEdgeData = Record<string, unknown> & { label?: string };
export type StepFlowEdge = Edge<StepFlowEdgeData, "step">;

/**
 * Convert a {@link PipelineGraph}'s steps into React Flow nodes: `id` = step
 * id, `type: "step"`, `position` = the step's own canvas position, `data` =
 * `{ step, ...extra?.(step) }`. `extra` lets a caller attach per-render
 * fields (resolved profile, visual state, callbacks, …) without this pure
 * module knowing anything about them.
 */
export function toFlowNodes(
  graph: PipelineGraph,
  extra?: (step: PipelineStep) => Record<string, unknown>,
): StepFlowNode[] {
  return graph.steps.map((step) => ({
    id: step.id,
    type: "step",
    position: { x: step.position.x, y: step.position.y },
    data: { step, ...(extra ? extra(step) : {}) },
  }));
}

/**
 * Convert a {@link PipelineGraph}'s edges into React Flow edges: `id` = edge
 * id, `type: "step"`, `source`/`target` = `from`/`to`, fixed
 * `sourceHandle: "out"` / `targetHandle: "in"` (matching {@link StepNode}'s
 * two handles), `data: { label }`.
 */
export function toFlowEdges(graph: PipelineGraph): StepFlowEdge[] {
  return graph.edges.map((edge) => ({
    id: edge.id,
    type: "step",
    source: edge.from,
    target: edge.to,
    sourceHandle: "out",
    targetHandle: "in",
    data: { label: edge.label },
  }));
}

/** The steps a canvas marks as where a run starts. */
export const startStepIdsOf = (graph: Pick<PipelineGraph, "startStepId" | "startWith">): string[] =>
  graph.startStepId === null ? [] : [graph.startStepId, ...(graph.startWith ?? [])];

/**
 * Inverse of {@link toFlowNodes}/{@link toFlowEdges} — rebuilds a
 * {@link PipelineGraph} from the editor's live React Flow node/edge arrays
 * (after drags, connects, deletes). Each node's `data.step` is spread and
 * its `position` overwritten from the node's live canvas position; each
 * edge's `label` is read back from `data.label` (defaulting to `""`). Of
 * `startWith` only what can still start beside `startStepId` is kept.
 */
export function graphFromFlow(nodes: StepFlowNode[], edges: StepFlowEdge[], startStepId: string | null, startWith: readonly string[] = []): PipelineGraph {
  const steps: PipelineStep[] = nodes.map((n) => ({
    ...n.data.step,
    position: { x: n.position.x, y: n.position.y },
  }));
  const graphEdges: PipelineEdge[] = edges.map((e) => ({
    id: e.id,
    from: e.source,
    to: e.target,
    label: typeof e.data?.label === "string" ? e.data.label : "",
  }));
  const beside = startStepId === null ? [] : startWith.filter((id) => id !== startStepId && steps.some((s) => s.id === id && s.type !== "human"));
  return { steps, edges: graphEdges, startStepId, ...(beside.length > 0 ? { startWith: beside } : {}) };
}

// ---------------------------------------------------------------------------
// Auto-layout (dagre, left-to-right)
// ---------------------------------------------------------------------------

/** The step card's fixed width (`StepNode`'s `w-[240px]`). */
export const LAYOUT_NODE_WIDTH = 240;
/**
 * Height dagre reserves for a step card whose real height isn't known yet
 * (a fresh draft / a REST-built graph the canvas hasn't measured). Sized to
 * the TALLEST `StepNode` variant, measured from its Tailwind classes: 2px
 * border + 24px `p-3` + 20px title row (`text-sm`) + 6px `mt-1.5` + 22px
 * profile chip (`Badge`: `text-xs` 16px + `py-0.5` 4px + 2px border) + 6px
 * `mt-1.5` + 13px `transition: "all"` warning line (`text-[10px]
 * leading-tight`) = 93px, plus headroom for sub-pixel line boxes. A
 * measured height (React Flow's `node.measured.height`, passed via
 * {@link autoLayout}'s `measured` option) always wins over this constant.
 */
export const LAYOUT_NODE_HEIGHT = 100;

/** Layout footprint of one step INCLUDING the row(s) of subagent satellite
 *  nodes hanging beneath it (see {@link subagentSatellitePosition}) — what
 *  dagre must reserve so a step's satellites never overlap a neighbouring
 *  rank or a sibling in the same rank. A step with no subagents keeps the
 *  bare {@link LAYOUT_NODE_WIDTH}×{@link LAYOUT_NODE_HEIGHT}. */
export function stepLayoutFootprint(
  step: PipelineStep,
  card: { width: number; height: number } = { width: LAYOUT_NODE_WIDTH, height: LAYOUT_NODE_HEIGHT },
): { width: number; height: number } {
  const count = step.subagents.profileIds.length;
  if (count === 0) return { width: card.width, height: card.height };
  const perRow = Math.min(count, SUBAGENT_NODES_PER_ROW);
  const rows = Math.ceil(count / SUBAGENT_NODES_PER_ROW);
  const rowWidth = perRow * SUBAGENT_NODE_WIDTH + (perRow - 1) * SUBAGENT_NODE_GAP;
  return {
    width: Math.max(card.width, rowWidth),
    height: card.height + SUBAGENT_ROW_TOP + rows * (SUBAGENT_NODE_HEIGHT + SUBAGENT_NODE_GAP),
  };
}

export interface AutoLayoutOptions {
  /** The card's REAL on-canvas size for a step (React Flow's
   *  `node.measured`), when the canvas has already measured it — wins over
   *  the {@link LAYOUT_NODE_WIDTH}×{@link LAYOUT_NODE_HEIGHT} estimate, so a
   *  card taller than the estimate (a long profile name that wrapped, a
   *  future extra row) can't overlap the rank below it. Return `null` for a
   *  step the canvas hasn't measured yet. */
  measured?: (stepId: string) => { width: number; height: number } | null;
}

/**
 * Re-position every step in `graph` via dagre's left-to-right layered
 * layout (the editor's "Auto-arrange" button). Edges referencing a step not
 * present in `graph.steps` are ignored (defensive — `validatePipelineGraph`
 * should already guarantee this never happens for a saved pipeline, but an
 * in-progress editor draft can transiently be inconsistent). Returns a new
 * `PipelineGraph` with the same steps/edges/startStepId, only `position`
 * fields changed.
 */
export function autoLayout(graph: PipelineGraph, opts: AutoLayoutOptions = {}): PipelineGraph {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 40, ranksep: 120 });
  g.setDefaultEdgeLabel(() => ({}));

  const cardFor = (step: PipelineStep): { width: number; height: number } => {
    const m = opts.measured?.(step.id) ?? null;
    if (m && Number.isFinite(m.width) && Number.isFinite(m.height) && m.width > 0 && m.height > 0) {
      return { width: Math.max(LAYOUT_NODE_WIDTH, m.width), height: Math.max(LAYOUT_NODE_HEIGHT, m.height) };
    }
    return { width: LAYOUT_NODE_WIDTH, height: LAYOUT_NODE_HEIGHT };
  };

  const stepIds = new Set(graph.steps.map((s) => s.id));
  for (const step of graph.steps) {
    g.setNode(step.id, stepLayoutFootprint(step, cardFor(step)));
  }
  for (const edge of graph.edges) {
    if (stepIds.has(edge.from) && stepIds.has(edge.to)) g.setEdge(edge.from, edge.to);
  }

  dagre.layout(g);

  const steps = graph.steps.map((step) => {
    const pos = g.node(step.id) as { x: number; y: number } | undefined;
    if (!pos) return step;
    // dagre centres each node on (x, y) within the footprint it was given.
    // Satellites are laid out centred UNDER the card (`subagentSatellitePosition`),
    // so a footprint wider than the card must centre the card horizontally
    // inside it — otherwise the satellite rows overhang the reserved area on
    // one side. Vertically the card sits at the footprint's top.
    const card = cardFor(step);
    const footprint = stepLayoutFootprint(step, card);
    return { ...step, position: { x: pos.x - card.width / 2, y: pos.y - footprint.height / 2 } };
  });

  return { ...graph, steps };
}

// ---------------------------------------------------------------------------
// Subagent satellites — one small node per profile a step may delegate to,
// hanging beneath the step and linked to it by a dashed "delegate" edge.
// Pure derivations shared by the editor (static: what the step is
// configured with) and the run view (live: the helper tasks behind each).
// ---------------------------------------------------------------------------

export const SUBAGENT_NODE_WIDTH = 150;
export const SUBAGENT_NODE_HEIGHT = 40;
export const SUBAGENT_NODE_GAP = 8;
/** Satellites wrap into rows of this many beneath their step. */
export const SUBAGENT_NODES_PER_ROW = 3;
/** Vertical gap between the bottom of the step card and the first row. */
export const SUBAGENT_ROW_TOP = 32;

/** A satellite's state, from the helpers launched for its persona in the
 *  step's current execution. `working` — one is running; `failed` — none is
 *  running and one failed; `done` — every one succeeded; `idle` — nothing to
 *  report: none was launched, or one was stopped and none failed. */
export type SatelliteVisualState = "idle" | "working" | "done" | "failed";

/** What a delegate edge paints. A failed satellite's edge stays `idle`: the
 *  node carries the failure. */
export type SubagentVisualState = Exclude<SatelliteVisualState, "failed">;

/** Node `data` for the canvas's `"subagent"` node type: one persona (an agent
 *  profile) a step is configured to delegate to. */
export type SubagentNodeData = Record<string, unknown> & {
  stepId: string;
  profileId: string;
  visual?: SatelliteVisualState;
  /** Helpers launched for this persona in the current execution (0 in the
   *  editor) — rendered as an `×N` badge past one. */
  instanceCount?: number;
  /** Questions those helpers have pending — the node asks for attention. */
  pendingCount?: number;
  readOnly?: boolean;
};
export type SubagentFlowNode = Node<SubagentNodeData, "subagent">;
export type SubagentFlowEdgeData = Record<string, unknown> & { visual?: SubagentVisualState };
export type SubagentFlowEdge = Edge<SubagentFlowEdgeData, "subagent">;

export function subagentNodeId(stepId: string, profileId: string): string {
  return `sub:${stepId}:${profileId}`;
}
export function subagentEdgeId(nodeId: string): string {
  return `edge:${nodeId}`;
}

/**
 * Position of the `index`-th of `count` satellites, RELATIVE to its step
 * node's top-left (React Flow `parentId` semantics — the satellite then
 * follows the step when it's dragged): rows of {@link SUBAGENT_NODES_PER_ROW},
 * each row centred under the 240px step card, starting
 * {@link SUBAGENT_ROW_TOP} below the card's bottom edge.
 */
export function subagentSatellitePosition(index: number, count: number): { x: number; y: number } {
  const row = Math.floor(index / SUBAGENT_NODES_PER_ROW);
  const col = index % SUBAGENT_NODES_PER_ROW;
  const rowStart = row * SUBAGENT_NODES_PER_ROW;
  const inRow = Math.min(SUBAGENT_NODES_PER_ROW, count - rowStart);
  const rowWidth = inRow * SUBAGENT_NODE_WIDTH + (inRow - 1) * SUBAGENT_NODE_GAP;
  const x = (LAYOUT_NODE_WIDTH - rowWidth) / 2 + col * (SUBAGENT_NODE_WIDTH + SUBAGENT_NODE_GAP);
  const y = LAYOUT_NODE_HEIGHT + SUBAGENT_ROW_TOP + row * (SUBAGENT_NODE_HEIGHT + SUBAGENT_NODE_GAP);
  return { x, y };
}

/** One helper of a step, as the canvas and the details dialog read it: the
 *  runner's round entry joined with the hidden helper task's row. */
export interface StepHelper {
  taskId: string;
  profileId: string;
  status: DelegationHelper["status"];
  /** What it was asked to do (written by another agent: plain text only). */
  request: string;
  error: string | null;
  pendingCount: number;
  /** The helper task — what "Open transcript" opens. `null` while (or if)
   *  its row isn't in the polled `steps`. */
  task: Task | null;
}

/**
 * The helpers behind one step's satellites: those of its current execution(s)
 * — every `run.active` entry of the step, else its latest execution — plus any
 * helper of an earlier one that still has a question pending, so an `Answer`
 * card always has a satellite to land on. A Retry keeps the execution's record,
 * so a round asked for before the current attempt (`attemptStartedAt`) counts
 * as an earlier one too. `steps` is the run payload's list,
 * which carries helper rows (`helperOfTaskId`) beside the step rows; a status
 * comes from the runner's round entry, never the helper's board column.
 */
export function stepHelpers(
  steps: readonly Task[],
  run: PipelineRunState | null | undefined,
  stepId: string,
): StepHelper[] {
  if (!run) return [];
  const rows = new Map(steps.map((t) => [t.id, t] as const));
  const records = run.history.filter((r) => r.stepId === stepId && r.taskId !== null);
  // A step task re-run by a Return has one record per execution: the last one
  // is the execution it is on.
  const latestRecord = new Map(records.map((r) => [r.taskId as string, r] as const));
  const current = new Set(run.active.filter((a) => a.stepId === stepId).map((a) => a.taskId));
  if (current.size === 0) {
    const last = records[records.length - 1]?.taskId;
    if (last) current.add(last);
  }
  const executions = new Set([...latestRecord.keys(), ...current]);

  const out: StepHelper[] = [];
  const listed = new Set<string>();
  for (const record of records) {
    const isCurrent = current.has(record.taskId as string) && latestRecord.get(record.taskId as string) === record;
    for (const round of record.delegations ?? []) {
      const thisAttempt = isCurrent && round.requestedAt >= (record.attemptStartedAt ?? 0);
      for (const helper of round.helpers) {
        listed.add(helper.taskId);
        const task = rows.get(helper.taskId) ?? null;
        const pendingCount = task?.pendingInteractionCount ?? 0;
        if (!thisAttempt && pendingCount === 0) continue;
        out.push({
          taskId: helper.taskId,
          profileId: helper.profileId,
          status: helper.status,
          request: helper.task,
          error: helper.error ?? null,
          pendingCount,
          task,
        });
      }
    }
  }
  // A helper launched a moment ago can be in `steps` before its round is: show
  // it while it is live.
  for (const row of steps) {
    const owner = row.helperOfTaskId;
    if (!owner || !row.helperProfileId || listed.has(row.id) || !executions.has(owner)) continue;
    const live = current.has(owner) && (row.column === "running" || row.column === "blocked");
    const pendingCount = row.pendingInteractionCount ?? 0;
    if (!live && pendingCount === 0) continue;
    out.push({
      taskId: row.id,
      profileId: row.helperProfileId,
      status: "running",
      request: row.title,
      error: null,
      pendingCount,
      task: row,
    });
  }
  return out;
}

/**
 * Whether the execution on `taskId` is waiting for helpers: its still-open
 * record has a round not delivered back yet, so the step is owed a results
 * message and its turn will resume by itself. Such an execution still has
 * something to Stop and nothing to Advance by hand, even while its own task
 * sits in Review. The rule is the runner's (`isWaitingOnHelpers` in
 * `src/bun/pipeline-runner.ts`): what the helpers' statuses say doesn't enter
 * it, since cancelled and rejected ones are reported back too.
 */
export function executionAwaitingHelpers(run: PipelineRunState | null | undefined, taskId: string): boolean {
  if (!run || run.status === "done" || run.status === "cancelled") return false;
  return run.active.some((entry) =>
    entry.taskId === taskId && run.history.some((record) =>
      record.taskId === taskId && record.seq === entry.seq && record.outcome === null
      && (record.delegations ?? []).some((round) => round.deliveredAt === null)));
}

/** Whether this execution was cancelled (a Stop). Its entry stays in `active`
 *  and its step task may sit in Review, but it never finished: there is
 *  nothing to Advance. */
export function executionCancelled(run: PipelineRunState, active: PipelineActiveStep): boolean {
  return run.history.some((record) =>
    record.taskId === active.taskId && record.seq === active.seq && record.outcome === "cancelled");
}

/** The two names a helper task's panel strip shows: the step whose agent asked
 *  for it, and the persona it runs as (the run's frozen snapshot, else the
 *  profile frozen on the helper task). */
export function helperStripNames(
  helper: Pick<Task, "helperOfTaskId" | "helperProfileId" | "agentProfile">,
  run: PipelineRunState | null | undefined,
): { stepName: string; personaName: string } {
  const record = run?.history.find((r) => r.taskId === helper.helperOfTaskId);
  const graph = run?.snapshot?.graph;
  const stepName = record && graph ? stepNameById(graph, record.stepId) : "unknown";
  const personaName = (helper.helperProfileId ? run?.snapshot?.profiles[helper.helperProfileId]?.name : undefined)
    ?? helper.agentProfile?.name
    ?? "unknown";
  return { stepName, personaName };
}

/** One satellite to render, as {@link subagentSatellites} derives them. */
export interface SubagentSatellite {
  nodeId: string;
  stepId: string;
  profileId: string;
  visual: SatelliteVisualState;
  /** Pending questions across `instances`. */
  pendingCount: number;
  /** This persona's helpers, running first, each group in launch order. What
   *  the details dialog lists and opens; `[]` in the editor. */
  instances: StepHelper[];
}

function satelliteVisual(instances: readonly StepHelper[]): SatelliteVisualState {
  if (instances.some((h) => h.status === "running")) return "working";
  if (instances.some((h) => h.status === "failed")) return "failed";
  if (instances.length > 0 && instances.every((h) => h.status === "succeeded")) return "done";
  return "idle";
}

/**
 * The satellites for one step: one per configured persona, in
 * `step.subagents.profileIds` order, each carrying its own helpers.
 * `helpers` is {@link stepHelpers}' result — omitted in the editor.
 */
export function subagentSatellites(step: PipelineStep, helpers: readonly StepHelper[] = []): SubagentSatellite[] {
  return step.subagents.profileIds.map((profileId) => {
    const own = helpers.filter((h) => h.profileId === profileId);
    return {
      nodeId: subagentNodeId(step.id, profileId),
      stepId: step.id,
      profileId,
      visual: satelliteVisual(own),
      pendingCount: own.reduce((sum, h) => sum + h.pendingCount, 0),
      instances: [...own.filter((h) => h.status === "running"), ...own.filter((h) => h.status !== "running")],
    };
  });
}

/** The details dialog's one-line summary of a satellite. */
export function satelliteStatusText(satellite: SubagentSatellite): string {
  const count = (n: number) => `${n} helper${n === 1 ? "" : "s"}`;
  const total = satellite.instances.length;
  const of = (status: StepHelper["status"]) => satellite.instances.filter((h) => h.status === status).length;
  switch (satellite.visual) {
    case "working":
      return `Working now — ${count(of("running"))} running for this persona.`;
    case "failed":
      return `Failed — ${of("failed")} of ${count(total)} failed in this execution.`;
    case "done":
      return `Finished — ${count(total)} ran for this persona in this execution.`;
    case "idle":
      return total > 0
        ? `Stopped — ${of("cancelled")} of ${count(total)} cancelled in this execution.`
        : "Available — the step's agent may delegate to this persona; nothing has been launched for it in this execution.";
  }
}

/**
 * React Flow nodes for a step's satellites. Each is a CHILD of its step
 * (`parentId`, position relative to the step's top-left via
 * {@link subagentSatellitePosition}) so it follows drags for free; never
 * draggable/selectable/connectable on its own. Callers must append these
 * AFTER the step nodes in the array React Flow receives — it requires a
 * parent to precede its children.
 */
export function toSubagentFlowNodes(
  satellites: readonly SubagentSatellite[],
  extra?: (satellite: SubagentSatellite) => Record<string, unknown>,
): SubagentFlowNode[] {
  // Positions are per STEP (index within that step's own satellites, out
  // of that step's count) — the input may interleave several steps.
  const countByStep = new Map<string, number>();
  for (const sat of satellites) countByStep.set(sat.stepId, (countByStep.get(sat.stepId) ?? 0) + 1);
  const seenByStep = new Map<string, number>();
  return satellites.map((sat) => {
    const index = seenByStep.get(sat.stepId) ?? 0;
    seenByStep.set(sat.stepId, index + 1);
    return {
    id: sat.nodeId,
    type: "subagent",
    parentId: sat.stepId,
    position: subagentSatellitePosition(index, countByStep.get(sat.stepId) ?? 1),
    draggable: false,
    selectable: false,
    connectable: false,
    data: {
      stepId: sat.stepId,
      profileId: sat.profileId,
      visual: sat.visual,
      instanceCount: sat.instances.length,
      pendingCount: sat.pendingCount,
      ...(extra ? extra(sat) : {}),
    },
    };
  });
}

/**
 * Identity-preserving merge for a DERIVED (not state-held) React Flow
 * node/edge list: returns each fresh item, except that an item whose
 * `keyOf` content key is unchanged since the previous call is replaced by
 * the previous object, so React Flow sees the same object identity and
 * never re-measures it (see `pipeline-canvas-context.tsx` for why identity
 * churn is harmful). `memory` is the caller-owned map that carries state
 * between calls; it's rewritten in place to hold exactly the current items.
 */
export function reconcileFlowItems<T extends { id: string }>(
  memory: Map<string, { key: string; item: T }>,
  fresh: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const next = new Map<string, { key: string; item: T }>();
  const out = fresh.map((f) => {
    const key = keyOf(f);
    const prev = memory.get(f.id);
    const item = prev && prev.key === key ? prev.item : f;
    next.set(f.id, { key, item });
    return item;
  });
  memory.clear();
  for (const [id, entry] of next) memory.set(id, entry);
  return out;
}

/** Content key for {@link reconcileFlowItems} over satellite nodes. */
export function subagentNodeKey(node: SubagentFlowNode): string {
  return `${node.id}|${node.parentId ?? ""}|${node.position.x},${node.position.y}|${JSON.stringify(node.data)}`;
}
/** Content key for {@link reconcileFlowItems} over satellite edges. */
export function subagentEdgeKey(edge: SubagentFlowEdge): string {
  return `${edge.id}|${edge.source}|${edge.target}|${edge.data?.visual ?? ""}`;
}

/** The dashed "delegate" edge from a step's bottom handle to each of its
 *  satellites; `data.visual` follows the satellite's state ({@link
 *  SubagentVisualState}) so the edge can march while its persona works. */
export function toSubagentFlowEdges(satellites: readonly SubagentSatellite[]): SubagentFlowEdge[] {
  return satellites.map((sat) => ({
    id: subagentEdgeId(sat.nodeId),
    type: "subagent",
    source: sat.stepId,
    target: sat.nodeId,
    sourceHandle: "delegate",
    targetHandle: "in",
    selectable: false,
    focusable: false,
    data: { visual: sat.visual === "failed" ? "idle" : sat.visual },
  }));
}

/** A primitive, content-derived key for a satellite list — what a memoised
 *  node/edge derivation keys on, so a re-render or a poll that changes
 *  nothing observable keeps every satellite node's object identity (React
 *  Flow re-measures a node whose object changes; see
 *  `pipeline-canvas-context.tsx`). */
export function satellitesSignature(satellites: readonly SubagentSatellite[]): string {
  return satellites
    .map((s) => `${s.nodeId}:${s.visual}:${s.pendingCount}:${s.instances.map((i) => `${i.taskId}=${i.status}`).join(",")}`)
    .join("|");
}

// ---------------------------------------------------------------------------
// Misc run-view helpers
// ---------------------------------------------------------------------------

/**
 * The task of the LATEST execution of `stepId` within `run` — a currently
 * active execution wins over history (so clicking a step mid-run opens the
 * in-progress task, not a stale earlier one on a cycle); otherwise the most
 * recent `run.history` record for that step. `null` when the step hasn't
 * executed at all yet, `run` is unset, or the resolved task id isn't in
 * `steps` (a step task the caller hasn't fetched).
 */
export function stepTaskFor(steps: Task[], run: PipelineRunState | null | undefined, stepId: string): Task | null {
  if (!run) return null;

  for (let i = run.active.length - 1; i >= 0; i -= 1) {
    const entry = run.active[i]!;
    if (entry.stepId === stepId) {
      return steps.find((t) => t.id === entry.taskId) ?? null;
    }
  }

  let latestTaskId: string | null = null;
  for (const record of run.history) {
    if (record.stepId === stepId) latestTaskId = record.taskId;
  }
  return latestTaskId ? (steps.find((t) => t.id === latestTaskId) ?? null) : null;
}

/**
 * Which execution of `stepId` clicking its run-view node should open. When
 * the step needs the user, that's the execution that actually does — the
 * same tiers {@link pipelineAttentionStepTask} walks, scoped to this step:
 * the first active execution with a pending question, then the latest
 * history execution still holding one (a leftover card on a settled run of
 * the step — {@link stepAttention} counts those, so a glowing `Answer` node
 * must open the row that asks), then the first `run.blocked` entry naming
 * one of the step's active executions, then the first active execution
 * whose column reads `blocked`. Otherwise (or when that row isn't polled)
 * {@link stepTaskFor}'s latest execution.
 */
export function stepNodeTaskFor(
  steps: Task[],
  run: PipelineRunState | null | undefined,
  stepId: string,
): Task | null {
  if (!run) return null;
  const byId = new Map(steps.map((t) => [t.id, t] as const));
  const active = run.active.filter((a) => a.stepId === stepId);
  const activeIds = new Set(active.map((a) => a.taskId));

  for (const entry of active) {
    const row = byId.get(entry.taskId);
    if (row && row.pendingInteractionCount > 0) return row;
  }
  for (let i = run.history.length - 1; i >= 0; i -= 1) {
    const record = run.history[i]!;
    if (record.stepId !== stepId || record.taskId === null) continue;
    const row = byId.get(record.taskId);
    if (row && row.pendingInteractionCount > 0) return row;
  }
  for (const block of run.blocked) {
    if (block.taskId == null || !activeIds.has(block.taskId)) continue;
    const row = byId.get(block.taskId);
    if (row) return row;
  }
  for (const entry of active) {
    const row = byId.get(entry.taskId);
    if (row && row.column === "blocked") return row;
  }
  return stepTaskFor(steps, run, stepId);
}

/**
 * One-line summary of a run's blocked state for a badge/banner: the first
 * blocked entry's message, with a `"(+N more)"` suffix when several
 * executions are blocked at once. `null` when nothing is blocked (or `run`
 * is unset).
 */
export function blockedSummary(run: PipelineRunState | null | undefined): string | null {
  if (!run || run.blocked.length === 0) return null;
  const [first, ...rest] = run.blocked;
  const suffix = rest.length > 0 ? ` (+${rest.length} more)` : "";
  return `${first!.message}${suffix}`;
}

// ---------------------------------------------------------------------------
// Handoff-reminder display (the runner's one-automatic-reminder-turn flow)
// ---------------------------------------------------------------------------

/** Semantic tone for a {@link responseKindLabel} result — maps to the same
 *  `--success`/`--warning`/`--danger` status tokens (plus a neutral
 *  `"muted"`) every other badge in the app uses. */
export type ResponseKindTone = "success" | "warning" | "danger" | "muted";

const RESPONSE_KIND_DISPLAY: Record<
  NonNullable<PipelineStepRecord["responseKind"]>,
  { text: string; tone: ResponseKindTone }
> = {
  handoff: { text: "Handed off", tone: "success" },
  "handoff-blocked": { text: "Reported blocked", tone: "warning" },
  "handoff-missing": { text: "No handoff", tone: "warning" },
  "handoff-invalid": { text: "Invalid handoff", tone: "warning" },
  "user-ask": { text: "Asked you", tone: "warning" },
  error: { text: "Error", tone: "danger" },
  cancelled: { text: "Cancelled", tone: "muted" },
  delegate: { text: "Delegated", tone: "muted" },
};

/**
 * Display text + semantic tone for a step execution's
 * `PipelineStepRecord.responseKind` — backs the run view's history-row chip.
 * `null`/`undefined` (an older run recorded before `responseKind` existed,
 * or a still-in-flight record) yields `null`, telling the caller to render
 * no chip at all rather than a placeholder.
 */
export function responseKindLabel(
  kind: PipelineStepRecord["responseKind"] | null | undefined,
): { text: string; tone: ResponseKindTone } | null {
  if (!kind) return null;
  return RESPONSE_KIND_DISPLAY[kind] ?? null;
}

/**
 * Run-view chip for a history record whose accepted handoff was written by a
 * DIFFERENT run than the one the runner settled — e.g. a continuation run
 * that displaced the settled one and carried the real `<handoff>` block.
 * Returns `null` (render nothing) unless the runner flagged
 * `handoffFromOtherRun` AND recorded the supplying `handoffRunId`; rows saved
 * before the breadcrumb existed carry neither field and therefore read null.
 * `text` shows the first 8 characters of the run id, `title` the full id.
 */
export function handoffSourceChip(r: PipelineStepRecord): { text: string; title: string } | null {
  if (!r.handoffFromOtherRun || !r.handoffRunId) return null;
  return { text: `Handoff from run ${r.handoffRunId.slice(0, 8)}`, title: r.handoffRunId };
}

/**
 * True exactly while the CURRENTLY ACTIVE execution of `stepId` has already
 * received the runner's one automatic "no valid handoff yet" reminder turn
 * (its `run.history` record — pushed at launch, before the execution
 * settles — carries a non-null `reminder`) and hasn't settled yet. `false`
 * once that execution ends (a later, unreminded record supersedes it, or
 * the step is no longer in `run.active` at all) or if it was never
 * reminded. Matches the record by BOTH `stepId` and the active entry's
 * `taskId` so a step that's cycled (several `run.history` records share a
 * `stepId`) always reads the in-progress execution's own record, not an
 * earlier generation's.
 */
export function stepReminded(run: PipelineRunState | null | undefined, stepId: string): boolean {
  if (!run) return false;
  const activeEntry = run.active.find((a) => a.stepId === stepId);
  if (!activeEntry) return false;

  let latest: PipelineStepRecord | null = null;
  for (const record of run.history) {
    if (record.stepId === stepId && record.taskId === activeEntry.taskId) latest = record;
  }
  return !!latest?.reminder;
}
