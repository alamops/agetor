import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { SearchSelect } from "@/components/ui/search-select";
import { MultiSearchSelect, type MultiSearchSelectItem } from "@/components/ui/multi-search-select";
import { useConfirm } from "@/components/ui/confirm";
import { cn } from "@/lib/utils";
import { outgoingSteps } from "../../../shared/pipeline.ts";
import { PIPELINE_LIMITS } from "../../../shared/types.ts";
import type { AgentProfile, Harness, PipelineGraph, PipelineStep } from "../../../shared/types.ts";
import { AgentProfilePicker } from "../kanban/AgentProfilePicker";
import { AgentProfileFormDialog } from "../kanban/AgentProfileFormDialog";

interface StepPanelProps {
  step: PipelineStep;
  graph: PipelineGraph;
  profiles: AgentProfile[];
  harnesses: Harness[];
  onChange: (step: PipelineStep) => void;
  onConnect: (toId: string) => void;
  onEdgeLabel: (edgeId: string, label: string) => void;
  onRemoveEdge: (edgeId: string) => void;
  onSetStart: () => void;
  /** Start this step together with the start step, or no longer. */
  onStartWith: (on: boolean) => void;
  onDelete: () => void;
  onProfilesChanged: () => void;
  /**
   * False while the page this panel sits in plays its exit animation (`useIsPresent()` of the editor, which this panel cannot
   * read itself: inside it the hook answers for the panel's own AnimatePresence). The instructions box then takes no
   * dictation, so words that land during the fade end behind Copy instead of in a page that is going away (R4-S1).
   */
  present?: boolean;
  className?: string;
}

/**
 * The canvas editor's right-hand side panel for the selected step — name,
 * instructions, agent profile (+ inline "New agent…"), subagent delegation
 * (profiles + cap), transition/join behavior, outgoing connections, and
 * step-level actions (set start, delete). See `docs/plans/pipelines.md` T5.
 */
export function StepPanel({
  step,
  graph,
  profiles,
  harnesses,
  onChange,
  onConnect,
  onEdgeLabel,
  onRemoveEdge,
  onSetStart,
  onStartWith,
  onDelete,
  onProfilesChanged,
  present = true,
  className,
}: StepPanelProps) {
  const confirm = useConfirm();
  const [newAgentOpen, setNewAgentOpen] = useState(false);

  const subagentItems: MultiSearchSelectItem[] = profiles
    .filter((p) => p.id !== step.agentProfileId)
    .map((p) => ({ value: p.id, label: p.name, hint: p.harness }));

  const connectItems = graph.steps
    .filter((s) => s.id !== step.id)
    .map((s) => ({ value: s.id, label: s.name }));

  const outgoing = outgoingSteps(graph, step.id);
  const isStart = graph.startStepId === step.id;
  const startsBeside = graph.startWith?.includes(step.id) ?? false;
  const startName = graph.steps.find((s) => s.id === graph.startStepId)?.name;
  const human = step.type === "human";

  const capUnlimited = step.subagents.cap == null;

  /** Switch this step between an agent step and a human review gate. A
   *  human step has no agent/subagents and `join: "any"` (exactly one
   *  incoming edge makes join moot), so switching clears them; switching
   *  back leaves the step agent-less until an Agent is picked. */
  const setType = (type: "agent" | "human") => {
    if (type === "human") {
      onChange({ ...step, type, agentProfileId: null, subagents: { profileIds: [], cap: null }, browserOff: undefined, join: "any" });
    } else {
      onChange({ ...step, type: "agent" });
    }
  };

  const handleDelete = async () => {
    const ok = await confirm({
      title: `Delete step "${step.name}"?`,
      description: "This removes the step and every connection to or from it. This can't be undone.",
      confirmLabel: "Delete step",
      variant: "destructive",
    });
    if (ok) onDelete();
  };

  return (
    <div data-testid="pipeline-step-panel" className={cn("flex h-full flex-col gap-4 overflow-y-auto p-4", className)}>
      <div>
        <span className="text-xs font-medium text-muted-foreground">Step type</span>
        <div data-testid="pipeline-step-type" role="radiogroup" className="mt-1 flex flex-col gap-1.5">
          <RadioRow
            testId="pipeline-step-type-agent"
            checked={!human}
            onSelect={() => setType("agent")}
            label="Agent — runs an agent profile"
          />
          <RadioRow
            testId="pipeline-step-type-human"
            checked={human}
            onSelect={() => setType("human")}
            label="Human — pauses for your review"
          />
        </div>
      </div>

      <div>
        <label className="text-xs font-medium text-muted-foreground" htmlFor="pipeline-step-name-input">
          Step name
        </label>
        <Input
          id="pipeline-step-name-input"
          data-testid="pipeline-step-name"
          value={step.name}
          maxLength={PIPELINE_LIMITS.stepName}
          onChange={(e) => onChange({ ...step, name: e.target.value })}
          className="mt-1"
        />
      </div>

      <div>
        <label className="text-xs font-medium text-muted-foreground" htmlFor="pipeline-step-instructions-input">
          {human ? "What to check" : "Instructions"}
        </label>
        <Textarea
          id="pipeline-step-instructions-input"
          data-testid="pipeline-step-instructions"
          value={step.instructions}
          maxLength={PIPELINE_LIMITS.instructions}
          onChange={(e) => onChange({ ...step, instructions: e.target.value })}
          className="min-h-[120px]"
          wrapperClassName="mt-1"
          dictate={present ? "prose" : null}
          placeholder={human ? "What should the reviewer check before accepting?" : "What should this step do?"}
        />
      </div>

      {!human && (
        <div>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">Agent</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="pipeline-step-new-agent"
              className="h-6 gap-1 px-1.5 text-xs"
              onClick={() => setNewAgentOpen(true)}
            >
              <Plus className="size-3" aria-hidden />
              New agent…
            </Button>
          </div>
          <AgentProfilePicker
            value={step.agentProfileId}
            onChange={(id) => onChange({ ...step, agentProfileId: id })}
            profiles={profiles}
            harnesses={harnesses}
            className="mt-1"
          />
          <AgentProfileFormDialog
            open={newAgentOpen}
            profileId={null}
            onClose={() => setNewAgentOpen(false)}
            onSaved={(profile) => {
              onProfilesChanged();
              onChange({ ...step, agentProfileId: profile.id });
              setNewAgentOpen(false);
            }}
          />
        </div>
      )}

      {!human && (
        <div>
          <span className="text-xs font-medium text-muted-foreground">Subagents this step may delegate to</span>
          <div data-testid="pipeline-step-subagents" className="mt-1">
            <MultiSearchSelect
              values={step.subagents.profileIds}
              onChange={(profileIds) => onChange({ ...step, subagents: { ...step.subagents, profileIds } })}
              items={subagentItems}
              emptyLabel="No subagents allowed"
              placeholder="Search agents…"
            />
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Switch
              data-testid="pipeline-step-cap-unlimited"
              checked={capUnlimited}
              onCheckedChange={(checked) =>
                onChange({ ...step, subagents: { ...step.subagents, cap: checked ? null : 1 } })
              }
            />
            <span className="text-xs text-muted-foreground">No total limit</span>
            {!capUnlimited && (
              <Input
                type="number"
                min={1}
                max={PIPELINE_LIMITS.subagentCap}
                data-testid="pipeline-step-cap"
                value={step.subagents.cap ?? 1}
                onChange={(e) => {
                  // Clamp into the server's own accepted range so a typed
                  // value can't make Save fail validation later.
                  const n = Math.min(PIPELINE_LIMITS.subagentCap, Math.max(1, Math.floor(Number(e.target.value) || 1)));
                  onChange({ ...step, subagents: { ...step.subagents, cap: n } });
                }}
                className="h-7 w-20"
              />
            )}
          </div>
        </div>
      )}

      {!human && (
        <div>
          <div className="flex items-center gap-2">
            <Switch
              id="pipeline-step-browser-input"
              data-testid="pipeline-step-browser"
              checked={!step.browserOff}
              onCheckedChange={(on) => onChange({ ...step, browserOff: on ? undefined : true })}
            />
            <label className="text-xs text-muted-foreground" htmlFor="pipeline-step-browser-input">
              May use the browser and simulators
            </label>
          </div>
          {!step.browserOff && profiles.some((p) => p.id === step.agentProfileId && p.browserOff) && (
            <p data-testid="pipeline-step-browser-agent-off" className="mt-1 text-xs text-muted-foreground">
              It's switched off for this Agent.
            </p>
          )}
        </div>
      )}

      <div>
        <span className="text-xs font-medium text-muted-foreground">After this step</span>
        <div data-testid="pipeline-step-transition" role="radiogroup" className="mt-1 flex flex-col gap-1.5">
          <RadioRow
            testId="pipeline-step-transition-choose"
            checked={step.transition === "choose"}
            onSelect={() => onChange({ ...step, transition: "choose" })}
            label={human ? "Let the reviewer choose one next step" : "Let the agent choose one next step"}
          />
          <RadioRow
            testId="pipeline-step-transition-choose-some"
            checked={step.transition === "choose-some"}
            onSelect={() => onChange({ ...step, transition: "choose-some" })}
            label={human ? "Let the reviewer choose one or more next steps" : "Let the agent choose one or more next steps"}
          />
          <RadioRow
            testId="pipeline-step-transition-all"
            checked={step.transition === "all"}
            onSelect={() => onChange({ ...step, transition: "all" })}
            label="Run all next steps in parallel"
          />
        </div>
        {step.transition !== "choose" && (
          <p className="mt-1 text-xs text-warning">
            Parallel steps share this pipeline's worktree — keep their scopes disjoint.
          </p>
        )}
      </div>

      {!human && (
        <div>
          <span className="text-xs font-medium text-muted-foreground">Start when</span>
          <div data-testid="pipeline-step-join" role="radiogroup" className="mt-1 flex flex-col gap-1.5">
            <RadioRow
              testId="pipeline-step-join-any"
              checked={step.join === "any"}
              onSelect={() => onChange({ ...step, join: "any" })}
              label="Any incoming step finishes"
            />
            <RadioRow
              testId="pipeline-step-join-all"
              checked={step.join === "all"}
              onSelect={() => onChange({ ...step, join: "all" })}
              label="All incoming steps have finished"
            />
          </div>
        </div>
      )}

      <div>
        <span className="text-xs font-medium text-muted-foreground">Connect to…</span>
        <div data-testid="pipeline-step-connect" className="mt-1">
          <SearchSelect
            value=""
            onChange={(toId) => onConnect(toId)}
            items={connectItems}
            placeholder="Pick a step to connect to"
            emptyLabel="Connect to another step…"
          />
        </div>
        {outgoing.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1.5">
            {outgoing.map(({ step: target, edge }) => (
              <li key={edge.id} className="flex items-center gap-1.5" data-testid="pipeline-step-edge-row">
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={target.name}>
                  → {target.name}
                </span>
                <Input
                  value={edge.label}
                  placeholder="label"
                  maxLength={PIPELINE_LIMITS.edgeLabel}
                  onChange={(e) => onEdgeLabel(edge.id, e.target.value)}
                  className="h-7 w-24 text-xs"
                  data-testid="pipeline-step-edge-label"
                />
                <button
                  type="button"
                  title="Remove connection"
                  data-testid="pipeline-step-edge-remove"
                  onClick={() => onRemoveEdge(edge.id)}
                  className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent/40 hover:text-danger"
                >
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-auto flex flex-col gap-2 border-t border-border pt-3">
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="pipeline-step-set-start"
          disabled={isStart || human}
          title={human ? "A human step can't be the start step" : undefined}
          onClick={onSetStart}
        >
          {isStart ? "Start step" : "Set as start"}
        </Button>
        {!isStart && !human && startName !== undefined && (
          <label className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">Start side by side with “{startName}”</span>
            <Switch checked={startsBeside} onCheckedChange={onStartWith} data-testid="pipeline-step-start-with" aria-label={`Start side by side with ${startName}`} />
          </label>
        )}
        <Button
          type="button"
          variant="destructive"
          size="sm"
          data-testid="pipeline-step-delete"
          onClick={handleDelete}
        >
          Delete step
        </Button>
      </div>
    </div>
  );
}

function RadioRow({
  testId,
  checked,
  onSelect,
  label,
}: {
  testId: string;
  checked: boolean;
  onSelect: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      data-testid={testId}
      onClick={onSelect}
      className={cn(
        "flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors",
        checked ? "border-info bg-info/10 text-foreground" : "border-border text-muted-foreground hover:bg-accent/40",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
          checked ? "border-info" : "border-muted-foreground",
        )}
      >
        {checked && <span className="size-1.5 rounded-full bg-info" />}
      </span>
      {label}
    </button>
  );
}
