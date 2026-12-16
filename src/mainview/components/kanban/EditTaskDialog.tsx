import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, X } from "lucide-react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Notice } from "@/components/ui/notice";
import { useConfirm } from "@/components/ui/confirm";
import { api } from "@/lib/api";
import { useSubmitScope } from "@/lib/dictation/submit-scope";
import { taskDetailsDraftValid, taskDetailsPatch } from "@/lib/edit-task-details";
import { canEditTaskDetails } from "@/lib/task-card-actions";
import { TaskTypePicker } from "./TaskTypePicker";
import type { Task, TaskType } from "../../../shared/types.ts";

const TITLE_ID = "edit-task-dialog-title";
const DESCRIPTION_ID = "edit-task-dialog-description";

/**
 * Edits the user-authored part of a task — its title, prompt and type — from
 * the board or the run panel's Task details section. Only fields that actually
 * changed are PATCHed, so the task's harness, model, worktree, references and
 * every other setting survive untouched. The prompt is read by `startTask`
 * at launch time (`task.prompt` is expanded and composed there), so a saved
 * edit is what the agent receives on the next Run.
 *
 * Mounted only while open (the board and `TaskDetails` conditionally render
 * it), which freezes the form's seed values: the 2 s task poll updating the
 * row underneath never overwrites an in-progress edit.
 *
 * Portaled to `document.body` because one call site lives inside RunPanel's
 * transformed `<aside>` (see AgentProfileDetailsDialog's header for the same
 * rule).
 */
export function EditTaskDialog({
  task,
  onClose,
  onSaved,
}: {
  task: Task;
  onClose: () => void;
  /** The server's authoritative row after a successful save. */
  onSaved: (updated: Task) => void;
}) {
  const [title, setTitle] = useState(task.title);
  const [prompt, setPrompt] = useState(task.prompt);
  const [taskType, setTaskType] = useState<TaskType>(task.taskType);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const confirm = useConfirm();
  // A dictated transcript that lands while the save is in flight must survive
  // the dialog closing after the await. The scope keys it to this form's two
  // fields; without a sink it ends in the Copy notice once the form is gone.
  const submitScope = useSubmitScope<HTMLFormElement>();
  // The values the dialog opened with, never the polled task prop: a 2 s poll
  // (or another client) updating the row underneath must not shrink or grow
  // the PATCH the user's draft is compared against. Eligibility below still
  // reads the live prop.
  const [initial] = useState(() => ({ title: task.title, prompt: task.prompt, taskType: task.taskType }));
  const editable = canEditTaskDetails(task);

  // Trimmed title, untouched prompt (createTask stores the prompt verbatim).
  const draft = { title, prompt, taskType };
  const patch = taskDetailsPatch(initial, draft);
  const dirty = Object.keys(patch).length > 0;
  const valid = taskDetailsDraftValid(draft);

  const requestClose = () => {
    // Never drop a save's response on the floor — the updated row still
    // needs to reach the board through `onSaved`.
    if (saving) return;
    if (!dirty) {
      onClose();
      return;
    }
    void confirm({
      title: "Discard changes?",
      description: "Your edits to this task's title, prompt or type will be lost.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      variant: "destructive",
    }).then((ok) => {
      if (ok) onClose();
    });
  };

  // Re-check at submission, not only when the button was rendered: the task
  // can flip to running/blocked (or become archived) while the dialog is open,
  // and the PATCH must not race that.
  const save = (): Promise<void> => (canEditTaskDetails(task) ? submitScope.track(saveNow) : Promise.resolve());

  const saveNow = async () => {
    if (saving || !valid || !canEditTaskDetails(task)) return;
    // Send only what changed: the explicit promise of this surface is that
    // saving the details doesn't rewrite other task settings.
    if (!dirty) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateTask(task.id, patch.prompt !== undefined ? { ...patch, promptTyped: true } : patch);
      onSaved(updated);
      toast.success("Task details saved");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <Dialog
      open
      onClose={requestClose}
      labelledBy={TITLE_ID}
      describedBy={DESCRIPTION_ID}
      initialFocusRef={titleRef}
      className="flex max-h-[90vh] w-full max-w-2xl flex-col p-0"
    >
      <form
        ref={submitScope.ref}
        data-testid="edit-task-dialog"
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <header className="flex items-start justify-between gap-3 border-b border-border/60 p-4">
          <div className="min-w-0">
            <h2 id={TITLE_ID} className="text-sm font-semibold">Edit task details</h2>
            <p id={DESCRIPTION_ID} className="mt-1 text-2xs text-muted-foreground">
              Changes are saved to this task only. The agent receives the updated prompt the next time the task starts.
            </p>
          </div>
          <Button type="button" variant="ghost" size="icon" onClick={requestClose} aria-label="Close" disabled={saving}>
            <X className="size-4" />
          </Button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          <Field controlId="edit-task-title-input">
            <FieldLabel>Title</FieldLabel>
            <Input
              id="edit-task-title-input"
              ref={titleRef}
              data-testid="edit-task-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={saving}
              autoComplete="off"
              dictate="title"
            />
          </Field>

          <Field controlId="edit-task-prompt-input">
            <FieldLabel>Prompt</FieldLabel>
            <Textarea
              id="edit-task-prompt-input"
              data-testid="edit-task-prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              disabled={saving}
              rows={12}
              className="min-h-[220px] resize-y text-xs leading-relaxed"
              dictate="prose"
            />
            <FieldDescription>
              The task prompt sent to the agent on its next start. References and other task settings are unchanged.
            </FieldDescription>
          </Field>

          <TaskTypePicker value={taskType} onChange={setTaskType} disabled={saving} />

          {error && (
            <Notice tone="danger" icon={<AlertCircle className="size-4" />} data-testid="edit-task-error">
              {error}
            </Notice>
          )}
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 p-3">
          <Button type="button" variant="outline" size="sm" onClick={requestClose} disabled={saving} data-testid="edit-task-cancel">
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={saving || !dirty || !valid || !editable} data-testid="edit-task-save">
            {saving ? "Saving…" : "Save changes"}
          </Button>
        </footer>
      </form>
    </Dialog>,
    document.body,
  );
}
