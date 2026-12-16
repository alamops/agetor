/**
 * Pure helpers for the OpenCode permission and question cards (an Antigravity
 * question is the same form card, with a Skip that takes no reason): the request
 * bodies for `POST /fx-permissions/:id/answer` and `POST /ask-questions/:id/answer`.
 * The draft rules (pick, unpick, text kept) are `src/shared/ask-draft.ts`, shared
 * with every other question card.
 *
 * A reason or a typed answer is the user's text, trimmed, and an empty one is
 * omitted from the body. The one place Agetor joins words of its own into an
 * answer, `Red. Notes: …`, is the server's `joinAnswerNote` (a single choice
 * that carries both an option and text); the card only sends the two parts.
 */

import type { AskDraft } from "../../shared/ask-draft.ts";

/** The text a user typed, trimmed; `undefined` when there is none. */
export function trimmedOrUndefined(text: string | null | undefined): string | undefined {
  const t = (text ?? "").trim();
  return t.length > 0 ? t : undefined;
}

/** Body for answering an OpenCode permission card. A reason rides only with
 *  `reject`, and only when the user typed one. */
export function opencodePermissionBody(
  optionId: string,
  reason: string,
): { optionId: string; message?: string } {
  const message = optionId === "reject" ? trimmedOrUndefined(reason) : undefined;
  return message !== undefined ? { optionId, message } : { optionId };
}

/** Helper text under an OpenCode permission card's reason box. An empty
 *  Reject skips the action and the agent continues without it (the core adds
 *  the one space OpenCode needs for that; nothing is added to a typed reason),
 *  and OpenCode declines the session's other pending requests with it. */
export const OPENCODE_REJECT_REASON_HELP =
  "Leave empty to skip this action — the agent continues without it. A reason you type is passed to the agent. " +
  "Rejecting also declines the agent's other pending requests in this session.";

/** Copy shown while a typed reason blocks the Allow options. */
export const OPENCODE_REASON_ALLOW_HINT = "A reason is only sent with Reject — clear it to allow";

/** A typed reason is only ever sent with Reject, so every other option is
 *  unavailable while the reason box holds text (the CLI refuses the same
 *  combination). */
export function opencodePermissionOptionBlocked(optionId: string, reason: string): boolean {
  return optionId !== "reject" && trimmedOrUndefined(reason) !== undefined;
}

/** Body for skipping an OpenCode question card. An empty reason sends none. */
export function opencodeSkipBody(reason: string | null | undefined): { skip: true; message?: string } {
  const message = trimmedOrUndefined(reason);
  return message !== undefined ? { skip: true, message } : { skip: true };
}

/** The question fields these helpers read. Structural, so the webview's
 *  `PendingAskQuestions["questions"][number]` fits. */
export interface OpencodeQuestionShape {
  multiSelect?: boolean;
  allowCustom?: boolean;
  options: Array<{ id?: string; label: string }>;
}

/** The value an option answers with: the id the card was registered with. */
export function opencodeOptionValue(opt: { id?: string; label: string }): string {
  return opt.id && opt.id.length > 0 ? opt.id : opt.label;
}

export function emptyOpencodeDrafts(questions: readonly unknown[]): AskDraft[] {
  return questions.map(() => ({ selected: [], custom: "" }));
}

/** The typed text that will actually be sent for a question: none when the
 *  field does not accept typed text. */
function effectiveCustom(q: OpencodeQuestionShape, d: AskDraft): string | undefined {
  return q.allowCustom === true ? trimmedOrUndefined(d.custom) : undefined;
}

/** Body for answering a form question card (OpenCode, Antigravity): one entry
 *  per question, option ids and typed text together. A single choice with both
 *  is a note beside the pick; the server joins them. */
export function opencodeAnswerBody(
  questions: readonly OpencodeQuestionShape[],
  drafts: readonly AskDraft[],
): { answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }> } {
  return {
    answers: questions.map((q, i) => {
      const d = drafts[i] ?? { selected: [], custom: "" };
      const custom = effectiveCustom(q, d);
      const entry: { selected: string[]; selectedOptionIds?: string[]; custom?: string } = { selected: [] };
      if (d.selected.length > 0) entry.selectedOptionIds = [...d.selected];
      if (custom !== undefined) entry.custom = custom;
      return entry;
    }),
  };
}
