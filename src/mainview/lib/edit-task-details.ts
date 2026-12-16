import type { Task, TaskType } from "../../shared/types.ts";

/** The three user-authored fields the Edit task details dialog owns. */
export interface TaskDetailsDraft {
  title: string;
  prompt: string;
  taskType: TaskType;
}

/**
 * The PATCH body for a saved details draft. Only fields that actually differ
 * from the task are included, which is what makes the dialog's promise —
 * "Save changes without affecting other task settings" — literal at the wire
 * level: harness, model, worktree, references, backlog, plans and every other
 * column are untouched because they are never sent.
 *
 * The title is trimmed (an all-whitespace title is invalid; see
 * {@link taskDetailsDraftValid}); the prompt is stored verbatim, matching
 * `createTask`. An unchanged draft returns `{}`, and the caller closes without
 * a request.
 */
export function taskDetailsPatch(
  task: Pick<Task, "title" | "prompt" | "taskType">,
  draft: TaskDetailsDraft,
): Partial<Pick<Task, "title" | "prompt" | "taskType">> {
  const title = draft.title.trim();
  const patch: Partial<Pick<Task, "title" | "prompt" | "taskType">> = {};
  if (title !== task.title) patch.title = title;
  if (draft.prompt !== task.prompt) patch.prompt = draft.prompt;
  if (draft.taskType !== task.taskType) patch.taskType = draft.taskType;
  return patch;
}

/** Both required fields must contain non-whitespace text. */
export function taskDetailsDraftValid(draft: Pick<TaskDetailsDraft, "title" | "prompt">): boolean {
  return draft.title.trim().length > 0 && draft.prompt.trim().length > 0;
}
