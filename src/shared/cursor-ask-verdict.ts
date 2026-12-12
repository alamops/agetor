/**
 * Recorded verdicts for Cursor's ACP `cursor/ask_question` extension.
 * Measured from cursor-agent 2026.10.22-27dcf5f (`docs/plans/cursor-questions-spike.md`).
 *
 * The freeform verdict that used to live here is gone: Cursor's `answered`
 * reply carries only option ids, so typed text is always sent as a `skipped`
 * reply with a `reason` (`cursorAskReply` in `cursor-ask.ts`).
 */
export const CURSOR_ASK_RESUME = "follow-up" as "restores-request" | "follow-up";

export type CursorAskResume = typeof CURSOR_ASK_RESUME;
