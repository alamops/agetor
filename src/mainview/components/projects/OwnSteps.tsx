import { useId, useState } from "react";
import { ChevronRight, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useAgentProfiles } from "@/lib/agent-profiles";
import { api } from "@/lib/api";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { updateCrew, useCrews } from "@/lib/crews";
import { usePipelines } from "@/lib/pipelines";
import { renderLinkified } from "@/lib/linkify";
import { OWN_STEPS_NAME, ownStepsOf, sameSteps, stepRows } from "../../../shared/crew-steps.ts";
import { isHumanStep } from "../../../shared/pipeline.ts";
import { PIPELINE_LIMITS, type PipelineGraph, type Task } from "../../../shared/types.ts";

/** The steps the orchestrator put together for a task, under its card in the
 *  chat. Nothing for a task on a pipeline or an Agent. */
export function OwnSteps({ task }: { task: Task }) {
  const graph = ownStepsOf(task);
  const { profiles, loaded } = useAgentProfiles();
  const headingId = useId();
  if (!graph) return null;
  const agentName = (id: string | null) => profiles.find((p) => p.id === id)?.name ?? (loaded ? "a deleted Agent" : "");
  return (
    <section aria-labelledby={headingId} className="rounded-md border border-border/60 px-2 py-1.5 text-xs" data-testid="own-steps">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h4 id={headingId} className="flex items-center gap-1.5 font-medium">
          <Workflow className="size-3.5 shrink-0 text-info" aria-hidden />
          {OWN_STEPS_NAME}
        </h4>
        <SaveSteps task={task} variant="ghost" />
      </div>
      <ol className="space-y-0.5">
        {stepRows(graph).map((row, i) => (
          <li key={row[0]!.id} className="flex gap-1.5">
            <span aria-hidden className="w-4 shrink-0 py-0.5 text-right tabular-nums text-muted-foreground">{i + 1}</span>
            <div className="min-w-0 flex-1">
              {row.map((step) => (
                <details key={step.id} className="group">
                  <summary className="flex cursor-pointer list-none items-start gap-1 rounded-sm py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <ChevronRight className="mt-0.5 size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none" aria-hidden />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {step.name}
                      <span className="text-muted-foreground"> · {isHumanStep(step) ? "you review" : agentName(step.agentProfileId)}</span>
                    </span>
                  </summary>
                  <p className="whitespace-pre-wrap pb-1 pl-4 text-muted-foreground [overflow-wrap:anywhere]">{step.instructions ? renderLinkified(step.instructions) : "No instructions of its own."}</p>
                </details>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Makes a pipeline of a task's own steps, or says which one was made of them. */
export function SaveSteps({ task, variant }: { task: Task | null; variant: "ghost" | "outline" }) {
  const graph = task && ownStepsOf(task);
  const { pipelines } = usePipelines({ enabled: graph !== null });
  const [open, setOpen] = useState(false);
  if (!task || !graph) return null;
  const saved = pipelines.find((p) => sameSteps(p.graph, graph));
  return (
    <>
      {saved && !open ? (
        <span className="min-w-0 max-w-[14rem] truncate text-xs text-muted-foreground" title={`Saved as ${saved.name}`} data-testid="own-steps-saved">Saved as {saved.name}</span>
      ) : (
        <Button size="sm" variant={variant} className={variant === "ghost" ? "h-7 text-xs" : undefined} onClick={() => setOpen(true)} data-testid="own-steps-save">
          Save as pipeline
        </Button>
      )}
      {open && <SaveDialog task={task} graph={graph} onClose={() => setOpen(false)} />}
    </>
  );
}

function SaveDialog({ task, graph, onClose }: { task: Task; graph: PipelineGraph; onClose: () => void }) {
  const uid = useId();
  const crew = useCrews().crews.find((c) => c.id === task.crewId) ?? null;
  const { refresh } = usePipelines({ enabled: false });
  const [name, setName] = useState(task.title.slice(0, PIPELINE_LIMITS.name));
  const [purpose, setPurpose] = useState((task.crewReason ?? "").slice(0, PIPELINE_LIMITS.purpose));
  const [attach, setAttach] = useState(true);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Made, but not attached: trying again must not make a second one.
  const [madeId, setMadeId] = useState<string | null>(null);
  const attaches = crew !== null && attach;

  // Words still being transcribed into "What it's for" wait for the request (docs/architecture/dictation.md).
  const submitScope = useSubmitScope();
  const save = (): Promise<void> => submitScope.track(saveNow);
  const saveNow = async () => {
    setSaving(true);
    setFailed(null);
    let id = madeId;
    try {
      if (id === null) {
        id = (await api.createPipeline({ name: name.trim(), purpose: purpose.trim(), graph })).id;
        setMadeId(id);
        void refresh();
      }
      if (attaches && !crew.pipelines.some((p) => p.pipelineId === id)) {
        await updateCrew(crew.id, { pipelines: [...crew.pipelines, { pipelineId: id, purpose: null, leadReviews: false }] });
      }
      onClose();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setFailed(id === null ? `Not saved: ${why}` : `The pipeline is saved, but not attached to the project: ${why}`);
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={onClose} labelledBy={`${uid}-title`} closeOnBackdrop={false} className="flex max-h-[calc(100vh-2rem)] w-[32rem] max-w-[92vw] flex-col p-0">
      <DialogHeader>
        <div className="min-w-0">
          <DialogTitle id={`${uid}-title`}>Save as pipeline</DialogTitle>
          <DialogDescription>Other tasks can then run on the same {graph.steps.length === 1 ? "step" : `${graph.steps.length} steps`}. You can change them under Pipelines.</DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody>
        <div ref={submitScope.ref} className="space-y-4">
          <Field controlId={`${uid}-name`}>
            <FieldLabel>Name</FieldLabel>
            <Input id={`${uid}-name`} data-testid="own-steps-name" value={name} maxLength={PIPELINE_LIMITS.name} disabled={madeId !== null} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field controlId={`${uid}-purpose`}>
            <FieldLabel>What it's for</FieldLabel>
            <Textarea
              id={`${uid}-purpose`}
              data-testid="own-steps-purpose"
              aria-describedby={fieldDescriptionId(`${uid}-purpose`)}
              value={purpose}
              maxLength={PIPELINE_LIMITS.purpose}
              rows={4}
              disabled={madeId !== null}
              onChange={(e) => setPurpose(e.target.value)}
              dictate="prose"
            />
            <FieldDescription>Say when to use it and when not to. The orchestrator chooses by this text.</FieldDescription>
          </Field>
          {crew && (
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p id={`${uid}-attach`} className="text-sm [overflow-wrap:anywhere]">Attach it to {crew.name}</p>
                <p id={`${uid}-attach-says`} className="text-xs text-muted-foreground">Its orchestrator can then use it for the next task of this kind.</p>
              </div>
              <Switch checked={attach} onCheckedChange={setAttach} aria-labelledby={`${uid}-attach`} aria-describedby={`${uid}-attach-says`} data-testid="own-steps-attach" />
            </div>
          )}
          {failed && <Notice tone="danger" data-testid="own-steps-error">{failed}</Notice>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>{madeId === null ? "Cancel" : "Close"}</Button>
        <Button onClick={() => void save()} disabled={name.trim() === ""} blocked={saving} data-testid="own-steps-confirm">{madeId === null ? "Save" : "Attach"}</Button>
      </DialogFooter>
    </Dialog>
  );
}
