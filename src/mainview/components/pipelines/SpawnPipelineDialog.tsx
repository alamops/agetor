import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Workflow } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Picker, type PickerItem } from "@/components/ui/picker";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { PIPELINE_LIMITS, type Pipeline, type TaskRepository } from "../../../shared/types.ts";

const TITLE_ID = "spawn-pipeline-title";
const PIPELINE_FIELD_ID = "spawn-pipeline-pipeline";
const WORKSPACE_FIELD_ID = "spawn-pipeline-workspace";
const REPO_FIELD_ID = "spawn-pipeline-repo";
const NOTE_FIELD_ID = "spawn-pipeline-note";
const START_FIELD_ID = "spawn-pipeline-start";

export interface SpawnPipelineChoice {
  pipeline: string;
  workspace: "shared" | "fresh";
  repository?: string;
  note?: string;
  start: boolean;
}

export interface SpawnPipelineDialogProps {
  open: boolean;
  onClose: () => void;
  /** The source run's repositories (multi-repository task); empty for one. */
  repositories: TaskRepository[];
  /** The source run is running now: a shared-workspace run can't start yet. */
  sourceRunning: boolean;
  busy: boolean;
  onConfirm: (choice: SpawnPipelineChoice) => void;
}

/**
 * Start a separate pipeline from this run (docs/architecture/pipelines.md
 * § Start another pipeline): a new pipeline task with the source's goal plus a
 * note, in this run's workspace or a fresh worktree.
 */
export function SpawnPipelineDialog({ open, onClose, repositories, sourceRunning, busy, onConfirm }: SpawnPipelineDialogProps) {
  const [pipelines, setPipelines] = useState<Pipeline[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pipelineId, setPipelineId] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<"shared" | "fresh">("shared");
  const [repo, setRepo] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [start, setStart] = useState(true);

  // Each open reloads the pipelines and resets the form.
  useEffect(() => {
    if (!open) return;
    setPipelineId(null);
    setWorkspace("shared");
    setRepo(repositories[0]?.name ?? null);
    setNote("");
    setStart(!sourceRunning);
    setLoadError(null);
    let cancelled = false;
    api.listPipelines().then(
      (list) => {
        if (!cancelled) setPipelines(list);
      },
      () => {
        if (!cancelled) setLoadError("Couldn't load the pipelines.");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open]);

  const items = useMemo<PickerItem[]>(
    () =>
      (pipelines ?? []).map((p) => ({
        value: p.id,
        label: p.name,
        hint: p.description || undefined,
        testId: "spawn-pipeline-option",
      })),
    [pipelines],
  );
  const repoItems = useMemo<PickerItem[]>(
    () => repositories.map((r) => ({ value: r.name, label: r.name, hint: r.path })),
    [repositories],
  );

  if (!open) return null;
  const chosen = pipelines?.find((p) => p.id === pipelineId) ?? null;
  const sharedBlocked = workspace === "shared" && start && sourceRunning;
  const needsRepo = workspace === "fresh" && repositories.length > 1 && !repo;
  const trimmedNote = note.trim();
  const confirm = () => {
    if (!chosen || sharedBlocked || needsRepo) return;
    onConfirm({
      pipeline: chosen.id,
      workspace,
      ...(workspace === "fresh" && repositories.length > 0 && repo ? { repository: repo } : {}),
      ...(trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      start,
    });
  };

  return createPortal(
    <Dialog open={open} onClose={onClose} labelledBy={TITLE_ID} className="w-full max-w-md p-0">
      <div data-testid="spawn-pipeline-dialog" className="flex flex-col">
        <header className="border-b border-border/60 p-3">
          <h2 id={TITLE_ID} className="text-sm font-semibold">
            Start another pipeline
          </h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Creates a separate pipeline task with this run's goal and your note. This run is left as it is.
          </p>
        </header>
        <div className="space-y-3 p-3">
          <Field controlId={PIPELINE_FIELD_ID}>
            <FieldLabel id={`${PIPELINE_FIELD_ID}-label`}>Pipeline</FieldLabel>
            <Picker
              id={PIPELINE_FIELD_ID}
              labelId={`${PIPELINE_FIELD_ID}-label`}
              testId="spawn-pipeline-picker"
              value={pipelineId}
              onChange={setPipelineId}
              items={items}
              searchable={items.length > 6}
              emptyLabel={pipelines === null ? "Loading…" : "No pipelines."}
              placeholder={loadError ?? "Pick a pipeline"}
              disabled={busy}
            />
          </Field>
          <Field controlId={WORKSPACE_FIELD_ID}>
            <FieldLabel id={`${WORKSPACE_FIELD_ID}-label`}>Workspace</FieldLabel>
            <SegmentedControl
              aria-labelledby={`${WORKSPACE_FIELD_ID}-label`}
              testId="spawn-pipeline-workspace"
              value={workspace}
              onChange={(v) => setWorkspace(v === "fresh" ? "fresh" : "shared")}
              items={[
                { value: "shared", label: "This run's workspace", testId: "spawn-pipeline-workspace-shared" },
                { value: "fresh", label: "New worktree", testId: "spawn-pipeline-workspace-fresh" },
              ]}
              disabled={busy}
            />
            <FieldDescription>
              {workspace === "shared"
                ? "Works on the files this run left. Deleting the new task leaves the folder; deleting this run removes it."
                : "Starts from the base branch in its own worktree, like any new task."}
            </FieldDescription>
          </Field>
          {workspace === "fresh" && repositories.length > 1 && (
            <Field controlId={REPO_FIELD_ID}>
              <FieldLabel id={`${REPO_FIELD_ID}-label`}>Repository</FieldLabel>
              <Picker
                id={REPO_FIELD_ID}
                labelId={`${REPO_FIELD_ID}-label`}
                testId="spawn-pipeline-repo"
                value={repo}
                onChange={setRepo}
                items={repoItems}
                placeholder="Pick a repository"
                disabled={busy}
              />
            </Field>
          )}
          <Field controlId={NOTE_FIELD_ID}>
            <FieldLabel>Note (optional)</FieldLabel>
            <Textarea
              id={NOTE_FIELD_ID}
              data-testid="spawn-pipeline-note"
              value={note}
              maxLength={PIPELINE_LIMITS.handoffField}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Added after the goal — what this pipeline should do"
              className="min-h-[80px] text-xs"
              disabled={busy}
            />
          </Field>
          <Field controlId={START_FIELD_ID}>
            <div className="flex items-center justify-between gap-3">
              <FieldLabel>Start it now</FieldLabel>
              <Switch
                id={START_FIELD_ID}
                data-testid="spawn-pipeline-start"
                checked={start}
                onCheckedChange={setStart}
                disabled={busy}
              />
            </div>
            {sharedBlocked && (
              <FieldDescription className="text-warning">
                This run is still running in that workspace. Leave the new one in the backlog, or use a new worktree.
              </FieldDescription>
            )}
          </Field>
        </div>
        <footer className="flex justify-end gap-2 border-t border-border/60 p-3">
          <Button size="sm" variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            data-testid="spawn-pipeline-confirm"
            disabled={busy || !chosen || sharedBlocked || needsRepo}
            onClick={confirm}
            className="gap-1.5"
          >
            <Workflow className="size-3.5" aria-hidden />
            {start ? "Create and start" : "Create"}
          </Button>
        </footer>
      </div>
    </Dialog>,
    document.body,
  );
}
