import * as React from "react";
import { cn } from "@/lib/utils";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
  /** id of the element inside `children` that titles the dialog. */
  labelledBy?: string;
  /** id of the element inside `children` that describes the dialog body. */
  describedBy?: string;
  /**
   * Element to focus when the dialog opens. If omitted (or the ref is null),
   * focus lands on the dialog panel itself so screen readers announce it.
   * Reading this ref is reactive: when its current target changes between
   * stacked open()s, the dialog re-applies focus.
   */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /**
   * Whether a click outside the panel closes the dialog. Defaults to `true`
   * (every existing caller's behavior). Pass `false` for a Save-based editor
   * whose in-progress draft must not be discarded by a stray click; Escape and
   * the dialog's own Cancel button still close it.
   */
  closeOnBackdrop?: boolean;
  /**
   * When this value changes while the dialog is open and another dialog was opened over it, this one comes to the front again:
   * it paints above the others and takes the keyboard, where the user left it. It stays where it is in the page, so what the
   * user had in it (its scroll, the caret, a typed text) is kept. A dialog asked for again (the quit question, the manager
   * opened for another account) must not stay hidden under what came after it. The dialogs open in it (its React children,
   * also portaled ones) come along and stay above it.
   */
  frontKey?: unknown;
  /**
   * Asks the user something before anything else goes on (the confirmations, a stack's replace question): while it is open, a
   * dialog that opens, or is asked for again, goes beneath it, for the keyboard and on the screen, and does not take the
   * focus from it. Of two questions the one asked last is on top; one that asks something new in the open dialog passes a new
   * `frontKey`.
   */
  question?: boolean;
  /** Like `question`, and above those too (the quit question). */
  topLayer?: boolean;
}

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
  // A <details> disclosure's toggle is focusable without a tabindex.
  "details > summary:first-of-type",
].join(",");

/**
 * The buttons of the toasts on screen, which paint above every dialog: an Undo, a "Show file" or the toast's Close can be reached
 * with Tab from the dialog on top, so a toast that stays until it is closed can be closed from the keyboard. Only the toasts
 * that can be seen and their own buttons (sonner's `data-button` and `data-close-button`), not a toast hidden behind the front
 * one nor what a custom toast renders.
 */
const TOAST_ACTIONS_SELECTOR =
  '[data-sonner-toast][data-removed="false"]:is([data-front="true"], [data-expanded="true"]) :is([data-button], [data-close-button])';

/**
 * Where Tab goes from `active`, given the dialog's tabbable elements and the toasts' buttons after them, as one ring; null
 * leaves it to the browser, while there is another element of the dialog in that direction: it knows what it stops at between
 * the two (a frame, a scrolling block).
 *
 * `before` is set when `active` is in the panel but not in the ring (the panel itself, a row or a heading the dialog focused): how
 * many of the panel's elements come before it in the page. The browser goes on from there, and the ring is used only at its
 * ends. `active` outside the panel and the ring goes to the first (Tab) or last (Shift+Tab) element of the dialog.
 */
export function nextTabStop<T>(panel: readonly T[], toasts: readonly T[], active: T | null, shift: boolean, before?: number | null): T | null {
  const ring = [...panel, ...toasts];
  if (ring.length === 0) return null;
  const at = active === null ? -1 : ring.indexOf(active);
  if (at === -1 && before != null) {
    if (shift) return before > 0 ? null : ring[ring.length - 1]!;
    return before < panel.length ? null : (toasts[0] ?? ring[0]!);
  }
  if (at === -1) return shift ? (panel[panel.length - 1] ?? ring[ring.length - 1]!) : (panel[0] ?? ring[0]!);
  // Between two elements of the dialog the browser's own order is kept.
  if (at < panel.length && (shift ? at > 0 : at < panel.length - 1)) return null;
  // The only one keeps the focus, rather than letting it leave the dialog.
  return ring[(at + (shift ? -1 : 1) + ring.length) % ring.length]!;
}

/** Puts a dialog that opens in `stack`: last, or beneath the first open one of a higher `level` (a question, the quit question). */
export function placeInStack<T>(stack: T[], panel: T, level: (p: T) => number): void {
  const above = stack.findIndex((p) => level(p) > level(panel));
  stack.splice(above === -1 ? stack.length : above, 0, panel);
}

/**
 * Puts an open dialog last in `stack`, where the keyboard goes, but beneath the open ones of a higher `level`, and the dialogs
 * open in it (`inside`) over it in the order they have: false when nothing moved, or it is not open.
 */
export function raiseInStack<T>(stack: T[], panel: T, level: (p: T) => number = () => 0, inside: (p: T) => boolean = () => false): boolean {
  if (!stack.includes(panel)) return false;
  const was = [...stack];
  for (const p of [panel, ...was.filter(inside)]) {
    stack.splice(stack.indexOf(p), 1);
    placeInStack(stack, p, level);
  }
  return stack.some((p, i) => p !== was[i]);
}

/** Moves the focus, also when a toast that loses it gives it back to where it came from (sonner does so on blur). */
function moveFocus(el: HTMLElement): void {
  el.focus();
  if (document.activeElement !== el) el.focus();
}

/**
 * Where the focus may go when a dialog closes, the first that takes it: to the first of its `openers` that is still there, and
 * in the dialog now on top (`reachable`); else to that dialog itself, if any. None leaves it where it is: another dialog was
 * over the one that closed.
 */
export function focusAfterClose<T>(a: { wasTop: boolean; openers: readonly T[]; reachable: (opener: T) => boolean; top: T | null }): T[] {
  if (!a.wasTop) return [];
  return [...a.openers.filter(a.reachable), ...(a.top === null ? [] : [a.top])];
}

/**
 * The openers of a dialog (`theirs`) once the dialog in `closing` is gone, whose own were `closed`: what it held is replaced by
 * what opened it, and those come last too, so the last dialog to close still knows what the first one was opened from.
 */
export function handOpeners<T>(theirs: readonly T[], closed: readonly T[], inClosing: (o: T) => boolean, inTheirs: (o: T) => boolean): T[] {
  return [...new Set([...theirs.flatMap((o) => (inClosing(o) ? closed : [o])), ...closed])].filter((o) => !inTheirs(o));
}

/**
 * The `z-index` of each open dialog, given them from the bottom to the top: 50 (the overlay's own class), and one less for each
 * time one is before another in the page that it is to be beneath. The ones beneath go down rather than the front one up: the
 * menus and the panels that are portaled to the body at 50 have to stay above the dialog they were opened from. Never as low as
 * the task panel (40).
 */
export function dialogLayers<T>(stack: readonly T[], isAfter: (a: T, b: T) => boolean): number[] {
  const z: number[] = [];
  for (let i = stack.length - 1; i >= 0; i--) {
    z[i] = Math.max(41, stack.slice(i + 1).reduce((least, over, k) => Math.min(least, z[i + 1 + k]! - (isAfter(stack[i]!, over) ? 1 : 0)), 50));
  }
  return z;
}

/**
 * Whether the browser draws `el` and lets it take the focus: not under `display: none` (`hidden`), `visibility: hidden` or a
 * closed `<details>`, and not `inert`. The browser's own answer; a WebKit without `checkVisibility` (before 17.4) has no box for
 * such an element, or says its `visibility`.
 */
function isRendered(el: HTMLElement): boolean {
  if (el.closest("[inert]")) return false;
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true });
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible";
}

/** The radios of `el`'s group in `items`: the same name in the same form. */
function radioGroup(el: HTMLElement, items: readonly HTMLElement[]): HTMLInputElement[] {
  const radio = 'input[type="radio"][name]';
  if (!el.matches(radio)) return [];
  const { name, form } = el as HTMLInputElement;
  return (items as HTMLInputElement[]).filter((o) => o.matches(radio) && o.name === name && o.form === form);
}

/**
 * The elements of the panel Tab stops at, in DOM order: what the browser renders, with a `tabIndex` of 0 or more (the tabs of a
 * tab list that are not selected have -1, a form kept mounted under `hidden` is not rendered), and one radio per group, the one
 * with the focus, else the checked one, else the first.
 *
 * A form control disabled by an ancestor `<fieldset disabled>` carries no `disabled` attribute of its own, so the selector alone
 * would trap focus onto it; `:disabled` is the browser's own answer, and it already exempts controls in the fieldset's first
 * `<legend>` (links and summaries are never disabled by a fieldset).
 */
function tabbables(root: HTMLElement): HTMLElement[] {
  const active = document.activeElement;
  const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && isRendered(el));
  return items.filter((el) => {
    const group = radioGroup(el, items);
    return group.length < 2 || el === (group.find((o) => o === active) ?? group.find((o) => o.checked) ?? group[0]);
  });
}

// Dialogs can nest (Settings → GitHub setup guide, confirm.tsx overlays over
// another Dialog): each open Dialog registers its own document-level keydown
// listener, and listeners fire in registration order — so the OUTER dialog's
// handler runs first on a shared Escape/Tab keypress. Track panels in
// open-order here so onKey can bail out unless it belongs to the topmost
// (last-registered) panel; that keeps Escape/Tab scoped to the dialog
// actually on top instead of always resolving to the outermost one.
const openDialogStack: HTMLElement[] = [];
/** The open dialogs that keep the page from scrolling, and what the page's `overflow` was before the first of them. */
const scrollLock = { held: 0, before: "" };
/** How far above the others an open dialog stays: 0, 1 for a `question`, 2 for the `topLayer`. */
const dialogLevels = new WeakMap<HTMLElement, number>();
const levelOf = (p: HTMLElement): number => dialogLevels.get(p) ?? 0;
/** The panel of the dialog each open dialog is drawn in, as a React child: also one portaled out of it. */
const dialogParents = new WeakMap<HTMLElement, HTMLElement>();
function isInDialog(p: HTMLElement, panel: HTMLElement): boolean {
  for (let at = dialogParents.get(p); at; at = dialogParents.get(at)) if (at === panel) return true;
  return false;
}
/** For the dialogs drawn in a dialog: its panel and its level, which theirs is not beneath. */
const ParentDialog = React.createContext<{ panel: React.RefObject<HTMLDivElement | null>; level: number } | null>(null);
/** What had the focus when each open dialog was opened, or brought to the front, the last one first: the focus goes back there. */
const dialogOpeners = new WeakMap<HTMLElement, readonly HTMLElement[]>();
/** What has the focus now, as an opener. The page's body is what has it when nothing does. */
const focusedNow = (): HTMLElement[] => {
  const el = document.activeElement as HTMLElement | null;
  return el && el !== document.body ? [el] : [];
};
/** Where each open dialog puts the focus when it gets the keyboard: its `initialFocusRef`, or the panel. */
const dialogHomes = new WeakMap<HTMLElement, () => HTMLElement>();

/** Whether `el` is in the dialog the keyboard belongs to (the top one), or no dialog is open. */
export function hasDialogKeyboard(el: HTMLElement): boolean {
  const top = openDialogStack[openDialogStack.length - 1];
  return !top || top.contains(el);
}

/**
 * Makes the open dialogs paint in the order of the stack. No element is moved in the page: one that is taken out of it and put
 * back loses its scroll, and a frame in it is loaded again.
 */
function paintInOrder(): void {
  const overlays = openDialogStack.flatMap((panel) => panel.parentElement ?? []);
  const layers = dialogLayers(overlays, (a, b) => !!(b.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING));
  overlays.forEach((overlay, i) => void (overlay.style.zIndex = layers[i] === 50 ? "" : String(layers[i])));
}

/**
 * Overlay dialog with proper modal manners:
 *
 *  - Focus is moved into the dialog on open (consumer-chosen via
 *    `initialFocusRef`, otherwise the panel itself).
 *  - Tab is trapped so focus can't escape into the page behind.
 *  - Escape and backdrop click invoke `onClose`. `onClose` is captured into a
 *    ref so a churning identity on the parent doesn't re-arm the keydown
 *    listener / body-scroll lock every render.
 *  - On close, focus is returned to whatever element triggered the open, or, when that is gone, to what the dialogs it was
 *    opened from were opened from.
 *
 *  We label the dialog via `aria-labelledby` / `aria-describedby`, pointed at
 *  consumer-rendered ids — so screen readers announce the title and body
 *  text instead of just "dialog".
 */
export function Dialog({
  open,
  onClose,
  children,
  className,
  labelledBy,
  describedBy,
  initialFocusRef,
  closeOnBackdrop = true,
  frontKey,
  question = false,
  topLayer = false,
}: DialogProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const parent = React.useContext(ParentDialog);
  const level = Math.max(topLayer ? 2 : question ? 1 : 0, parent?.level ?? 0);
  const asParent = React.useMemo(() => ({ panel: panelRef, level }), [level]);
  const onCloseRef = React.useRef(onClose);
  // Keep the ref current without making it a dep of the effect below.
  onCloseRef.current = onClose;
  const initialFocusRefRef = React.useRef(initialFocusRef);
  initialFocusRefRef.current = initialFocusRef;

  // One-shot setup per "open" cycle: keydown trap, scroll lock, focus
  // restoration target. Does NOT depend on initialFocusRef — focus is applied
  // in a separate effect so swapping the focus target on a stacked open()
  // refocuses without tearing down the listener.
  React.useEffect(() => {
    if (!open) return;
    if (scrollLock.held++ === 0) scrollLock.before = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    // Register this panel as the topmost open dialog. Guard for null: the
    // ref is only populated once the panel has rendered, and this effect
    // runs post-render (post-commit) so it's safe here.
    const panel = panelRef.current;
    if (panel) {
      dialogLevels.set(panel, level);
      if (parent?.panel.current) dialogParents.set(panel, parent.panel.current);
      dialogOpeners.set(panel, focusedNow());
      dialogHomes.set(panel, () => initialFocusRefRef.current?.current ?? panel);
      placeInStack(openDialogStack, panel, levelOf);
      // Alone, it is at 50 already.
      if (openDialogStack.length > 1) paintInOrder();
    }

    const onKey = (e: KeyboardEvent) => {
      // Only the topmost dialog reacts — with dialogs nested (Settings →
      // setup guide, confirm.tsx overlays), document listeners fire in
      // registration order, so the OUTER dialog's handler would otherwise
      // run first and close the wrong layer.
      if (panelRef.current !== openDialogStack[openDialogStack.length - 1]) return;

      // A nested popover (SlashAutocomplete's Escape/Tab/Enter handling) may
      // have already consumed this key for its own purposes — don't also
      // drive the dialog's Escape-close or Tab-trap on top of that.
      if (e.defaultPrevented) return;

      if (e.key === "Escape") {
        // Yield to an open popover so Escape closes IT first, not the whole
        // dialog. `defaultPrevented` above can't catch this case: ExtensionPicker
        // and SearchSelect register their own document-level keydown listeners,
        // but Dialog's listener is registered earlier (it mounted first) and so
        // runs first on the same keydown — by the time theirs would call
        // preventDefault(), Dialog has already acted. The DOM marker is the
        // only thing observable at this point.
        //
        // The query is scoped to THIS panel (`panelRef.current`), not
        // document-wide: a `[data-popover-open]` marker carried by a popover
        // that lives outside the topmost dialog (e.g. an `InfoTip` left open
        // elsewhere on the page while a dialog opens programmatically) must
        // not suppress this dialog's Escape.
        //
        // Full carrier list (verify with `grep -rn "data-popover-open"
        // src/mainview`): `SearchSelect` (ui/search-select.tsx),
        // `MultiSearchSelect` (ui/multi-search-select.tsx), `InfoTip`
        // (ui/info-tip.tsx), `MessageHistoryPicker`, `SlashAutocomplete`,
        // `AtFileAutocomplete`, `ExtensionPicker`, and `ContextMenu`
        // (ui/context-menu.tsx). None of these carriers portal out of their
        // parent except `ContextMenu`, which portals to `document.body` and IS
        // opened from inside a dialog (the handoff dialog's artifact menu) —
        // so an open `role="menu"` carrier is also honored document-wide
        // below. It's safe to: the menu closes on any outside mousedown,
        // scroll, resize or blur, so it is only ever open because the user
        // just opened it, on top of everything else. Its own panel handler
        // consumes Escape when it has focus; this covers the case where it
        // doesn't (its document backstop registers after this listener).
        //
        // Invariant every carrier must uphold: render the marker ONLY while
        // open, and close itself on Escape — otherwise this dialog becomes
        // un-closable by keyboard while that popover happens to be open
        // somewhere on the page.
        //
        // A carrier that wants Escape yielded to it but does NOT want to
        // swallow other document-level shortcuts pairs the marker with
        // `data-popover-keys="escape-only"` — e.g. RunPanel's Cmd/Ctrl+F
        // handler additionally requires
        // `:not([data-popover-keys="escape-only"])` so an open `/`
        // autocomplete or Extensions popover doesn't also block Cmd+F.
        if (panelRef.current?.querySelector("[data-popover-open]")) return;
        if (document.querySelector('[role="menu"][data-popover-open]')) return;
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = panelRef.current;
      if (!root) return;
      const items = tabbables(root);
      const toasts = Array.from(document.querySelectorAll<HTMLElement>(TOAST_ACTIONS_SELECTOR));
      if (items.length === 0 && toasts.length === 0) {
        // No focusable children — keep focus on the panel itself.
        e.preventDefault();
        root.focus();
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      // Focused in the panel but not in the Tab order (a row after an action, a preview): placed among the tabbables by where it
      // is in the page, so Tab goes on from there and not back to the dialog's first control.
      const before = active && !items.includes(active) && root.contains(active)
        ? items.filter((el) => el.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING).length
        : null;
      const target = nextTabStop(items, toasts, active, e.shiftKey, before);
      if (target) {
        e.preventDefault();
        moveFocus(target);
        return;
      }
      // The browser's step. WebKit's goes over every button while macOS has "Keyboard navigation" off, so it can leave the dialog
      // although it has another element in that direction: that one gets the focus then, or the panel when it takes none.
      const at = active ? items.indexOf(active) : -1;
      const next = at === -1 ? items[(before ?? 0) - (e.shiftKey ? 1 : 0)] : items[at + (e.shiftKey ? -1 : 1)];
      setTimeout(() => {
        if (openDialogStack[openDialogStack.length - 1] !== root || root.contains(document.activeElement)) return;
        if (next) moveFocus(next);
        if (!root.contains(document.activeElement)) root.focus();
      }, 0);
    };

    // What is drawn in a dialog beneath a question can take the focus by itself (the row a toast's "Review" brings into view, a
    // field with `autoFocus`): the question, while it is the top one, takes it back, to where it was, and stays scrolled as it is.
    const onFocusIn = (e: FocusEvent) => {
      const at = e.target as HTMLElement;
      if (!panel || openDialogStack[openDialogStack.length - 1] !== panel || panel.contains(at) || !at.closest("[aria-modal]")) return;
      const from = e.relatedTarget as HTMLElement | null;
      (from && panel.contains(from) ? from : (dialogHomes.get(panel)?.() ?? panel)).focus({ preventScroll: true });
    };

    document.addEventListener("keydown", onKey);
    if (level > 0) document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("focusin", onFocusIn);
      // Dialogs close in any order: the page scrolls again with the last one.
      if (--scrollLock.held === 0) document.body.style.overflow = scrollLock.before;
      // Splice by identity — unmount order isn't guaranteed to match open
      // order (e.g. an inner dialog can close first), so don't assume this
      // panel is last in the stack.
      const wasTop = !panel || openDialogStack[openDialogStack.length - 1] === panel;
      const openers = (panel && dialogOpeners.get(panel)) ?? [];
      if (panel) {
        const idx = openDialogStack.indexOf(panel);
        if (idx !== -1) openDialogStack.splice(idx, 1);
        dialogLevels.delete(panel);
        dialogParents.delete(panel);
        dialogOpeners.delete(panel);
        dialogHomes.delete(panel);
        // What opened this one is kept by the ones still open: one opened from here (the manager's question, or the manager while
        // Settings was asked for again) loses its own opener with this panel, and the last to close knows no other.
        for (const other of openDialogStack) {
          dialogOpeners.set(other, handOpeners(dialogOpeners.get(other) ?? [], openers, (o) => panel.contains(o), (o) => other.contains(o)));
        }
        // One that went down for this one is not left there.
        paintInOrder();
      }
      // Back to whatever opened us, unless another dialog is open over this one: the focus is the top one's. An opener that is
      // gone (a toast's button, a row) or takes no focus now (a button switched off) is passed over, and the dialog beneath, if
      // any, gets it where that one starts. The panel beneath can be the opener itself (WebKit gives a pressed button no focus,
      // its panel gets it): then the focus goes there, not to that dialog's first field.
      const top = openDialogStack[openDialogStack.length - 1] ?? null;
      for (const to of focusAfterClose({ wasTop, openers, reachable: (o) => document.contains(o) && (!top || top.contains(o)), top })) {
        const el = openers.includes(to) ? to : (dialogHomes.get(to)?.() ?? to);
        moveFocus(el);
        if (document.activeElement === el) break;
      }
    };
  }, [open]);

  // Asked for again while something else is on top: to the front, with the keyboard. What has the focus now gets it back.
  const lastFrontKey = React.useRef(frontKey);
  React.useEffect(() => {
    const changed = lastFrontKey.current !== frontKey;
    lastFrontKey.current = frontKey;
    const panel = panelRef.current;
    if (!open || !changed || !panel) return;
    const inside = (p: HTMLElement): boolean => isInDialog(p, panel);
    const was = [...openDialogStack];
    if (!raiseInStack(openDialogStack, panel, levelOf, inside)) return;
    paintInOrder();
    // Beneath a question it is in front of the others again, but the keyboard and the focus stay with the question.
    const top = openDialogStack[openDialogStack.length - 1]!;
    if (top !== panel && !inside(top)) return;
    dialogOpeners.set(panel, [...new Set([...focusedNow(), ...(dialogOpeners.get(panel) ?? [])])]);
    // To where the user left it: what the dialog then opened over it was opened from. A question starts anew.
    const left = levelOf(top) > 0 ? undefined : was.slice(was.indexOf(top) + 1).flatMap((p) => dialogOpeners.get(p) ?? []).find((o) => top.contains(o));
    // Its scroll is the user's too: the focus does not bring its element into view.
    left?.focus({ preventScroll: true });
    if (!left || document.activeElement !== left) (dialogHomes.get(top)?.() ?? top).focus({ preventScroll: true });
  }, [open, frontKey]);

  // Apply (and re-apply) initial focus. Splitting this out lets confirm.tsx
  // swap its initialFocusRef between Cancel and Confirm without tearing down
  // the scroll lock / keydown listener above.
  React.useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    // Opened beneath a question: the focus stays there.
    if (panel && openDialogStack.includes(panel) && openDialogStack[openDialogStack.length - 1] !== panel) return;
    const target = initialFocusRef?.current ?? panel;
    target?.focus();
  }, [open, initialFocusRef]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      // `!m-0`: a Dialog is often rendered inline as a sibling inside a
      // spacing utility (`WorktreeOptions`' `space-y-3`), whose
      // `> :not([hidden]) ~ :not([hidden])` rule would otherwise give this
      // fixed overlay a top margin and leave a strip of the page uncovered
      // above the backdrop. A full-window overlay never takes layout margins.
      className="fixed inset-0 z-50 !m-0 flex items-center justify-center bg-black/60 p-4"
      onClick={() => {
        if (closeOnBackdrop) onCloseRef.current();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={cn(
          "w-full max-w-lg rounded-lg border border-border bg-card p-4 text-card-foreground shadow-lg outline-none",
          className,
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <ParentDialog.Provider value={asParent}>{children}</ParentDialog.Provider>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Composition parts. Additive: `Dialog`'s own props, classes and keyboard
// behavior are unchanged. A dialog that wants a sticky footer and its own
// scroll region passes `className="flex max-h-[calc(100vh-2rem)] flex-col p-0"`
// and composes `DialogHeader` / `DialogBody` / `DialogFooter`
// (docs/architecture/task-launch-ui.md).
// ---------------------------------------------------------------------------

/** The dialog's title row: title, optional description, optional close button. */
export function DialogHeader({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-3", className)}
      {...props}
    />
  );
}

/** The dialog title. Pass the same `id` as `Dialog`'s `labelledBy`. */
export function DialogTitle({ className, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return <h2 className={cn("text-base font-semibold leading-tight", className)} {...props} />;
}

/** The dialog's description. Pass the same `id` as `Dialog`'s `describedBy`. */
export function DialogDescription({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return <p className={cn("mt-0.5 text-xs text-muted-foreground", className)} {...props} />;
}

/** The dialog's scroll region. Inside a `max-h` flex panel it is the only
 *  thing that scrolls, which keeps the header and the footer in view. */
export function DialogBody({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("min-h-0 flex-1 overflow-y-auto px-5 py-4", className)} {...props} />;
}

/** The dialog's action row, outside the scroll region so it is always visible. */
export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-5 py-3",
        className,
      )}
      {...props}
    />
  );
}

/** A ghost icon button that closes the dialog (`aria-label="Close"`). */
export function DialogClose({
  className,
  onClick,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label="Close"
      onClick={onClick}
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M18 6 6 18M6 6l12 12" />
      </svg>
    </button>
  );
}
