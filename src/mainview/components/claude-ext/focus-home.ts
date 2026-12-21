/**
 * Where the keyboard goes when the control that had it is gone. A press that works often takes its own button away
 * (Approve, Remove, Hide it, Apply now), and the browser then puts the focus on the page itself, so the next Tab starts
 * from the top. Here it goes to the nearest thing that is still there: the row the button was in, else the whole tab.
 */

/** Spread on a row that takes the focus when one of its controls goes away. */
export const FOCUS_HOME = { "data-focus-home": "", tabIndex: -1 } as const;

/** The element with the focus, then every home around it up to `root`, nearest first. */
function pathOf(el: HTMLElement, root: HTMLElement): HTMLElement[] {
  const path = [el];
  for (let at = el.parentElement; at !== null && at !== root; at = at.parentElement) {
    if (at.hasAttribute("data-focus-home")) path.push(at);
  }
  return path;
}

/** Watches `root`, which must take the focus (`tabIndex={-1}`). Returns what ends it. */
export function keepFocusAtHome(root: HTMLElement): () => void {
  const page = root.ownerDocument;
  let path: HTMLElement[] = [];
  const onIn = (e: FocusEvent): void => {
    path = pathOf(e.target as HTMLElement, root);
  };
  const onOut = (): void => {
    // Whether its element is being taken away is known only once this change to the page is made.
    queueMicrotask(() => {
      if (path[0]?.isConnected && !root.contains(page.activeElement)) path = [];
    });
  };
  const observer = new MutationObserver(() => {
    if (path.length === 0 || path[0]!.isConnected) return;
    const home = path.find((el) => el.isConnected) ?? root;
    path = [];
    // Something else took the focus meanwhile: it keeps it.
    if (page.activeElement === null || page.activeElement === page.body) home.focus({ preventScroll: true });
  });
  root.addEventListener("focusin", onIn);
  root.addEventListener("focusout", onOut);
  observer.observe(root, { childList: true, subtree: true });
  return () => {
    observer.disconnect();
    root.removeEventListener("focusin", onIn);
    root.removeEventListener("focusout", onOut);
  };
}

/** A `ref` for the element whose focus is kept: `keepFocusAtHome` for as long as it is there, whenever it comes. */
export const focusHomeRef = (root: HTMLElement | null): (() => void) | undefined => (root ? keepFocusAtHome(root) : undefined);
