// What runs beside every page, in a world of its own that the page can't see
// or call: it tells what a page without a window can't show by itself.

/** The function through which it speaks to the core. */
export const PAGE_BINDING = "report";
export const PAGE_WORLD = "beside-the-page";

export type PageReport =
  | { is: "title"; title: string }
  | { is: "cursor"; cursor: string }
  /** A list was opened. `x` and `y`: where in its own frame the press was, null for a key. */
  | {
      is: "choose";
      rect: { x: number; y: number; width: number; height: number };
      press: { x: number; y: number } | null;
      options: { label: string; group: string | null; selected: boolean; disabled: boolean }[];
    };

/** Serialized into the page, so it can use nothing from around it. */
function besideThePage(): void {
  const tell = (what: unknown) => (globalThis as unknown as { report: (s: string) => void }).report(JSON.stringify(what));
  const doc = document;

  let cursor = "";
  const cursorAt = (e: MouseEvent): string => {
    const el = (e.composedPath()[0] ?? e.target) as Element | null;
    if (!(el instanceof Element)) return "default";
    const own = getComputedStyle(el).cursor;
    if (own !== "auto") return own.startsWith("url(") ? own.split(",").pop()!.trim() : own;
    if (el.closest("a[href]")) return "pointer";
    if (el.closest("textarea, input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio], [type=range], [type=color], [type=file], [type=image])")) return "text";
    if ((el as HTMLElement).isContentEditable) return "text";
    if (el.closest("button, select, input, img, svg, canvas, video")) return "default";
    const at = doc.caretRangeFromPoint?.(e.clientX, e.clientY);
    if (at?.startContainer.nodeType !== Node.TEXT_NODE || !el.contains(at.startContainer)) return "default";
    const line = doc.createRange();
    line.selectNodeContents(at.startContainer);
    for (const r of line.getClientRects()) if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return "text";
    return "default";
  };
  window.addEventListener("mousemove", (e) => {
    const now = cursorAt(e);
    if (now === cursor) return;
    cursor = now;
    tell({ is: "cursor", cursor });
  }, { capture: true, passive: true });
  // Another frame, or another page, says its own.
  window.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget) cursor = "";
  }, { capture: true, passive: true });

  // Chrome says nothing when a page renames itself.
  if (window === window.top) {
    let title: string | null = null;
    const renamed = () => {
      if (doc.title !== title) tell({ is: "title", title: (title = doc.title) });
    };
    const watch = new MutationObserver(renamed);
    const begin = () => {
      renamed();
      watch.disconnect();
      if (doc.head) watch.observe(doc.head, { childList: true, subtree: true, characterData: true });
      // A page can also get a new head.
      heads.disconnect();
      for (const parent of [doc, doc.documentElement]) if (parent) heads.observe(parent, { childList: true });
    };
    const heads = new MutationObserver(begin);
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", begin, { once: true });
    else begin();
  }

  const lists = globalThis as unknown as { openList?: HTMLSelectElement };
  const open = (e: MouseEvent | KeyboardEvent, list: HTMLSelectElement) => {
    e.preventDefault();
    list.focus();
    lists.openList = list;
    const r = list.getBoundingClientRect();
    tell({
      is: "choose",
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      press: e instanceof MouseEvent ? { x: e.clientX, y: e.clientY } : null,
      options: [...list.options].map((o) => {
        const group = o.parentElement instanceof HTMLOptGroupElement ? o.parentElement : null;
        return { label: o.label, group: group?.label ?? null, selected: o.selected, disabled: o.disabled || !!group?.disabled };
      }),
    });
  };
  const listOf = (e: Event): HTMLSelectElement | null => {
    const el = e.composedPath()[0];
    const list = el instanceof Element ? el.closest("select") : null;
    return list && !list.disabled && !list.multiple && list.size <= 1 ? list : null;
  };
  window.addEventListener("mousedown", (e) => {
    const list = e.button === 0 ? listOf(e) : null;
    if (list) open(e, list);
  }, true);
  window.addEventListener("keydown", (e) => {
    const list = listOf(e);
    if (list && (e.key === " " || e.key === "Enter" || (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")))) open(e, list);
  }, true);
}

export const PAGE_SCRIPT = `(${besideThePage.toString()})()`;

/** Pick in the list that was opened last. */
export const chooseExpression = (index: number): string => `(() => {
  const list = globalThis.openList;
  if (!list || !list.isConnected || !list.options[${index}]) return;
  const before = list.selectedIndex;
  list.selectedIndex = ${index};
  if (list.selectedIndex === before) return;
  list.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  list.dispatchEvent(new Event("change", { bubbles: true }));
})()`;

/** Whether a field has the cursor. */
export const IS_TYPING = `(() => {
  let el = document.activeElement;
  while (el && (el.shadowRoot || el.contentDocument)) el = (el.shadowRoot || el.contentDocument).activeElement;
  if (!el || el.disabled || el.readOnly) return false;
  return el.isContentEditable || el.localName === "textarea" || (el.localName === "input" && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(el.type));
})()`;

/** What is selected on the page, from a field or from its text. Never a password. */
export const SELECTED_TEXT = `(() => {
  let el = document.activeElement;
  while (el && (el.shadowRoot || el.contentDocument)) el = (el.shadowRoot || el.contentDocument).activeElement;
  if (el && "selectionStart" in el && el.type !== "password") {
    try { if (el.selectionEnd > el.selectionStart) return el.value.slice(el.selectionStart, el.selectionEnd); } catch {}
  }
  const view = (el && el.ownerDocument || document).defaultView;
  return String((view || globalThis).getSelection() || "");
})()`;
