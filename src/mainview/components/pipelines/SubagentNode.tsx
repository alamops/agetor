import { memo } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { Bot, Check, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { AWAITING_RING_CLASS, awaitingLabel } from "@/lib/awaiting";
import { AwaitingGlow } from "@/components/ui/awaiting-glow";
import { SUBAGENT_NODE_WIDTH, type SatelliteVisualState, type SubagentFlowNode } from "@/lib/pipelines";
import { usePipelineCanvasContext } from "./pipeline-canvas-context";

/**
 * The pipelines canvas's `"subagent"` node: one small satellite per persona
 * a step may delegate to (`step.subagents.profileIds`), hanging beneath the
 * step it belongs to (a React Flow child via `parentId`, so it follows the
 * step when dragged) and linked to it by a {@link SubagentEdge}. In the
 * editor it's static configuration; in the run view `data.visual` follows the
 * helper tasks launched for that persona (`subagentSatellites` in
 * `@/lib/pipelines`), and a helper with a pending question gives it the same
 * amber attention look a step node wears.
 *
 * The persona's name/harness come from {@link usePipelineCanvasContext}'s
 * `resolveProfile`, not node `data`, for the same reason `StepNode`'s do:
 * a profiles refetch must never change a node object's identity.
 */
const VISUAL_CLASSES: Record<SatelliteVisualState, string> = {
  idle: "border-dashed border-border text-muted-foreground",
  // Outline-based pulse (see StepNode's `active` class / tailwind.config.js)
  // so it never fights a box-shadow ring.
  working: "border-info outline outline-2 outline-info text-foreground animate-pipeline-pulse",
  done: "border-success text-foreground",
  failed: "border-danger text-foreground",
};

const VISUAL_TITLES: Record<SatelliteVisualState, string> = {
  idle: "this step may delegate to it",
  working: "working now",
  done: "finished",
  failed: "failed",
};

function SubagentNodeImpl({ data }: NodeProps<SubagentFlowNode>) {
  const { stepId, profileId, visual = "idle", instanceCount = 0, pendingCount = 0 } = data;
  const { resolveProfile, harnesses } = usePipelineCanvasContext();
  const { profile, profileDeleted } = resolveProfile(profileId);
  const name = profile?.name ?? (profileDeleted ? "Deleted agent" : "Unknown agent");
  // A frozen snapshot carries `harnessLabel`; a live `AgentProfile` only its
  // harness id, resolved to the harness's label (the id while unloaded).
  const sub = profile
    ? "harnessLabel" in profile
      ? profile.harnessLabel
      : (harnesses.find((h) => h.id === profile.harness)?.label ?? profile.harness)
    : null;
  const attention = pendingCount > 0;

  return (
    <div
      data-testid="pipeline-subagent-node"
      data-step-id={stepId}
      data-profile-id={profileId}
      data-visual={visual}
      data-instance-count={instanceCount}
      data-attention={attention ? "answer" : undefined}
      title={`${name} — ${attention ? "waiting for your answer" : VISUAL_TITLES[visual]}`}
      style={{ width: SUBAGENT_NODE_WIDTH }}
      className={cn(
        "relative flex items-center gap-1.5 rounded-md border bg-card px-2 py-1.5 text-xs shadow-sm transition-colors",
        attention ? cn("border-warning text-foreground", AWAITING_RING_CLASS) : VISUAL_CLASSES[visual],
        profileDeleted && "border-danger text-danger",
      )}
    >
      <Handle
        type="target"
        id="in"
        position={Position.Top}
        isConnectable={false}
        className="!size-1.5 !border-0 !bg-muted-foreground/60"
      />
      <span className="flex size-4 shrink-0 items-center justify-center">
        {visual === "working" ? (
          <Loader2 className="size-3.5 animate-spin text-info" aria-label="Working" />
        ) : visual === "done" ? (
          <Check className="size-3.5 text-success" aria-label="Finished" />
        ) : visual === "failed" ? (
          <X className="size-3.5 text-danger" aria-label="Failed" />
        ) : (
          <Bot className="size-3.5" aria-hidden />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium leading-tight">{name}</span>
        {attention ? (
          // Takes the harness line's place: the node has no room for both.
          <span data-testid="pipeline-subagent-attention" className="block truncate text-3xs font-medium text-warning">
            {awaitingLabel(pendingCount)}
          </span>
        ) : (
          sub && <span className="block truncate text-[10px] leading-tight text-muted-foreground">{sub}</span>
        )}
      </span>
      {instanceCount > 1 && (
        <span
          data-testid="pipeline-subagent-count"
          className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground"
          title={`${instanceCount} helpers launched for this persona`}
        >
          ×{instanceCount}
        </span>
      )}
      {attention && <AwaitingGlow />}
    </div>
  );
}

export const SubagentNode = memo(SubagentNodeImpl);
