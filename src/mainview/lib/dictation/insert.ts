/**
 * Puts a transcript into a text field (docs/plans/agetor-whisper.md §3.11,
 * §4 T6, assumption A7).
 *
 * Exports
 *   insertTranscript(el, kind, text, opts?)  -> { inserted, truncated }
 *   cutToLength(text, room)                  the code-point-safe cut `maxLength` needs
 *
 * What it does: formats the text for the field kind (`formatTranscript`, given
 * the text before the caret), inserts it at the caret (or at the end when the
 * field isn't focused), replacing a selection the way typing would (A7), and
 * cuts it at `maxLength`.
 *
 * In the focused field the insert is `execCommand("insertText")`: it joins the
 * browser's undo stack (Cmd+Z removes it) and fires the native `input` event
 * React's `onChange` listens for. If that is refused, or doesn't leave the text
 * we expect, it falls back to `setRangeText` plus a dispatched `input` event
 * (not undoable, but React still sees it). A field that isn't focused gets the
 * fallback without being focused, so a transcript landing late never takes the
 * keyboard from wherever the user went; the exception is a field whose own
 * mic button (or nothing at all) holds focus, which is focused first.
 *
 * Order matters: the caret is placed BEFORE `focus()`, so a slash menu that
 * reads the caret on the native `focus` event sees the insertion point, not a
 * stale one (docs/architecture/prompt-composer.md).
 */
import { formatTranscript, type DictationFieldKind } from "../../../shared/dictation.ts";

export interface InsertResult {
  /** The text that went into the field (empty when nothing did). */
  inserted: string;
  /** True when `maxLength` cut the text, or left no room for it. */
  truncated: boolean;
}

export interface InsertOptions {
  /** Replace the current selection (default true: dictating over a selection acts like typing). False inserts at the selection's end. */
  replaceSelection?: boolean;
}

type Field = HTMLTextAreaElement | HTMLInputElement;

/** Cut `text` to at most `room` UTF-16 units without splitting a surrogate pair. */
export function cutToLength(text: string, room: number): string {
  if (room <= 0) return "";
  if (text.length <= room) return text;
  let end = room;
  const last = text.charCodeAt(end - 1);
  // A high surrogate at the cut would be left without its pair.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function documentOf(el: Field): Document | null {
  return el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
}

/** True when focus is nowhere, or inside the field's own wrapper (its mic button), so taking it back is not stealing it. */
function mayTakeFocus(el: Field, doc: Document | null): boolean {
  const active = doc?.activeElement ?? null;
  if (!active || active === doc?.body || active === doc?.documentElement) return true;
  return Boolean(el.parentElement?.contains(active));
}

export function insertTranscript(
  el: Field,
  kind: DictationFieldKind,
  text: string,
  opts: InsertOptions = {},
): InsertResult {
  const doc = documentOf(el);
  const focused = doc?.activeElement === el;
  const value = el.value;
  // A field that isn't focused has a stale selection, so the end it is.
  let start = value.length;
  let end = value.length;
  if (focused) {
    start = el.selectionStart ?? value.length;
    end = el.selectionEnd ?? start;
    if (opts.replaceSelection === false) start = end;
  }
  const formatted = formatTranscript(text, kind, value.slice(0, start));
  if (!formatted) return { inserted: "", truncated: false };

  const maxLength = el.maxLength;
  let toInsert = formatted;
  let truncated = false;
  if (typeof maxLength === "number" && maxLength >= 0) {
    const room = maxLength - (value.length - (end - start));
    toInsert = cutToLength(formatted, room);
    truncated = toInsert.length < formatted.length;
    if (!toInsert) return { inserted: "", truncated };
  }

  const expected = value.slice(0, start) + toInsert + value.slice(end);
  const takeFocus = focused || mayTakeFocus(el, doc);

  if (takeFocus) {
    // Caret first, then focus (see the header).
    try { el.setSelectionRange(start, end); } catch { /* an input type without a selection */ }
    if (!focused) {
      try { el.focus({ preventScroll: true }); } catch { /* detached */ }
    }
    let done = false;
    try {
      done = doc?.execCommand?.("insertText", false, toInsert) === true;
    } catch {
      done = false;
    }
    if (done && el.value === expected) return { inserted: toInsert, truncated };
    // execCommand refused or left something else: put the field back and use the fallback.
    if (el.value !== value) el.value = value;
  }

  fallbackInsert(el, toInsert, start, end);
  return { inserted: toInsert, truncated };
}

/**
 * Assign through the prototype's value setter, not the instance's: React patches the instance
 * setter to refresh its value tracker, and a tracker that already holds the new value swallows
 * the `input` event, so `onChange` would never fire.
 */
function setNativeValue(el: Field, value: string): void {
  // The first `value` setter up the prototype chain is the native one (HTMLTextAreaElement / HTMLInputElement).
  for (let proto = Object.getPrototypeOf(el) as object | null; proto; proto = Object.getPrototypeOf(proto) as object | null) {
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(el, value);
      return;
    }
  }
  el.value = value;
}

function fallbackInsert(el: Field, text: string, start: number, end: number): void {
  try {
    el.setRangeText(text, start, end, "end");
  } catch {
    const v = el.value;
    setNativeValue(el, v.slice(0, start) + text + v.slice(end));
    try { el.setSelectionRange(start + text.length, start + text.length); } catch { /* no selection API */ }
  }
  // React's value tracker still holds the old value, so this `input` event reaches `onChange`.
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
