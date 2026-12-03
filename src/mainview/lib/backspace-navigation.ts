/**
 * WebKit's default action for Backspace outside an editable element is
 * "go back in history" (Playwright's WebKit build has it on; whether a given
 * WKWebView does depends on its preferences). The app keeps all of its
 * navigation in React state and never pushes a history entry, so going back
 * could only leave the app: a stray Backspace aimed at a dialog, a button or
 * the pipeline canvas would blank the window.
 *
 * One `window` listener in the bubbling phase cancels that default and
 * nothing else. It runs after every element and document handler, so a
 * handler that owns Backspace (the pipeline editor's step delete, the skills
 * picker, the terminal) still sees the key and decides first; text fields keep
 * their own editing.
 */

/** Anything a Backspace edits in place: the browser deletes text there and
 *  never navigates. */
const TEXT_ENTRY_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

export interface BackspaceKeyEvent {
  key: string;
  defaultPrevented: boolean;
  target: EventTarget | null;
}

function isTextEntry(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown; isContentEditable?: boolean } | null;
  if (!el || typeof el.closest !== "function") return false;
  return el.isContentEditable === true || el.closest(TEXT_ENTRY_SELECTOR) != null;
}

/** True when this keydown is a Backspace whose only default left would be
 *  history navigation. */
export function shouldBlockBackspaceNavigation(e: BackspaceKeyEvent): boolean {
  return e.key === "Backspace" && !e.defaultPrevented && !isTextEntry(e.target);
}

/** Install the guard once, at boot. Returns the uninstall (tests). */
export function installBackspaceNavigationGuard(win: Window = window): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (shouldBlockBackspaceNavigation(e)) e.preventDefault();
  };
  win.addEventListener("keydown", onKeyDown);
  return () => win.removeEventListener("keydown", onKeyDown);
}
