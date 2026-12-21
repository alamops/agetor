/**
 * The live transcript: the words of a recording shown in the field while the user speaks
 * (docs/architecture/dictation.md, "Live transcript").
 *
 * The controller sends the audio heard so far to the core every second or so and shows each answer in the field, in one
 * stretch of the value this module keeps track of (a `LiveRegion`). When the recording stops, the whole recording is
 * transcribed once more and that final text takes the region's place through `insertTranscript`, exactly as a dictation
 * without a preview would have been inserted (same spacing rules, one undo step). Every preview write goes through the
 * field's `input` event, so React's `onChange` sees the words like any other edit.
 *
 * The region is the controller's only while nobody else touches it. Before every write the field's value is compared with
 * the value last seen: an edit before the region moves it, an edit after it leaves it alone, and an edit that reaches into it
 * (the user typed over the words, Undo, a send that cleared the box, the run panel's composer switching tasks) means the
 * region is lost. The words already shown then stay as the user's text and the controller moves on (`adopt` in
 * `controller.ts`).
 *
 * Exports
 *   LiveRegion, openLiveRegion(el), reconcileLiveRegion(r), writeLivePreview(r, raw, kind), restoreLiveRegion(r)
 *   joinLiveText(prev, next, kind)   two pieces of raw transcript joined with the spacing `formatTranscript` would give them
 *   quietestCut(pcm, lo, hi)         the quietest point between two sample offsets (where a long recording is cut into pieces)
 */
import { formatTranscript, type DictationFieldKind } from "../../../shared/dictation.ts";
import { cutToLength, setNativeValue } from "./insert.ts";

type Field = HTMLTextAreaElement | HTMLInputElement;

export interface LiveRegion {
  el: Field;
  /** The region is `value.slice(start, end)`. */
  start: number;
  end: number;
  /** The text the region stood over when it opened (a selection the dictation replaces, like typing). Put back on cancel. */
  replaced: string;
  /** The field's value as last seen or written. */
  value: string;
}

function focusedIn(el: Field): boolean {
  const doc = el.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  return doc?.activeElement === el;
}

/** A region at the caret (over the selection) of a focused field, or at the end of one that isn't focused. */
export function openLiveRegion(el: Field): LiveRegion {
  const value = el.value;
  let start = value.length;
  let end = value.length;
  if (focusedIn(el)) {
    start = el.selectionStart ?? value.length;
    end = el.selectionEnd ?? start;
  }
  return { el, start, end, replaced: value.slice(start, end), value };
}

/**
 * Bring the region up to date with the field's value. True when it is still ours (moved past an edit before it, or left
 * where it is by an edit after it); false when an edit reached into it, or the field is no longer on the page.
 */
export function reconcileLiveRegion(r: LiveRegion): boolean {
  if (!r.el.isConnected) return false;
  const w = r.el.value;
  const v = r.value;
  if (w === v) return true;
  const max = Math.min(v.length, w.length);
  let cp = 0;
  while (cp < max && v.charCodeAt(cp) === w.charCodeAt(cp)) cp++;
  let cs = 0;
  while (cs < max - cp && v.charCodeAt(v.length - 1 - cs) === w.charCodeAt(w.length - 1 - cs)) cs++;
  const editStart = cp;
  const editEnd = v.length - cs;
  if (editEnd <= r.start) {
    const delta = w.length - v.length;
    r.start += delta;
    r.end += delta;
  } else if (editStart >= r.end) {
    // An edit after the region: nothing moves.
  } else {
    return false;
  }
  r.value = w;
  return true;
}

/**
 * Replace `[start, end)` with `text` and tell React, keeping the user's caret where it was relative to the text around it:
 * a caret after the region moves with it, one at its end (or at an empty region) stays after the new words.
 */
function writeRange(el: Field, start: number, end: number, text: string): void {
  const focused = focusedIn(el);
  const ss = el.selectionStart;
  const se = el.selectionEnd;
  const v = el.value;
  setNativeValue(el, v.slice(0, start) + text + v.slice(end));
  if (focused && ss !== null && se !== null) {
    const delta = text.length - (end - start);
    const map = (p: number): number => (p < start || (p === start && end > start) ? p : p >= end ? p + delta : start + text.length);
    try { el.setSelectionRange(map(ss), map(se)); } catch { /* no selection API */ }
  }
  // React's value tracker still holds the old value, so this `input` event reaches `onChange`.
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * Show `raw` (the preview's words, unformatted) in the region, formatted for the field like the final text will be. Answers
 * false, writing nothing, when the region is lost or the field did not keep the value (a controlled field that refused it).
 */
export function writeLivePreview(r: LiveRegion, raw: string, kind: DictationFieldKind): boolean {
  if (!reconcileLiveRegion(r)) return false;
  const value = r.el.value;
  const before = value.slice(0, r.start);
  const after = value.slice(r.end);
  let text = raw.trim() ? formatTranscript(raw, kind, before, after, r.replaced) : "";
  if (!text) text = r.replaced;
  const maxLength = r.el.maxLength;
  if (typeof maxLength === "number" && maxLength >= 0) text = cutToLength(text, maxLength - (value.length - (r.end - r.start)));
  if (value.slice(r.start, r.end) === text) return true;
  const expected = before + text + after;
  writeRange(r.el, r.start, r.end, text);
  if (r.el.value !== expected) return false;
  r.end = r.start + text.length;
  r.value = expected;
  return true;
}

/**
 * Take the preview out: the region holds what it stood over again. Answers that range (where the final text goes), or null
 * when the region is lost (the words shown stay as they are).
 */
export function restoreLiveRegion(r: LiveRegion): { start: number; end: number } | null {
  if (!reconcileLiveRegion(r)) return null;
  const value = r.el.value;
  if (value.slice(r.start, r.end) !== r.replaced) {
    const expected = value.slice(0, r.start) + r.replaced + value.slice(r.end);
    writeRange(r.el, r.start, r.end, r.replaced);
    if (r.el.value !== expected) return null;
    r.value = expected;
  }
  r.end = r.start + r.replaced.length;
  return { start: r.start, end: r.end };
}

/** `prev` and `next` as one raw transcript, with the space `formatTranscript` puts between a text and words added after it. */
export function joinLiveText(prev: string, next: string, kind: DictationFieldKind): string {
  if (!next.trim()) return prev;
  if (!prev.trim()) return next.trim();
  return prev.trimEnd() + formatTranscript(next, kind, prev.trimEnd());
}

/** Frames of 100 ms, looked at every 50 ms. */
const FRAME = 1600;
const STEP = 800;

/**
 * The middle of the quietest 100 ms of `pcm` between `lo` and `hi` (sample offsets): where a long recording is cut, so the
 * cut falls between words. With less than a frame to look at, `hi`.
 */
export function quietestCut(pcm: Int16Array, lo: number, hi: number): number {
  const a = Math.max(0, Math.floor(lo));
  const b = Math.min(pcm.length, Math.floor(hi));
  if (b - a < FRAME) return Math.max(a, b);
  let best = b;
  let bestEnergy = Infinity;
  for (let at = a; at + FRAME <= b; at += STEP) {
    let sum = 0;
    for (let i = at; i < at + FRAME; i++) sum += Math.abs(pcm[i] ?? 0);
    if (sum < bestEnergy) {
      bestEnergy = sum;
      best = at + FRAME / 2;
    }
  }
  return best;
}
