import { useId, useState } from "react";
import { Bot, UserCheck, Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel, fieldDescriptionId } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { agentStops, pipelineStops } from "@/lib/crews";
import { CREW_LIMITS } from "../../../shared/crew.ts";
import type { AgentProfile, AgentStatus, Harness, Pipeline } from "../../../shared/types.ts";

export type Attachable = "pipeline" | "agent";

interface Props {
  kind: Attachable;
  /** The one that is attached already, to change its text; null to choose one. */
  id: string | null;
  /** Its text in this project; null: its own. */
  purpose: string | null;
  pipelines: Pipeline[];
  /** Every Agent: a pipeline's steps may use one that isn't attached. */
  profiles: AgentProfile[];
  /** The Agents that can still be attached. */
  selectable: AgentProfile[];
  harnesses: Harness[];
  agentStatuses: AgentStatus[];
  onClose: () => void;
  /** The project's orchestrator decides the human steps of this pipeline. */
  leadReviews: boolean;
  onSave: (id: string, purpose: string | null, leadReviews: boolean) => void;
}

const names = (list: string[]): string => list.join(", ");

/** What would make a task stop until a person acts. */
function Stops({ item, leadReviews, profiles, harnesses, agentStatuses }: { item: Pipeline | AgentProfile; leadReviews: boolean } & Pick<Props, "profiles" | "harnesses" | "agentStatuses">) {
  const signedOut = new Set(agentStatuses.filter((s) => s.loggedIn === false).map((s) => s.harnessId));
  const lines: string[] = [];
  if ("graph" in item) {
    const stops = pipelineStops(item, profiles, harnesses, signedOut);
    if (stops.human.length > 0 && !leadReviews) lines.push(`You review: ${names(stops.human)}`);
    if (stops.asks.length > 0) lines.push(`Asks before each action: ${names(stops.asks)}`);
    if (stops.cannotRun.length > 0) lines.push(`Can't run until you fix its Agent or account: ${names(stops.cannotRun)}`);
  } else {
    const stops = agentStops(item, harnesses, signedOut);
    if (stops.asks) lines.push("Asks before each action");
    if (stops.cannotRun) lines.push("Can't run now: its harness is off, gone or signed out");
  }
  if (lines.length === 0) return null;
  return (
    <Notice tone="warning" icon={<UserCheck className="size-3.5" />} data-testid="attach-stops">
      <p className="font-medium">Stops for you</p>
      <ul className="space-y-0.5">{lines.map((line) => <li key={line}>{line}</li>)}</ul>
    </Notice>
  );
}

/**
 * Attach a pipeline or an Agent to a project, or change what it is for there.
 * The text starts as its own. Left as it is, the project keeps following it;
 * changed, this project has its own.
 */
export function AttachDialog({ kind, id, purpose, pipelines, profiles, selectable, harnesses, agentStatuses, leadReviews: reviewsBefore, onClose, onSave }: Props) {
  const uid = useId();
  const [chosen, setChosen] = useState(id);
  const [text, setText] = useState<string | null>(purpose);
  const [leadReviews, setLeadReviews] = useState(reviewsBefore);
  const noun = kind === "pipeline" ? "pipeline" : "Agent";
  const all: readonly (Pipeline | AgentProfile)[] = kind === "pipeline" ? pipelines : profiles;
  const item = all.find((x) => x.id === chosen) ?? null;
  const own = item?.purpose ?? "";
  const reviews = item && "graph" in item ? item.graph.steps.filter((s) => s.type === "human").map((s) => s.name) : [];
  const choices: PickerItem[] = (kind === "pipeline" ? pipelines : selectable).map((x) => ({
    value: x.id,
    label: x.name,
    hint: "graph" in x ? `${x.graph.steps.length} step${x.graph.steps.length === 1 ? "" : "s"}` : harnesses.find((h) => h.id === x.harness)?.label,
    searchText: x.purpose,
  }));
  const save = () => {
    if (!item) return;
    const trimmed = (text ?? own).trim();
    onSave(item.id, trimmed === "" || trimmed === own.trim() ? null : trimmed, leadReviews && reviews.length > 0);
  };
  return (
    <Dialog open onClose={onClose} labelledBy={`${uid}-title`} closeOnBackdrop={false} className="flex max-h-[calc(100vh-2rem)] w-[36rem] max-w-[92vw] flex-col p-0">
      <DialogHeader>
        <div className="min-w-0">
          <DialogTitle id={`${uid}-title`} className="flex items-center gap-2">
            {kind === "pipeline" ? <Workflow className="size-4 shrink-0" aria-hidden /> : <Bot className="size-4 shrink-0" aria-hidden />}
            <span className="min-w-0 truncate">{id ? item?.name : `Attach ${kind === "pipeline" ? "a pipeline" : "an Agent"}`}</span>
          </DialogTitle>
          <DialogDescription>
            {id ? "What it's for in this project." : `Tasks of this project can then run on it.`}
          </DialogDescription>
        </div>
      </DialogHeader>
      <DialogBody className="space-y-4">
        {!id && (
          <Field controlId={`${uid}-pick`}>
            <FieldLabel>{kind === "pipeline" ? "Pipeline" : "Agent"}</FieldLabel>
            <Picker
              id={`${uid}-pick`}
              testId="attach-picker"
              value={chosen ?? ""}
              items={choices}
              searchable
              placeholder={choices.length > 0 ? `Choose ${kind === "pipeline" ? "a pipeline" : "an Agent"}…` : `Every ${noun} is attached, or there is none yet`}
              onChange={(next) => {
                setChosen(next);
                setText(null);
                setLeadReviews(false);
              }}
            />
          </Field>
        )}
        {item && (
          <>
            {"graph" in item && item.description.trim() !== "" && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-muted-foreground">Description</p>
                <p className="whitespace-pre-wrap text-sm">{item.description}</p>
              </div>
            )}
            <Field controlId={`${uid}-purpose`}>
              <FieldLabel>What it's for</FieldLabel>
              <Textarea
                id={`${uid}-purpose`}
                data-testid="attach-purpose"
                aria-describedby={fieldDescriptionId(`${uid}-purpose`)}
                value={text ?? own}
                maxLength={CREW_LIMITS.purpose}
                rows={6}
                placeholder="When to use it, and when not."
                onChange={(e) => setText(e.target.value)}
                dictate="prose"
              />
              <FieldDescription>Say when to use it and when not to. A change here is for this project only.</FieldDescription>
            </Field>
            {reviews.length > 0 && (
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <p id={`${uid}-reviews`} className="text-sm">The orchestrator decides the reviews</p>
                  <p id={`${uid}-reviews-says`} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    It accepts or returns the work at {names(reviews)} instead of you, in tasks of this project. You can still decide first.
                  </p>
                </div>
                <Switch
                  checked={leadReviews}
                  onCheckedChange={setLeadReviews}
                  aria-labelledby={`${uid}-reviews`}
                  aria-describedby={`${uid}-reviews-says`}
                  data-testid="attach-lead-reviews"
                />
              </div>
            )}
            <Stops item={item} leadReviews={leadReviews} profiles={profiles} harnesses={harnesses} agentStatuses={agentStatuses} />
          </>
        )}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={save} disabled={!item} data-testid="attach-save">{id ? "Save" : "Attach"}</Button>
      </DialogFooter>
    </Dialog>
  );
}
