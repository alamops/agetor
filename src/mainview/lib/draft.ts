import type { QuotedReply, TaskDraft, TaskReference } from "../../shared/types.ts";

/**
 * Normalize composer state (text + attached references) into a `TaskDraft`,
 * or `null` when there's nothing worth persisting — empty text (after
 * trimming, for the emptiness check only), no references and no replies. When non-null,
 * `text` is preserved VERBATIM (not trimmed) so leading/trailing whitespace
 * the user typed survives a round trip through the server. `inserted`: part of
 * the draft came from a button or from before the flag existed
 * (`TaskDraft.inserted`), kept for a draft of references alone too.
 */
export function normalizeDraft(text: string, references: TaskReference[], inserted = false, replies: QuotedReply[] = []): TaskDraft | null {
  if (text.trim() === "" && references.length === 0 && replies.length === 0) return null;
  return { text, references, ...(inserted ? { inserted: true as const } : {}), ...(replies.length > 0 ? { replies } : {}) };
}

/**
 * Order-sensitive structural equality for two drafts (or nulls). Two
 * references match when both `path` and `isDirectory` are equal; the
 * reference arrays must be the same length and in the same order. Replies are
 * compared by id, quote and text, in order.
 */
export function draftsEqual(a: TaskDraft | null, b: TaskDraft | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.text !== b.text) return false;
  if ((a.inserted === true) !== (b.inserted === true)) return false;
  if (a.references.length !== b.references.length) return false;
  const replies = b.replies ?? [];
  if ((a.replies ?? []).length !== replies.length) return false;
  if (!(a.replies ?? []).every((r, i) => r.id === replies[i]!.id && r.quote === replies[i]!.quote && r.text === replies[i]!.text)) return false;
  return a.references.every((ref, i) => {
    const other = b.references[i];
    return other !== undefined && ref.path === other.path && ref.isDirectory === other.isDirectory;
  });
}
