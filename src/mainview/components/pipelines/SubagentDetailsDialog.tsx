import { createPortal } from "react-dom";
import { Ban, Bot, Check, ExternalLink, Loader2, Settings2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { satelliteStatusText, type SatelliteVisualState, type StepHelper, type SubagentSatellite } from "@/lib/pipelines";
import type { AgentProfile, AgentProfileSnapshot, Harness, Task } from "../../../shared/types.ts";
import { modelDisplayName } from "../../../shared/model-display.ts";

const TITLE_ID = "subagent-details-title";

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function VisualIcon({ visual }: { visual: SatelliteVisualState }) {
  if (visual === "working") return <Loader2 className="size-4 shrink-0 animate-spin text-info" aria-hidden />;
  if (visual === "done") return <Check className="size-4 shrink-0 text-success" aria-hidden />;
  if (visual === "failed") return <X className="size-4 shrink-0 text-danger" aria-hidden />;
  return <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
}

const HELPER_STATUS: Record<StepHelper["status"], { label: string; icon: typeof Check; className: string }> = {
  running: { label: "Running", icon: Loader2, className: "animate-spin text-info" },
  succeeded: { label: "Finished", icon: Check, className: "text-success" },
  failed: { label: "Failed", icon: X, className: "text-danger" },
  cancelled: { label: "Cancelled", icon: Ban, className: "text-muted-foreground" },
};

/** The helpers behind one satellite, each openable as its own task. A
 *  helper's request and error are another agent's text: plain text only. */
export function SubagentHelperList({
  helpers,
  onOpenTranscript,
}: {
  helpers: readonly StepHelper[];
  onOpenTranscript: (task: Task) => void;
}) {
  if (helpers.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="subagent-details-none">
        None launched yet.
      </p>
    );
  }
  return (
    <ul className="flex flex-col gap-1.5" data-testid="subagent-details-instances">
      {helpers.map((helper) => {
        const { label, icon: Icon, className } = HELPER_STATUS[helper.status];
        const task = helper.task;
        return (
          <li
            key={helper.taskId}
            data-testid="subagent-details-instance"
            data-task-id={helper.taskId}
            data-status={helper.status}
            className="flex items-center gap-2 rounded-md border border-border/60 px-2 py-1.5 text-xs"
          >
            <Icon className={`size-3.5 shrink-0 ${className}`} aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block truncate" title={helper.request}>{helper.request}</span>
              <span className="block text-3xs text-muted-foreground">
                {label}
                {task && ` · started ${formatClock(task.createdAt)}`}
                {helper.pendingCount > 0 && <span className="text-warning"> · waiting for your answer</span>}
              </span>
              {helper.error && (
                <span className="line-clamp-3 break-words text-3xs text-danger" data-testid="subagent-details-error">
                  {helper.error}
                </span>
              )}
            </span>
            {task && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-2xs"
                data-testid="subagent-details-open-transcript"
                data-task-id={helper.taskId}
                onClick={() => onOpenTranscript(task)}
              >
                <ExternalLink className="size-3" aria-hidden />
                Open transcript
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Details for one subagent satellite on the pipelines canvas: the persona
 * (an agent profile the step may delegate to — its harness, model, effort,
 * mode, instructions and skills, from the run's frozen snapshot or the live
 * profile), the step it hangs from and that step's cap, its current status,
 * and — in the run view — every helper task launched for that persona during
 * the current execution, each openable in its own panel.
 */
export function SubagentDetailsDialog({
  open,
  onClose,
  satellite,
  stepName,
  cap,
  profile,
  profileDeleted,
  harnesses = [],
  onOpenTranscript,
  onOpenStep,
  onOpenSettingsAgents,
}: {
  open: boolean;
  onClose: () => void;
  satellite: SubagentSatellite | null;
  stepName: string;
  /** The step's `subagents.cap` (null = no limit). */
  cap: number | null;
  profile: AgentProfileSnapshot | AgentProfile | null;
  profileDeleted: boolean;
  /** Live harness rows, to resolve a live profile's harness id to its
   *  label and kind (a frozen snapshot carries its own). */
  harnesses?: Harness[];
  /** Run view only: open a helper task's panel. */
  onOpenTranscript?: (helperTask: Task) => void;
  /** Run view only: open the step task's panel on its main stream. */
  onOpenStep?: () => void;
  /** When set, offers "Edit in Settings" for a persona that still exists. */
  onOpenSettingsAgents?: (profileId?: string) => void;
}) {
  if (!open || !satellite) return null;

  const name = profile?.name ?? (profileDeleted ? "Deleted agent" : "Unknown agent");
  const liveHarness = profile && !("harnessKind" in profile) ? harnesses.find((h) => h.id === profile.harness) : undefined;
  const harnessLabel = profile ? ("harnessLabel" in profile ? profile.harnessLabel : (liveHarness?.label ?? profile.harness)) : null;
  const harnessKind = profile ? ("harnessKind" in profile ? profile.harnessKind : (liveHarness?.kind ?? null)) : null;
  const instructions = (profile?.instructions ?? "").trim();
  const skills = profile?.skills ?? [];

  return createPortal(
    <Dialog open={open} onClose={onClose} labelledBy={TITLE_ID} className="flex max-h-[85vh] w-full max-w-lg flex-col p-0">
      <div data-testid="subagent-details-dialog" data-visual={satellite.visual} className="flex min-h-0 flex-1 flex-col">
        <header className="flex items-start justify-between gap-3 border-b border-border/60 p-3">
          <div className="min-w-0">
            <div id={TITLE_ID} className="flex items-center gap-2 text-sm font-semibold">
              <VisualIcon visual={satellite.visual} />
              <span className="truncate" data-testid="subagent-details-name">{name}</span>
              {profileDeleted && (
                <span className="text-xs font-normal text-warning" data-testid="subagent-details-deleted">(deleted)</span>
              )}
            </div>
            <p className="mt-1 text-[10px] text-muted-foreground" data-testid="subagent-details-status">
              {satelliteStatusText(satellite)}
            </p>
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close">
            <X className="size-4" />
          </Button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          <dl className="grid grid-cols-[auto_1fr] items-start gap-x-3 gap-y-1.5 text-xs">
            <dt className="text-muted-foreground">Delegated by</dt>
            <dd className="min-w-0">
              <span className="font-medium">{stepName}</span>
              <span className="text-muted-foreground"> · {cap == null ? "no total limit on subagents" : `at most ${cap} subagent${cap === 1 ? "" : "s"}`}</span>
            </dd>
            <dt className="text-muted-foreground">Harness</dt>
            <dd className="min-w-0">{harnessLabel ?? "—"}</dd>
            <dt className="text-muted-foreground">Model</dt>
            <dd className="min-w-0">{profile?.model ? modelDisplayName(harnessKind, profile.model) : "—"}</dd>
            <dt className="text-muted-foreground">Effort</dt>
            <dd className="min-w-0">{profile?.effort ?? "default"}</dd>
            <dt className="text-muted-foreground">Mode</dt>
            <dd className="min-w-0">{profile?.mode ?? "default"}</dd>
            <dt className="text-muted-foreground">Instructions</dt>
            <dd className="min-w-0 whitespace-pre-wrap" data-testid="subagent-details-instructions">
              {instructions || <span className="text-muted-foreground">—</span>}
            </dd>
            <dt className="text-muted-foreground">Skills</dt>
            <dd className="flex min-w-0 flex-wrap gap-1">
              {skills.length === 0 ? (
                <span className="text-muted-foreground">—</span>
              ) : (
                skills.map((skill) => (
                  <Badge key={skill} variant="outline" className="rounded-md px-1.5 py-0 font-mono text-[10px]">
                    /{skill}
                  </Badge>
                ))
              )}
            </dd>
          </dl>

          {onOpenTranscript && (
            <div className="mt-3">
              <div className="mb-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                Helpers in this execution
              </div>
              <SubagentHelperList helpers={satellite.instances} onOpenTranscript={onOpenTranscript} />
            </div>
          )}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border/60 p-3">
          {onOpenStep && (
            <Button size="sm" variant="outline" data-testid="subagent-details-open-step" onClick={onOpenStep}>
              Open step
            </Button>
          )}
          {onOpenSettingsAgents && profile && !profileDeleted && (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              data-testid="subagent-details-edit"
              onClick={() => {
                onClose();
                onOpenSettingsAgents(profile.id);
              }}
            >
              <Settings2 className="size-3.5" aria-hidden />
              Edit in Settings
            </Button>
          )}
          <Button size="sm" data-testid="subagent-details-close" onClick={onClose}>
            Close
          </Button>
        </footer>
      </div>
    </Dialog>,
    document.body,
  );
}
