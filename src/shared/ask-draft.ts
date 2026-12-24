/**
 * One draft rule for every question card (plan invariant I2): changing a pick never
 * changes the text, and clicking the picked option of a single-choice question again
 * unselects it. Claude, OpenCode, Antigravity and Cursor cards all draw from here.
 * Pure: no runtime imports from either process.
 */

export interface AskDraft {
  /** Picked option values (labels or ids, whatever the card keys options by). */
  selected: string[];
  /** The text box: a note next to a pick, or a custom answer when nothing is picked. */
  custom: string;
}

/**
 * Multiple choice: toggle `value`. Single choice: the same value unselects, another value
 * replaces the pick. The text is never touched.
 */
export function toggleAskPick(d: AskDraft, value: string, multi: boolean): AskDraft {
  const has = d.selected.includes(value);
  if (multi) {
    return { ...d, selected: has ? d.selected.filter((v) => v !== value) : [...d.selected, value] };
  }
  return { ...d, selected: has ? [] : [value] };
}

/** A pick, or non-blank text where the question takes text. */
export function askDraftAnswered(d: AskDraft, takesText: boolean): boolean {
  return d.selected.length > 0 || (takesText && d.custom.trim().length > 0);
}

/** The text box placeholder: a note beside a pick, a custom answer otherwise. */
export function askTextPlaceholder(d: AskDraft): string {
  return d.selected.length > 0 ? "Add a note (optional)" : "Type your own answer";
}

/** The cards that show Skip: declining is an answer their agent goes on with.
 *  Claude's own question takes none. */
export function askCanBeSkipped(source: string | undefined): boolean {
  return source === "cursor" || source === "opencode" || source === "antigravity" || source === "crew";
}
