/**
 * The one place Agetor writes the words "Notes:" into an answer (plan invariant I1).
 * A question card sends an option and a note together as `Red. Notes: use a darker shade`;
 * every source (Claude, OpenCode, Antigravity, Cursor, the CLI) joins them through here.
 * See docs/architecture/harness-claude-code.md.
 */

/** Longest reason or free-text answer the answer route accepts for a form card
 *  (OpenCode, Antigravity) or a Cursor card, in chars after trimming. */
export const REPLY_TEXT_MAX = 4096;

/**
 * `label. Notes: note`. A label that already ends in `.`, `!` or `?` gets no extra period,
 * so `Use Redis?` becomes `Use Redis? Notes: x`. Line breaks inside the note are kept.
 */
export function joinAnswerNote(label: string, note: string): string {
  const l = label.trim();
  return `${l}${/[.!?]$/.test(l) ? "" : "."} Notes: ${note.trim()}`;
}
