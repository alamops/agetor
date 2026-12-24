import type { Task } from "../../../shared/types.ts";
import { draftLength } from "../task-parsers.ts";
import { defineOp } from "./define.ts";

/**
 * The most characters a task's draft may hold, its replies included (`draftLength`). `PUT /tasks/:id/draft`
 * (server.ts) enforces the same 256 K on a whole-draft write, and the draft
 * rides every task poll, so an append is held to it too.
 */
export const DRAFT_TEXT_MAX_LENGTH = 256 * 1024;

/** What `drafts.append` answers when the joined draft would pass the cap: the draft is left as it was. */
export interface DraftAppendRefused {
  ok: false;
  reason: "too-large";
}

/** Separator between an existing draft and appended text: one blank line. */
const DRAFT_APPEND_SEPARATOR = "\n\n";

export const backlogOps = {
  /**
   * Append `text` to a task's composer draft (dictated text that finishes
   * after the user left the task). Read and write are one transaction on the
   * worker, so an append can't overwrite a draft written in between.
   *
   * - task missing: `null` (the route answers 404).
   * - `{ ok: false, reason: "too-large" }`: the joined text would pass
   *   `DRAFT_TEXT_MAX_LENGTH`; nothing is written (the route answers 413).
   * - otherwise the updated Task, written the way `drafts.set` writes it (so
   *   the revision and `updated_at` move and the board sees it). No draft, or
   *   one with no text, becomes the text; a draft with text gets a blank line
   *   and the text after it, and keeps its references, its replies and its `inserted` mark. Blank `text` changes
   *   nothing and returns the task as it is. An archived task is allowed,
   *   like `PUT /tasks/:id/draft`.
   *
   * Returned as a bare Task, not wrapped, so `db-async` overlays the badge
   * counts onto it like any other Task result.
   */
  "drafts.append": defineOp({
    tx: true,
    run: ({ modules }, taskId: string, text: string): Task | DraftAppendRefused | null => {
      const task = modules.tasks.get(taskId);
      if (!task) return null;
      if (!text.trim()) return task;
      const existing = task.draft;
      const joined = existing && existing.text.trim() ? existing.text + DRAFT_APPEND_SEPARATOR + text : text;
      if (draftLength(joined, existing?.replies) > DRAFT_TEXT_MAX_LENGTH) return { ok: false, reason: "too-large" };
      return modules.drafts.set(taskId, { text: joined, references: existing?.references ?? [], ...(existing?.inserted ? { inserted: true as const } : {}), ...(existing?.replies ? { replies: existing.replies } : {}) });
    },
  }),

  /**
   * Put messages back in a task's backlog tray, newest on top: the texts are
   * added in reverse order, so the first text ends up first. A text an item of
   * the tray already carries is not added twice. Read, check and write run in
   * one transaction on the worker, so two concurrent stashes of the same text
   * cannot both see it missing. Returns false when the task is gone (nothing
   * is kept for it), true when it exists (even if every text was a duplicate).
   */
  "backlog.stashTexts": defineOp({
    tx: true,
    run: ({ modules }, taskId: string, texts: string[]): boolean => {
      let saved = false;
      for (const text of [...texts].reverse()) {
        const task = modules.tasks.get(taskId);
        if (!task) break;
        if (!task.backlog.some((item) => item.text === text)) modules.backlog.add(taskId, { text });
        saved = true;
      }
      return saved;
    },
  }),
};
