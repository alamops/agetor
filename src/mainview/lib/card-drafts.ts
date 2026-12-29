/**
 * What the person has filled in on a question or permission card and not sent
 * yet, by the card's id. The same card can stand in its task's panel and above
 * the project's chat (`TaskAsks.tsx`), one at a time, and leaves the screen with
 * a tab: what was filled in on one place is there on the other.
 */
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";

const drafts = new Map<string, Map<string, unknown>>();

export function readCardDraft<T>(cardId: string, field: string): T | undefined {
  return drafts.get(cardId)?.get(field) as T | undefined;
}

export function keepCardDraft(cardId: string, field: string, value: unknown): void {
  const card = drafts.get(cardId) ?? new Map<string, unknown>();
  card.set(field, value);
  drafts.set(cardId, card);
}

/** The card was answered or withdrawn. */
export function forgetCardDraft(cardId: string): void {
  drafts.delete(cardId);
}

/** `useState` for one field of a card that is mounted under its id. */
export function useCardDraft<T>(cardId: string, field: string, initial: () => T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readCardDraft<T>(cardId, field) ?? initial());
  useEffect(() => keepCardDraft(cardId, field, value), [cardId, field, value]);
  return [value, setValue];
}
