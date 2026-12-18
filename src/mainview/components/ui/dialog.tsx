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
   * it is moved to the end of `document.body` (only a dialog portaled there can be) and takes the keyboard. A dialog asked
   * for again (the quit question, the manager opened for another account) must not stay hidden under what came after it.
   */
  frontKey?: unknown;
  /**
   * Stays above every other dialog while it is open (the quit question): a dialog that opens, or is asked for again, while it
   * is shown goes beneath it, in the keyboard's order and in the page, and does not take the focus from it.
   */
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
 * leaves it to the browser, between two elements of the dialog.
 *
 * `before` is set when `active` is in the panel but not in the ring (the panel itself, a row or a heading the dialog focused): how
 * many of the panel's elements come before it in the page. Tab goes on from there, as the browser would, and the ring is used
 * only at its ends. `active` outside the panel and the ring goes to the first (Tab) or last (Shift+Tab) element of the dialog.
 */
export function nextTabStop<T>(panel: readonly T[], toasts: readonly T[], active: T | null, shift: boolean, before?: number | null): T | null {
  const ring = [...panel, ...toasts];
  if (ring.length === 0) return null;
  const at = active === null ? -1 : ring.indexOf(active);
  if (at === -1 && before != null) {
    const place = Math.max(0, Math.min(before, panel.length));
    if (shift) return place > 0 ? panel[place - 1]! : ring[ring.length - 1]!;
    return place < panel.length ? panel[place]! : (toasts[0] ?? ring[0]!);
  }
  if (at === -1) return shift ? (panel[panel.length - 1] ?? ring[ring.length - 1]!) : (panel[0] ?? ring[0]!);
  // Inside the dialog, away from its ends, the browser's own order is kept.
  if (at < panel.length && at > 0 && at < panel.length - 1) return null;
  // The only one keeps the focus, rather than letting it leave the dialog.
  return ring[(at + (shift ? -1 : 1) + ring.length) % ring.length]!;
}

/**
 * Puts an open dialog last in `stack`, where the keyboard goes, but beneath the top layers that are open (`pinned`, the quit
 * question): false when it is there already, or not open.
 */
export function raiseInStack<T>(stack: T[], panel: T, pinned: (p: T) => boolean = () => false): boolean {
  const at = stack.indexOf(panel);
  if (at === -1) return false;
  const rest = stack.filter((p) => p !== panel);
  const top = pinned(panel) ? -1 : rest.findIndex(pinned);
  const to = top === -1 ? rest.length : top;
  if (to === at) return false;
  stack.splice(at, 1);
  stack.splice(to, 0, panel);
  return true;
}

/** Puts a dialog that opens in `stack`: last, or beneath the top layers that are open. */
export function placeInStack<T>(stack: T[], panel: T, pinned: (p: T) => boolean): void {
  const top = pinned(panel) ? -1 : stack.findIndex(pinned);
  stack.splice(top === -1 ? stack.length : top, 0, panel);
}

/** Moves the focus, also when a toast that loses it gives it back to where it came from (sonner does so on blur). */
function moveFocus(el: HTMLElement): void {
  el.focus();
  if (document.activeElement !== el) el.focus();
}

/**
 * Where the focus goes when a dialog closes: back to what opened it when that is still there and no dialog the user did not
 * close is on top of it; else to the dialog that is on top now, if any. Null leaves it where it is. `triggerInTop` false: what
 * opened it is beneath the dialog now on top (one that opened beneath a top layer while it was shown), which gets the focus.
 */
export function focusAfterClose<T>(a: { wasTop: boolean; trigger: T | null; triggerConnected: boolean; top: T | null; triggerInTop?: boolean }): T | null {
  if (!a.wasTop) return null;
  if (a.trigger !== null && a.triggerConnected && (a.top === null || a.triggerInTop !== false)) return a.trigger;
  return a.top;
}

/** The panel's tabbable elements, in DOM order. A form control disabled by
 *  an ancestor `<fieldset disabled>` carries no `disabled` attribute of its
 *  own, so the selector alone would trap focus onto it; `:disabled` is the
 *  browser's own answer, and it already exempts controls in the fieldset's
 *  first `<legend>` (links and summaries are never disabled by a fieldset). */
function tabbables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => !el.matches(":disabled"));
}

// Dialogs can nest (Settings → GitHub setup guide, confirm.tsx overlays over
// another Dialog): each open Dialog registers its own document-level keydown
// listener, and listeners fire in registration order — so the OUTER dialog's
// handler runs first on a shared Escape/Tab keypress. Track panels in
// open-order here so onKey can bail out unless it belongs to the topmost
// (last-registered) panel; that keeps Escape/Tab scoped to the dialog
// actually on top instead of always resolving to the outermost one.
const openDialogStack: HTMLElement[] = [];
/** The panels of the open dialogs that stay above the others (`topLayer`). */
const topLayers = new Set<HTMLElement>();
const isTopLayer = (p: HTMLElement): boolean => topLayers.has(p);
/** What each open dialog gives the focus back to when it closes (its `triggerRef`), so a dialog that closes can hand its own on. */
const dialogTriggers = new WeakMap<HTMLElement, { current: HTMLElement | null }>();
/** Where each open dialog puts the focus when it gets the keyboard: its `initialFocusRef`, or the panel. */
const dialogHomes = new WeakMap<HTMLElement, () => HTMLElement>();

/** Whether `el` is in the dialog the keyboard belongs to (the top one), or no dialog is open. */
export function hasDialogKeyboard(el: HTMLElement): boolean {
  const top = openDialogStack[openDialogStack.length - 1];
  return !top || top.contains(el);
}

/**
 * Brings the overlay of `panel` to where it is in the stack in the page too: last, or before the first top layer above it. Only
 * a dialog portaled to `document.body` can be moved.
 */
function placeOverlay(panel: HTMLElement): void {
  const overlay = panel.parentElement;
  if (!overlay || overlay.parentElement !== document.body) return;
  const above = openDialogStack.slice(openDialogStack.indexOf(panel) + 1).map((p) => p.parentElement).find((o) => o?.parentElement === document.body);
  if (above) document.body.insertBefore(overlay, above);
  else document.body.appendChild(overlay);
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
 *  - On close, focus is returned to whatever element triggered the open.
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
  topLayer = false,
}: DialogProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const overlayRef = React.useRef<HTMLDivElement>(null);
  /** What has the focus back when this dialog closes. */
  const triggerRef = React.useRef<HTMLElement | null>(null);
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
    triggerRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    // Register this panel as the topmost open dialog. Guard for null: the
    // ref is only populated once the panel has rendered, and this effect
    // runs post-render (post-commit) so it's safe here.
    const panel = panelRef.current;
    if (panel) {
      if (topLayer) topLayers.add(panel);
      dialogTriggers.set(panel, triggerRef);
      dialogHomes.set(panel, () => initialFocusRefRef.current?.current ?? panel);
      placeInStack(openDialogStack, panel, isTopLayer);
      // Opened while a top layer is shown: beneath it in the page too. A dialog that opens last is already last.
      if (openDialogStack[openDialogStack.length - 1] !== panel) placeOverlay(panel);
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
      }
    };

    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      // Splice by identity — unmount order isn't guaranteed to match open
      // order (e.g. an inner dialog can close first), so don't assume this
      // panel is last in the stack.
      const wasTop = !panel || openDialogStack[openDialogStack.length - 1] === panel;
      const trigger = triggerRef.current;
      if (panel) {
        const idx = openDialogStack.indexOf(panel);
        if (idx !== -1) openDialogStack.splice(idx, 1);
        topLayers.delete(panel);
        dialogTriggers.delete(panel);
        dialogHomes.delete(panel);
        // A dialog opened from this one hands the focus back to what opened this one, when it closes: in the same commit
        // (the manager and its question), this one's cleanup may run first, and what opened that one is gone with this panel.
        if (trigger) {
          for (const other of openDialogStack) {
            const theirs = dialogTriggers.get(other);
            if (theirs?.current && panel.contains(theirs.current)) theirs.current = trigger;
          }
        }
      }
      // Back to whatever opened us, unless another dialog is open over this one: the focus is the top one's. A trigger that is
      // gone (a toast's button, a row) leaves the focus with the dialog beneath, if any.
      const top = openDialogStack[openDialogStack.length - 1] ?? null;
      const to = focusAfterClose({
        wasTop,
        trigger,
        triggerConnected: !!trigger && document.contains(trigger),
        top,
        triggerInTop: !top || !trigger || top.contains(trigger),
      });
      if (to !== null) (to === top ? (dialogHomes.get(top)?.() ?? top) : to).focus();
    };
  }, [open]);

  // Asked for again while something else is on top: to the front, with the keyboard. What has the focus now gets it back.
  const lastFrontKey = React.useRef(frontKey);
  React.useEffect(() => {
    const changed = lastFrontKey.current !== frontKey;
    lastFrontKey.current = frontKey;
    const panel = panelRef.current;
    const overlay = overlayRef.current;
    if (!open || !changed || !panel || !overlay || !raiseInStack(openDialogStack, panel, isTopLayer)) return;
    placeOverlay(panel);
    // Beneath a top layer it is in front of the others again, but the keyboard and the focus stay with the top layer.
    if (openDialogStack[openDialogStack.length - 1] !== panel) return;
    triggerRef.current = document.activeElement as HTMLElement | null;
    (initialFocusRef?.current ?? panel).focus();
    // initialFocusRef is read when the key changes; its own effect re-applies it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, frontKey]);

  // Apply (and re-apply) initial focus. Splitting this out lets confirm.tsx
  // swap its initialFocusRef between Cancel and Confirm without tearing down
  // the scroll lock / keydown listener above.
  React.useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    // Opened beneath a top layer: the focus stays there.
    if (panel && openDialogStack.includes(panel) && openDialogStack[openDialogStack.length - 1] !== panel) return;
    const target = initialFocusRef?.current ?? panel;
    target?.focus();
  }, [open, initialFocusRef]);

  if (!open) return null;

  return (
    <div
      ref={overlayRef}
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
        {children}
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
