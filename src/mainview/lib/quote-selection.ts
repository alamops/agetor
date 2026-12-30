import { formatPageComment } from "../../shared/page-comment.ts";
import type { QuotedReply, TaskReference } from "../../shared/types.ts";

// Turn a text selection from the run panel's messages list into a markdown
// blockquote: appended to the composer, or sent with a reply written about it.
// Also where the reply box sits. Pure formatting/join/geometry only — no
// React, no DOM — mirroring the split that `diff-selection.ts` uses for the
// diff-compose feature: selection/DOM handling stays in the component,
// string arithmetic lives here where it can be unit tested directly.

/** Normalize `selected` (CRLF -> LF, strip leading/trailing blank lines) and
 *  prefix every remaining line with `"> "` (a bare `">"` for an empty inner
 *  line, so the blockquote doesn't gain trailing whitespace per line).
 *  Whitespace-only or empty input returns `""` — callers use that as the
 *  "nothing to quote" signal instead of a separate boolean. */
export function formatQuote(selected: string): string {
  const normalized = selected.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return "";

  const lines = normalized.split("\n");
  // Strip leading/trailing blank lines (selections often pick up a stray
  // newline at either edge from the containing block elements) without
  // touching blank lines *inside* the selection.
  let start = 0;
  let end = lines.length - 1;
  while (start <= end && lines[start]!.trim() === "") start++;
  while (end >= start && lines[end]!.trim() === "") end--;

  return lines
    .slice(start, end + 1)
    .map((line) => (line.trim() === "" ? ">" : `> ${line}`))
    .join("\n");
}

/** Append `quoted` (already formatted by `formatQuote`) to the composer's
 *  `existing` text, one blank line below any existing content, with a
 *  trailing blank line after the quote — and report where the caret should
 *  land.
 *
 *  The trailing blank line is deliberate, not cosmetic: markdown's lazy
 *  continuation rule means a line typed immediately after a blockquote (no
 *  blank line between) is treated as part of that blockquote. Landing the
 *  caret right after the quote text would silently swallow whatever the user
 *  types next into the quoted block. The blank line both visually separates
 *  the quote and gives the caret a paragraph of its own, outside the quote,
 *  to type into.
 *
 *  `quoted === ""` (nothing survived `formatQuote`, e.g. a whitespace-only
 *  selection) is a no-op: `existing` is returned unchanged with the caret at
 *  its end. */
export function appendQuote(existing: string, quoted: string): { text: string; caret: number } {
  if (!quoted) return { text: existing, caret: existing.length };

  const trimmed = existing.replace(/\s+$/, "");
  const text = trimmed ? `${trimmed}\n\n${quoted}\n\n` : `${quoted}\n\n`;
  return { text, caret: text.length };
}

/** The message that goes out: each reply as its quote (or the place on a page it is about) and what was written about it, then the text of the message box,
 *  a blank line between them. The quote of a card stands right before that text, which is about it, and says nothing by itself: with no text, no other
 *  reply and no file (`files`) there is no message. `text` comes back unchanged when there are no replies. */
export function withReplies(replies: readonly QuotedReply[], text: string, files = false): string {
  if (replies.length === 0) return text;
  const parts = replies.filter((r) => r.card === undefined).map((r) => `${r.page ? formatPageComment(r.page) : formatQuote(r.quote)}\n\n${r.text.trim()}`);
  if (parts.length === 0 && !text.trim() && !files) return "";
  parts.push(...replies.filter((r) => r.card !== undefined).map((r) => formatQuote(r.quote)));
  if (text.trim()) parts.push(text.trim());
  return parts.join("\n\n");
}

/** The pictures of the replies about a page, to send along as attached files. */
export function replyPictures(replies: readonly QuotedReply[]): TaskReference[] {
  return replies.flatMap((r) => (r.page?.picture ? [{ path: r.page.picture, isDirectory: false }] : []));
}

/** A quote on one line, for the reply card's caption. */
export function quoteCaption(quote: string): string {
  return quote.replace(/\s+/g, " ").trim();
}

/** Kept between the reply box and the window's edge, and between the box and the selection. */
export const REPLY_BOX_GAP = 8;
/** The tallest the box gets (its text field scrolls from there): what a side must have room for, so the box never changes side as it grows. */
export const REPLY_BOX_MAX_HEIGHT = 140;

interface Edges {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Where the reply box goes, in `position: fixed` coordinates: above the selection, below it when there is no room, and at
 * the foot of the conversation when neither side has any (a selection taller than the view). It is anchored by its bottom
 * edge when it sits above something, so it grows away from the text. `selection` may have been scrolled out of
 * `container`, the conversation's visible part: the box then waits at the edge the selection left by.
 */
export function placeReplyBox(a: {
  selection: Edges;
  container: Edges;
  width: number;
  viewportWidth: number;
  viewportHeight: number;
}): { left: number; top?: number; bottom?: number } {
  const { selection, container, width, viewportWidth, viewportHeight } = a;
  const center = (selection.left + selection.right) / 2;
  const left = Math.max(REPLY_BOX_GAP, Math.min(center - width / 2, viewportWidth - width - REPLY_BOX_GAP));
  if (selection.bottom < container.top) return { left, top: container.top + REPLY_BOX_GAP };
  const above = Math.min(selection.top, container.bottom);
  if (selection.top >= container.top && above - REPLY_BOX_GAP - REPLY_BOX_MAX_HEIGHT >= REPLY_BOX_GAP) {
    return { left, bottom: viewportHeight - above + REPLY_BOX_GAP };
  }
  const below = selection.bottom + REPLY_BOX_GAP;
  if (below + REPLY_BOX_MAX_HEIGHT <= container.bottom) return { left, top: below };
  // In a window too low for the box above the foot of the conversation, it covers what is under it rather than leave the window.
  const lowest = Math.max(REPLY_BOX_GAP, viewportHeight - REPLY_BOX_GAP - REPLY_BOX_MAX_HEIGHT);
  return { left, bottom: Math.min(viewportHeight - container.bottom + REPLY_BOX_GAP, lowest) };
}
