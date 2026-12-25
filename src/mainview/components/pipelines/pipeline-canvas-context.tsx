import { createContext, useContext } from "react";
import type { AgentProfile, AgentProfileSnapshot, Harness } from "../../../shared/types.ts";

/** What {@link StepNode} needs to render one step's agent chip, resolved by
 *  whichever canvas (editor or run view) currently owns the lookup. */
export interface StepProfileResolution {
  profile: AgentProfileSnapshot | AgentProfile | null;
  /** The step names a profile id that no longer resolves. */
  profileDeleted: boolean;
}

export interface PipelineCanvasContextValue {
  /** The steps the graph starts with: its start step, then those beside it. */
  startStepIds: readonly string[];
  resolveProfile: (agentProfileId: string | null) => StepProfileResolution;
  /** Live harness rows. A live {@link AgentProfile} carries only its harness
   *  id, so the agent chip needs these to show the harness's own icon and
   *  label (a frozen snapshot carries its own). Empty until loaded. */
  harnesses: Harness[];
}

const DEFAULT_CONTEXT_VALUE: PipelineCanvasContextValue = {
  startStepIds: [],
  resolveProfile: () => ({ profile: null, profileDeleted: false }),
  harnesses: [],
};

/**
 * Carries per-canvas lookups (start step, agent-profile resolution) to every
 * {@link StepNode} WITHOUT them being part of a node's own `data` — the
 * whole point (review M11): a profiles refetch, or a change of the start,
 * would otherwise force every node's `data` object to a new identity on the
 * SAME render, and React Flow interprets that as a reason to re-measure
 * every node (root cause of the "trying to drag a node that is not
 * initialized" warning / a sibling node getting stuck `visibility: hidden`
 * — pinned by `e2e/pipelines-editor.spec.ts`'s "New agent… inline creation
 * on one step does not leave a sibling step node stuck unclickable" test).
 * A context value's identity is free to change every render; only the
 * consuming `StepNode` components re-render, and React Flow never sees it.
 */
export const PipelineCanvasContext = createContext<PipelineCanvasContextValue>(DEFAULT_CONTEXT_VALUE);

export function usePipelineCanvasContext(): PipelineCanvasContextValue {
  return useContext(PipelineCanvasContext);
}
