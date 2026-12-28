/** Pure geometry + keyboard-nav helpers for `ui/context-menu.tsx`, plus the
 *  native-context-menu suppression policy (owner decision D2 (b) in
 *  `docs/plans/task-context-menu.md`). No React, no DOM globals — everything
 *  here takes plain numbers/objects so it's testable without a browser. */

export interface PlaceContextMenuInput {
  /** Cursor (or anchor-rect) position the menu opens from, viewport coords. */
  x: number;
  y: number;
  /** Measured panel size. */
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Minimum gap kept between the panel and every viewport edge. Default 8,
   *  matching `InfoTip`'s `VIEWPORT_MARGIN`. */
  margin?: number;
}

/**
 * Positions a context menu opening bottom-right of `{x, y}` (the natural
 * right-click reading direction), flipping to the opposite side on whichever
 * axis would overflow the viewport, then clamping into the margin — same
 * two-step (place-then-clamp) strategy `InfoTip` uses for its popover, so a
 * menu opened near a corner never renders partly off-screen.
 */
export function placeContextMenu(input: PlaceContextMenuInput): { top: number; left: number } {
  const { x, y, width, height, viewportWidth, viewportHeight } = input;
  const margin = input.margin ?? 8;

  let left = x;
  if (x + width > viewportWidth - margin) left = x - width;

  let top = y;
  if (y + height > viewportHeight - margin) top = y - height;

  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  left = clamp(left, margin, viewportWidth - width - margin);
  top = clamp(top, margin, viewportHeight - height - margin);

  return { top, left };
}

export interface PlaceSubmenuInput {
  /** The parent item's bounding rect, viewport coordinates. */
  anchor: { top: number; left: number; right: number; bottom: number };
  /** Measured submenu panel size. */
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  /** Minimum gap kept between the panel and every viewport edge. Default 8. */
  margin?: number;
}

/**
 * Positions a submenu beside its parent item: opening to the right of the
 * item's rect, flipping to its left when that would overflow the viewport,
 * then clamping into the margin on both axes. Top-aligned with the item so the
 * child reads as hanging off it (the same place-then-clamp strategy as
 * {@link placeContextMenu}).
 */
export function placeSubmenu(input: PlaceSubmenuInput): { top: number; left: number } {
  const { anchor, width, height, viewportWidth, viewportHeight } = input;
  const margin = input.margin ?? 8;

  let left = anchor.right;
  if (anchor.right + width > viewportWidth - margin) left = anchor.left - width;

  const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));
  left = clamp(left, margin, viewportWidth - width - margin);
  const top = clamp(anchor.top, margin, viewportHeight - height - margin);
  return { top, left };
}

/**
 * Roving-focus step for the menu's ArrowUp/ArrowDown handling: advance from
 * `current` by `delta`, wrapping around the ends, and skipping any index
 * whose `enabled[i]` is false (separators and disabled items never receive
 * focus). `current === -1` means nothing is focused yet — `delta === 1`
 * lands on the first enabled item, `delta === -1` on the last, mirroring
 * "open the menu, press Down, land on the top item". If no index is enabled
 * at all, there's nowhere to move to, so `current` is returned unchanged.
 */
export function moveMenuIndex(current: number, delta: 1 | -1, enabled: readonly boolean[]): number {
  const n = enabled.length;
  if (n === 0 || !enabled.some(Boolean)) return current;

  if (current === -1) {
    if (delta === 1) {
      const first = enabled.indexOf(true);
      return first;
    }
    const last = enabled.lastIndexOf(true);
    return last;
  }

  let i = current;
  for (let step = 0; step < n; step++) {
    i = (i + delta + n) % n;
    if (enabled[i]) return i;
  }
  // Unreachable given the `.some(Boolean)` guard above, but keeps the
  // function total instead of possibly returning undefined-shaped -1 math.
  return current;
}

/**
 * CSS selector for the surfaces where WebKit's native right-click menu must
 * keep working instead of being replaced by our own (owner decision D2 (b)):
 * anything the user might want to spell-check / "Look Up" / paste-and-match-
 * style into — text-entry `input`s (excluding the non-text input variants,
 * which have no native text-editing menu of their own), `textarea`,
 * editable rich-text regions, and the xterm terminal (which ships its own
 * right-click paste/selection behavior we must not shadow, except on a web
 * link: `TerminalView` opens the link's menu there).
 */
export const NATIVE_CONTEXT_MENU_SELECTOR =
  'input:not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="range"]):not([type="file"]), textarea, [contenteditable]:not([contenteditable="false"]), .xterm';

/**
 * Whether `target` (the `contextmenu` event's `event.target`) sits inside a
 * surface the native menu must keep serving. Duck-types the DOM `Element`
 * contract (`closest`) instead of requiring an actual `Element`/`Node`, so
 * this is callable from a unit test with a plain stub object — no jsdom
 * needed. `null`/`undefined`/an object with no `closest` all resolve to
 * false (nothing to preserve).
 */
export function keepsNativeContextMenu(target: EventTarget | null): boolean {
  const el = target as { closest?: (selector: string) => unknown } | null | undefined;
  return Boolean(el?.closest?.(NATIVE_CONTEXT_MENU_SELECTOR));
}

/**
 * Whether the user currently has a non-empty text selection — the other
 * surface the native menu must keep serving (owner decision D2 (b), widened
 * at review time): for selected read-only text (an assistant reply, a diff
 * hunk, a PR body) the native menu is the only mouse path to Copy / Look Up /
 * Search With…, and Cmd+C alone doesn't cover the latter two. Duck-typed on
 * the `Selection` contract (`isCollapsed` + `toString`) so it's unit-testable
 * without a DOM; a whitespace-only selection doesn't count (nothing worth
 * copying). Task cards are unaffected: `TaskCard`'s own `onContextMenu`
 * calls `preventDefault()` before the document-level suppressor consults
 * this, so our menu still wins on a card even with stale selected text
 * elsewhere on the page.
 */
export function hasTextSelection(
  selection: { isCollapsed: boolean; toString(): string } | null | undefined,
): boolean {
  if (!selection || selection.isCollapsed) return false;
  return selection.toString().trim().length > 0;
}
