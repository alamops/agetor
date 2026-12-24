/**
 * Which layer owns the Escape key, and whether a dictated field is in the topmost one (review 5, R5-M1 and R5-S6).
 *
 * The rule the app already follows ("Esc peels one layer at a time, top down": `RunPanel.tsx`, `dialog.tsx`): Escape belongs
 * to the topmost layer. Dictation takes it only when its field is in that layer and nothing else is open on top; otherwise
 * the layer above gets the key and the recording goes on. An Escape cancel is silent and keeps no audio, so taking one that
 * was meant for something else throws away up to ten minutes of speech.
 *
 * Exports
 *   fieldInTopLayer(field, doc?)      true when no modal dialog and no open run panel is above the field: the layers that stack.
 *                                     Also what `insert.ts` asks before it gives the keyboard to a field.
 *   dictationOwnsEscape(field, doc?, target?)
 *                                     `fieldInTopLayer`, plus: no other popover, quote pill or board drag is open, focus is not in
 *                                     a terminal, and nothing outside the field acts on this Escape on its own (the owners below,
 *                                     R6-M1). `target` is the key event's target. Called from the capture-phase Escape listener
 *                                     (`shortcut.ts`).
 *   yieldEscapeToLayerAbove(doc?)     strips the recording pill's popover marker for the rest of the event and restores it on
 *                                     the next macrotask, so the layer that gets the key does not read the pill as a popover.
 *   PILL_ATTR                         `data-dictation-pill`, on the pill while its marker is rendered (`DictationMic.tsx`).
 *
 * "Topmost" is read the way the app reads it: the LAST `[role="dialog"][aria-modal="true"]` in the document is the topmost
 * dialog (`dialog.tsx`), and the run panel is open while its `<aside>` carries `data-run-panel-open`. Any other carrier of
 * `data-popover-open` closes itself on Escape (the invariant `dialog.tsx` documents), the floating quote pill carries
 * `data-quote-open` (one that holds the recording field, the run panel's reply box, is that field's own layer), and a held board card puts `data-board-drag` on the body.
 *
 * Owners that act on Escape without being a layer (R6-M1): if something other than dictation would act on this Escape and the
 * recording field is not inside it, that thing gets the key and the recording goes on. Each declares itself with a marker, and
 * counts only when it is in the field's own layer (the topmost modal dialog, else the open run panel, else the document: R7-M1),
 * because what sits under that layer stands down while the layer is up:
 *   `[data-search-open]`, `[data-escape-region]`  rendered only while its own Escape would act, whatever has focus: the run panel's
 *                                     message search bar, the pipeline editor while a step is selected
 *   `[data-escape-page]`              the Pipelines page and a pipeline run view: `App.tsx` acts unless the key's target is a text
 *                                     field (`keepsNativeContextMenu`, the same test it makes). The page keeps its marker for the
 *                                     ~180 ms of its exit fade, when nothing listens any more: that Escape is left unused, never lost.
 *   `[data-escape-self]`              a control that handles Escape only when it is the key's target (the board search box)
 * A recording inside the owner (the search box dictating into itself, a field of the page) still cancels, and so does a field with
 * no Escape of its own (the Title box).
 *
 * A failed lookup is "unknown", not "no": a document with no query API, a throwing lookup, or a field that is not on the page
 * all answer "not the owner", so Escape goes through and the recording is left alone. It can still be stopped with its button
 * or Cmd+D.
 */
import { BOARD_DRAG_SELECTOR } from "../board-keyboard.ts";
import { keepsNativeContextMenu } from "../context-menu.ts";

/** Set on the recording pill while it carries the popover marker, so "any other popover" can exclude it. */
export const PILL_ATTR = "data-dictation-pill";

const MODAL_DIALOG = '[role="dialog"][aria-modal="true"]';
/** Set by `RunPanel.tsx` on its `<aside>` only while the panel is open (it stays mounted while it slides out). */
const RUN_PANEL_OPEN = "[data-run-panel-open]";
/** Everything else that owns an Escape of its own and sits above a field: an open popover that is not the pill, the quote pill, a drag. */
const OTHER_LAYERS = `[data-popover-open]:not([${PILL_ATTR}]), [data-quote-open], ${BOARD_DRAG_SELECTOR}`;
/** The run panel's reply box. It floats over the panel, outside it in the document, so a field in it is in a layer of its own. */
const REPLY_BOX = "[data-quote-open]";
/** `OTHER_LAYERS` for a field that is in the reply box: the box is its own layer, not one in its way. */
const OTHER_LAYERS_IN_REPLY_BOX = `[data-popover-open]:not([${PILL_ATTR}]), ${BOARD_DRAG_SELECTOR}`;
/** A terminal's root: xterm's hidden helper textarea inside it holds the focus, and vim needs the Escape. */
const TERMINAL = ".xterm";
/** Elements whose own Escape acts whatever has focus, while they are rendered (the message search bar, the pipeline editor with a step selected). */
const ESCAPE_REGIONS = "[data-search-open], [data-escape-region]";
/** The Pipelines page and a pipeline run view: their Escape goes back to the board unless the target is a text field. */
const ESCAPE_PAGES = "[data-escape-page]";
/** A control whose Escape acts only when it is the key's target. */
const ESCAPE_SELF = "[data-escape-self]";

/** The slice of a `Document` the lookups use. */
type LayerDoc = Pick<Document, "querySelector" | "querySelectorAll">;

function layerDocument(field: Element, doc?: Document | null): LayerDoc | null {
  const d = doc ?? field.ownerDocument ?? null;
  if (!d || typeof d.querySelector !== "function" || typeof d.querySelectorAll !== "function") return null;
  return d;
}

/** The reply box around the field, when it is in one. */
function replyBoxOf(field: Element): Element | null {
  return typeof field.closest === "function" ? field.closest(REPLY_BOX) : null;
}

/**
 * The field is in the topmost of the layers that stack: no modal dialog is above it (the last one in the document is the
 * topmost; it must hold the field), and no run panel is open over it (when a dialog holds the field it sits above the panel,
 * so the panel is not asked). A field that is not on the page, or a document that cannot be read, answers false.
 */
export function fieldInTopLayer(field: Element | null | undefined, doc?: Document | null): boolean {
  try {
    if (!field || field.isConnected === false) return false;
    const d = layerDocument(field, doc);
    if (!d) return false;
    const dialogs = d.querySelectorAll(MODAL_DIALOG);
    if (dialogs.length > 0) return dialogs[dialogs.length - 1]!.contains(field);
    if (replyBoxOf(field)) return true;
    const panel = d.querySelector(RUN_PANEL_OPEN);
    return !panel || panel.contains(field);
  } catch {
    return false;
  }
}

/**
 * The field's own layer, the same choice `fieldInTopLayer` makes: the topmost modal dialog if there is one, else the open run panel,
 * else the document (R7-M1); for a field of the reply box, the box itself. Whatever sits outside it is underneath the field and does not act on this Escape: the message search
 * bar behind a dialog, or the pipeline editor behind the run panel, stands down while something is above it.
 */
function layerRootOf(d: LayerDoc, field: Element): LayerDoc {
  const dialogs = d.querySelectorAll(MODAL_DIALOG);
  if (dialogs.length > 0) return dialogs[dialogs.length - 1] as unknown as LayerDoc;
  return (replyBoxOf(field) as unknown as LayerDoc | null) ?? (d.querySelector(RUN_PANEL_OPEN) as unknown as LayerDoc | null) ?? d;
}

/** Some element of `selector` in the field's layer does not contain the field: it is something else's, and it is in the way of the recording's Escape. */
function anyOutsideField(layer: LayerDoc, selector: string, field: Element): boolean {
  return Array.from(layer.querySelectorAll(selector)).some((el) => !el.contains(field));
}

/**
 * Whether Escape is the dictated field's: it is in the topmost layer, nothing else that closes on Escape is open, and nothing
 * outside the field acts on this key on its own (R6-M1). `target` is the event's target; without one, the focused element stands in.
 */
export function dictationOwnsEscape(field: Element | null | undefined, doc?: Document | null, target?: EventTarget | null): boolean {
  try {
    if (!field || !fieldInTopLayer(field, doc)) return false;
    const d = layerDocument(field, doc);
    if (!d) return false;
    if (d.querySelector(replyBoxOf(field) ? OTHER_LAYERS_IN_REPLY_BOX : OTHER_LAYERS)) return false;
    const active = (doc ?? field.ownerDocument)?.activeElement ?? null;
    if (active && typeof (active as Element).closest === "function" && (active as Element).closest(TERMINAL)) return false;
    // The owners below are looked up inside the field's own layer only (R7-M1). A layer that cannot answer throws: unknown, not the owner.
    const layer = layerRootOf(d, field);
    if (anyOutsideField(layer, ESCAPE_REGIONS, field)) return false;
    const key = (target ?? active) as Element | null;
    if (key && typeof key.closest === "function") {
      const self = key.closest(ESCAPE_SELF);
      if (self && !self.contains(field)) return false;
    }
    if (!keepsNativeContextMenu(key) && anyOutsideField(layer, ESCAPE_PAGES, field)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Dictation lets this Escape go to the layer above. Every layer that peels on Escape reads `[data-popover-open]` from a
 * listener that runs after this one (the run panel, the page-level "back to board", `dialog.tsx`), and the recording pill
 * carries that marker while Escape would cancel it: left on, the pill would read as a popover that never closes and Escape
 * would be dead. The marker is taken off for the rest of this event and put back on the next macrotask, if the pill is still
 * the pill (`PILL_ATTR` present) and nothing put the marker back already.
 */
export function yieldEscapeToLayerAbove(doc: Document): void {
  let pills: ArrayLike<Element>;
  try {
    pills = doc.querySelectorAll(`[${PILL_ATTR}]`);
  } catch {
    return;
  }
  for (const pill of Array.from(pills)) {
    if (!pill.hasAttribute("data-popover-open")) continue;
    const keys = pill.getAttribute("data-popover-keys");
    pill.removeAttribute("data-popover-open");
    pill.removeAttribute("data-popover-keys");
    setTimeout(() => {
      // React removed the pill's markers with its session, or put them back itself: nothing to restore.
      if (!pill.hasAttribute(PILL_ATTR) || pill.hasAttribute("data-popover-open")) return;
      pill.setAttribute("data-popover-open", "");
      if (keys !== null) pill.setAttribute("data-popover-keys", keys);
    }, 0);
  }
}
