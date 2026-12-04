import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { Textarea } from "@/components/ui/textarea";
import { PIPELINE_LIMITS, type AgentProfileSnapshot, type PipelineGraph } from "../../../shared/types.ts";
import { isHumanStep, resolveStartStep } from "../../../shared/pipeline.ts";

const TITLE_ID = "restart-from-step-title";
const STEP_FIELD_ID = "restart-from-step-step";
const NOTE_FIELD_ID = "restart-from-step-note";

export interface RestartFromStepDialogProps {
  open: boolean;
  onClose: () => void;
  /** The graph the run view shows: the run's snapshot, else the live pipeline's. */
  graph: PipelineGraph | null;
  /** The run snapshot's profiles, for each step's agent name. Empty before a first run. */
  profiles: Record<string, AgentProfileSnapshot>;
  busy: boolean;
  /** `from` is the chosen step's NAME (the core re-resolves it against a fresh
   *  snapshot of the pipeline, where step ids may differ), or undefined for the
   *  start step. */
  onConfirm: (choice: { from?: string; note?: string }) => void;
}

/**
 * Restart a pipeline run from any agent step (docs/architecture/pipelines.md
 * § Run from a step): pick the step, optionally leave a note that reaches it as
 * human feedback. Human review steps can't begin a run, so they aren't offered.
 */
export function RestartFromStepDialog({ open, onClose, graph, profiles, busy, onConfirm }: RestartFromStepDialogProps) {
  const startStep = graph ? resolveStartStep(graph) : null;
  const items = useMemo<PickerItem[]>(
    () =>
      (graph?.steps ?? [])
        .filter((s) => !isHumanStep(s))
        .map((s) => {
          const agent = s.agentProfileId ? profiles[s.agentProfileId]?.name : undefined;
          const isStart = s.id === startStep?.id;
          return {
            value: s.id,
            label: s.name,
            hint: [isStart ? "Start step" : null, agent && agent !== s.name ? agent : null].filter(Boolean).join(" · ") || undefined,
            searchText: agent,
            testId: "restart-from-step-option",
          };
        }),
    [graph, profiles, startStep?.id],
  );
  const [stepId, setStepId] = useState<string | null>(startStep?.id ?? null);
  const [note, setNote] = useState("");

  // Each open starts from the start step with an empty note.
  useEffect(() => {
    if (!open) return;
    setStepId(startStep?.id ?? items[0]?.value ?? null);
    setNote("");
  }, [open]);

  if (!open) return null;
  const chosen = graph?.steps.find((s) => s.id === stepId) ?? null;
  const trimmedNote = note.trim();
  const confirm = () => {
    if (!chosen) return;
    onConfirm({
      ...(chosen.id !== startStep?.id ? { from: chosen.name } : {}),
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    });
  };

  return createPortal(
    <Dialog open={open} onClose={onClose} labelledBy={TITLE_ID} className="w-full max-w-md p-0">
      <div data-testid="restart-from-step-dialog" className="flex flex-col">
        <header className="border-b border-border/60 p-3">
          <h2 id={TITLE_ID} className="text-sm font-semibold">
            Restart this pipeline
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Starts a fresh run from the step you pick. Previous run history will be cleared; files the steps left in
            the worktree stay.
          </p>
        </header>
        <div className="space-y-3 p-3">
          <Field controlId={STEP_FIELD_ID}>
            <FieldLabel id={`${STEP_FIELD_ID}-label`}>Start from</FieldLabel>
            <Picker
              id={STEP_FIELD_ID}
              labelId={`${STEP_FIELD_ID}-label`}
              testId="restart-from-step-picker"
              value={stepId}
              onChange={setStepId}
              items={items}
              searchable={items.length > 6}
              emptyLabel="No matches."
              placeholder="Pick a step"
              disabled={busy}
            />
            <FieldDescription>Human review steps can't start a run.</FieldDescription>
          </Field>
          <Field controlId={NOTE_FIELD_ID}>
            <FieldLabel>Note for that step (optional)</FieldLabel>
            <Textarea
              id={NOTE_FIELD_ID}
              data-testid="restart-from-step-note"
              value={note}
              maxLength={PIPELINE_LIMITS.handoffField}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What to change or focus on — the agent reads it as human review feedback"
              className="min-h-[80px] text-xs"
              disabled={busy}
            />
          </Field>
        </div>
        <footer className="flex justify-end gap-2 border-t border-border/60 p-3">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="destructive"
            data-testid="restart-from-step-confirm"
            disabled={busy || !chosen}
            onClick={confirm}
            className="gap-1.5"
          >
            <RotateCcw className="size-3.5" aria-hidden />
            Restart
          </Button>
        </footer>
      </div>
    </Dialog>,
    document.body,
  );
}
