/** Anything a key edits in place: a Backspace deletes text there and never navigates. */
const TEXT_ENTRY_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

export function isTextEntry(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown; isContentEditable?: boolean } | null;
  if (!el || typeof el.closest !== "function") return false;
  return el.isContentEditable === true || el.closest(TEXT_ENTRY_SELECTOR) != null;
}

/** Whether the keyboard is in a field that is not in `root`: what appears in `root` by itself leaves it there. */
export function isWritingOutside(root: Element | null, active: Element | null = document.activeElement): boolean {
  return isTextEntry(active) && !root?.contains(active);
}
