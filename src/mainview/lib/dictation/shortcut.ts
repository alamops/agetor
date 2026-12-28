/**
 * The Cmd+D (Ctrl+D off macOS) dictation chord and the Escape that cancels a
 * recording (docs/plans/agetor-whisper.md D6, §2.2, §7.2).
 *
 * Exports
 *   dictationShortcutAction(event, nav?)   pure: 'down' | 'up' | null
 *   isDictationShortcutTarget(el)          true for a field T7 marked `data-dictation-kind="prose|title|search"`
 *   dictationKindOf(el)                    the marked kind, or null
 *   installDictationShortcut(getTarget)    the one document-level listener; returns its disposer
 *
 * Hold semantics: keydown starts (or, while a recording runs, taps it: stop in
 * tap mode, cancel while starting). The hold ends on the keyup of D or the keyup
 * of the modifier: WebKit sends no keyup for a letter while Cmd is held, so the
 * Meta keyup is the one that arrives (§2.2).
 *
 * Cmd+D acts ONLY from a marked dictation field (or while a recording is
 * already running, so it can stop it from anywhere, whatever the Settings
 * switch reads: the running session is asked first). Anywhere else it does
 * nothing and is not `preventDefault`ed. Once a hold's chord was acted on, no
 * repeat of D reaches the field until D is released, whatever the modifiers
 * (lifting Cmd first must not type a "d" over the selection, R5-M2).
 *
 * Escape is taken, in the capture phase and before a dialog sees it, ONLY while
 * a recording or transcription it can cancel is active (`isDictationCancellable()`:
 * not a transcription whose field is gone and whose text is on its way to a
 * draft, and not an Escape that dismisses an IME candidate) AND the session's
 * field is in the topmost layer with nothing else open on top
 * (`dictationOwnsEscape`, `escape-layer.ts`, R5-M1). Escape belongs to the
 * topmost layer: Settings, the run panel, a picker, the `/` popover, a terminal
 * or a held card get it, the recording goes on, and the pill's popover marker
 * is held back for the rest of that event so the layer that peels does not read
 * the pill as a popover. The recording UI carries `data-popover-open=""` with
 * `data-popover-keys="escape-only"` while Escape cancels it, so dialog.tsx
 * yields to it too (docs/architecture/prompt-composer.md). The window `blur`
 * is forwarded to the controller, which applies the hold rule.
 *
 * Space toggles voice mode in a dictation field (`isSpaceToggle`): a plain Space in an EMPTY focused field that has the
 * mic starts a recording in tap mode (the press is released on the spot, so holding Space is not a hold), and a plain
 * Space in the field of the running session while it starts or records stops it (starting cancels, recording stops and
 * transcribes). Both are `preventDefault`ed, and the auto-repeats of a Space acted on are swallowed until it is released,
 * so no space lands in the field. A field with text in it, a Space with any modifier, an IME's Space, a Space while
 * transcribing and a Space in another field are typed as usual.
 *
 * A click on a button marked `data-dictation-submit` (Send, Save for later, Run task) while its box is being dictated into
 * finishes the dictation first, as Enter in the box does: the recording stops, the final words go in, then the button is
 * clicked again. The box and the button must share the nearest `data-dictation-scope` around the button. The mark's value names
 * the button within its scope: a button that React replaced while the words went in is found again by it.
 *
 * The same install also tracks open IME compositions (`composition.ts`), which the controller waits out before it writes a
 * transcript into a field (R6-S3).
 */
import type { DictationFieldKind } from "../../../shared/dictation.ts";
import { isMacPlatform, type PlatformNavigator } from "../platform.ts";
import {
  cancelDictation,
  finishDictationForSubmit,
  getDictationPhase,
  isDictationActive,
  isDictationCancellable,
  isDictationSessionTarget,
  notifyWindowBlur,
  releaseDictation,
  startDictation,
  tapDictation,
  type DictationTarget,
} from "./controller.ts";
import { trackComposition } from "./composition.ts";
import { dictationOwnsEscape, yieldEscapeToLayerAbove } from "./escape-layer.ts";
import { getDictationSnapshot, isDictationEnabled } from "./store.ts";
import { isImeKey } from "../ime-key.ts";

/** The slice of a KeyboardEvent the predicate reads. */
export interface DictationShortcutEvent {
  type: string;
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
}

function isLetterD(e: DictationShortcutEvent): boolean {
  const k = e.key.toLowerCase();
  if (k === "d") return true;
  // A non-Latin layout reports its own letter under Cmd; fall back to the key position.
  return !/^[a-z]$/.test(k) && e.code === "KeyD";
}

/**
 * Classify a key event. `'down'`: the chord was pressed (the primary modifier
 * alone with D: not with Shift, Alt or the other modifier, and not a key
 * repeat). `'up'`: the D key or the primary modifier was released, which ends a
 * hold (the caller acts only if it started one). Anything else is null.
 */
export function dictationShortcutAction(
  e: DictationShortcutEvent,
  nav?: PlatformNavigator,
): "down" | "up" | null {
  const mac = isMacPlatform(nav);
  if (e.type === "keydown") {
    if (e.repeat || e.altKey || e.shiftKey) return null;
    if (!isLetterD(e)) return null;
    return (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) ? "down" : null;
  }
  if (e.type === "keyup") {
    if (isLetterD(e)) return "up";
    if (e.key === (mac ? "Meta" : "Control")) return "up";
  }
  return null;
}

/**
 * Press Enter again in `field` once the dictated words are in it: after React has committed them (a macrotask later), and
 * only if the field still has focus and takes input. The page's own Enter handlers run first; if none of them took the key,
 * the browser's default is done by hand, since a dispatched event has none: a new line in a text area, the form's submit
 * for an input.
 */
function replayEnter(field: HTMLTextAreaElement | HTMLInputElement, init: KeyboardEventInit, doc: Document, win: Window): void {
  win.setTimeout(() => {
    if (!field.isConnected || doc.activeElement !== field || field.disabled || field.readOnly) return;
    const Ctor = ((doc.defaultView ?? win) as Window & typeof globalThis).KeyboardEvent;
    const ev = new Ctor("keydown", { ...init, bubbles: true, cancelable: true });
    field.dispatchEvent(ev);
    if (ev.defaultPrevented || init.metaKey || init.ctrlKey || init.altKey) return;
    if (field.tagName === "TEXTAREA") {
      try { doc.execCommand("insertText", false, "\n"); } catch { /* refused: the Enter was still delivered */ }
    } else {
      const form = (field as HTMLInputElement).form;
      try { form?.requestSubmit(); } catch { /* no submit button the form accepts */ }
    }
  }, 0);
}

/**
 * The button to press for a held submit. A button that shows only while its box has text is taken off the page and put back as a
 * new element while the final words replace the live ones, because the box is empty for a moment in between. The new one has the
 * same mark in the same scope. Null when it is gone for good.
 */
function submitButtonNow(pressed: HTMLElement, scope: Element): HTMLElement | null {
  if (pressed.isConnected) return pressed;
  const name = pressed.getAttribute("data-dictation-submit");
  if (!name || !scope.isConnected) return null;
  const buttons = [...scope.querySelectorAll<HTMLElement>("[data-dictation-submit]")];
  return buttons.find((b) => b.getAttribute("data-dictation-submit") === name) ?? null;
}

/** The task a composer shows, or undefined for a field that belongs to no task. */
function shownTask(field: Element): string | undefined {
  return (field as HTMLElement).dataset?.["dictationTask"];
}

/** The chord's keys, ignoring the repeat flag (a repeat is not a press, but it must not leak). */
function isDictationChord(e: KeyboardEvent): boolean {
  return dictationShortcutAction({ type: "keydown", key: e.key, code: e.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey }) === "down";
}

/** A plain Space press: no modifier, not an input method's key, not a repeat. */
function isSpaceToggle(e: KeyboardEvent): boolean {
  return e.key === " " && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !isImeKey(e);
}

const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "NumLock", "ScrollLock", "Fn"]);

const KINDS: readonly DictationFieldKind[] = ["prose", "title", "search"];

/** The kind T7 marked on a field with `data-dictation-kind`, or null for an unmarked element. */
export function dictationKindOf(el: Element | null | undefined): DictationFieldKind | null {
  if (!el) return null;
  const tag = el.tagName;
  if (tag !== "TEXTAREA" && tag !== "INPUT") return null;
  const field = el as HTMLTextAreaElement | HTMLInputElement;
  if (field.disabled || field.readOnly) return null;
  const kind = (field as HTMLElement).dataset?.dictationKind;
  return KINDS.find((k) => k === kind) ?? null;
}

export function isDictationShortcutTarget(el: Element | null | undefined): boolean {
  return dictationKindOf(el) !== null;
}

/**
 * Attach the document listeners. `getTarget` turns the focused marked field
 * into a `DictationTarget` (T7 owns what it knows: task id, sink id, project
 * words, task title); returning null means "not dictatable right now" and the
 * chord does nothing. Returns the function that removes every listener.
 */
export function installDictationShortcut(
  getTarget: (el: HTMLTextAreaElement | HTMLInputElement, kind: DictationFieldKind) => DictationTarget | null,
  doc: Document = document,
  win: Window = window,
): () => void {
  // True from a chord press this listener acted on until its release.
  let keysHeld = false;
  // True from that press until D itself is released, which can be later: a hold ends on the Meta keyup, and D keeps repeating
  // after it when Cmd was lifted first. A repeat with no modifier is a plain "d" the browser would type over the selection.
  let dHeld = false;
  // True from a Space press this listener acted on (a start or a stop) until Space is released: its repeats are not spaces to type.
  let spaceHeld = false;

  const onKeyDown = (e: KeyboardEvent): void => {
    // An IME owns its keys, Escape included (it dismisses a candidate). Safari reports the key that ends a
    // composition with isComposing false and keyCode 229.
    if (e.isComposing || e.keyCode === 229) return;
    // A fresh press of any key means D is not what the user is holding any more (WebKit sends no keyup for D while Cmd is down).
    if (!e.repeat) {
      dHeld = false;
      // A modifier pressed while Space is held does not stop its repeats, so only another real key ends `spaceHeld`.
      if (!MODIFIER_KEYS.has(e.key)) spaceHeld = false;
    }
    if (e.repeat && spaceHeld && e.key === " ") {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape") {
      if (!isDictationCancellable()) return;
      const field = getDictationSnapshot().recording.targetEl;
      if (dictationOwnsEscape(field, doc, e.target)) {
        // Taken before any dialog or panel listener sees it; nothing else closes.
        e.preventDefault();
        e.stopPropagation();
        cancelDictation("escape");
      } else {
        // The layer above the field (or the terminal, or a held card) gets this Escape; the recording goes on.
        yieldEscapeToLayerAbove(doc);
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.repeat && !isImeKey(e)) {
      // Enter in the field being dictated into: the words spoken so far go in first, then the Enter does what it does
      // (sends the message) and dictation is over. Shift+Enter is a new line, as ever.
      const field = (e.target ?? null) as Element | null;
      const done = finishDictationForSubmit(field);
      if (done && field) {
        e.preventDefault();
        e.stopPropagation();
        const init: KeyboardEventInit = { key: e.key, code: e.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey };
        void done.then((ok) => {
          if (ok) replayEnter(field as HTMLTextAreaElement | HTMLInputElement, init, doc, win);
        });
        return;
      }
    }
    if (isSpaceToggle(e)) {
      const el = doc.activeElement;
      if (isDictationActive()) {
        // Space again in the field being dictated into ends voice mode. Elsewhere, and while transcribing, it is a space.
        const phase = getDictationPhase();
        if (el && isDictationSessionTarget(el) && (phase === "starting" || phase === "recording")) {
          e.preventDefault();
          spaceHeld = true;
          tapDictation("keys");
        }
        return;
      }
      if (!isDictationEnabled()) return;
      const kind = dictationKindOf(el);
      if (!el || !kind) return;
      const field = el as HTMLTextAreaElement | HTMLInputElement;
      if (field.value !== "") return;
      const target = getTarget(field, kind);
      if (!target) return;
      e.preventDefault();
      spaceHeld = true;
      // A toggle, not a hold: the press is released at once, so the recording runs until the next Space (or tap, Enter, Escape).
      startDictation(target, "keys", e.timeStamp);
      releaseDictation(e.timeStamp);
      return;
    }
    if (e.repeat && dHeld && isLetterD(e)) {
      // The chord was acted on and D is still down: whatever the modifiers now are, this repeat is not a letter to type.
      e.preventDefault();
      return;
    }
    if (e.repeat && isDictationChord(e)) {
      // A held chord auto-repeats: swallow the repeats so the default action never leaks through (e.g. a bookmark).
      const el = doc.activeElement;
      if (isDictationActive() || (isDictationEnabled() && dictationKindOf(el))) e.preventDefault();
      return;
    }
    if (dictationShortcutAction(e) !== "down") return;
    if (isDictationActive()) {
      // A recording is running: the chord is its stop button, from wherever focus is, even if the Settings switch
      // reads off in this very moment (the controller ends a session when the switch goes off; the chord must never
      // be the thing that refuses to stop a microphone).
      e.preventDefault();
      keysHeld = true;
      dHeld = true;
      tapDictation("keys");
      return;
    }
    if (!isDictationEnabled()) return;
    const el = doc.activeElement;
    const kind = dictationKindOf(el);
    if (!el || !kind) return;
    const target = getTarget(el as HTMLTextAreaElement | HTMLInputElement, kind);
    if (!target) return;
    e.preventDefault();
    keysHeld = true;
    dHeld = true;
    startDictation(target, "keys", e.timeStamp);
  };

  // The submits held back until their words are in, by dictated field. An entry outlives the session: the recording state goes
  // idle before the words are placed (they can wait for a draft write), and a click in that gap must not send without them.
  const heldSubmits = new Map<Element, { button: HTMLElement; scope: Element; task: string | undefined }>();
  let replaying = false;

  const onClick = (e: MouseEvent): void => {
    if (replaying) return;
    const button = (e.target as Element | null)?.closest?.("[data-dictation-submit]") as HTMLElement | null | undefined;
    const scope = button?.closest("[data-dictation-scope]");
    if (!button || !scope) return;
    const recording = getDictationSnapshot().recording.targetEl;
    const field = [recording, ...heldSubmits.keys()].find((el) => el && scope.contains(el));
    if (!field) return;
    const task = shownTask(field);
    const done = finishDictationForSubmit(field);
    const earlier = heldSubmits.get(field);
    if (!done && (!earlier || earlier.task !== task)) return;
    e.preventDefault();
    e.stopPropagation();
    if (!done) {
      // The words are being placed: the same submit, not another one. The last button pressed wins.
      if (earlier) {
        earlier.button = button;
        earlier.scope = scope;
      }
      return;
    }
    // A later click takes over from the one before it, so an earlier recording that fails does not drop a later one's submit.
    const held = { button, scope, task };
    heldSubmits.set(field, held);
    void done.then((ok) => {
      // A macrotask later, so React has committed the words (and enabled the button they enable).
      win.setTimeout(() => {
        if (heldSubmits.get(field) !== held) return;
        heldSubmits.delete(field);
        // The run panel's one composer may show another task by now: its Send is not the one that was pressed.
        if (!ok || !field.isConnected || shownTask(field) !== held.task) return;
        const now = submitButtonNow(held.button, held.scope);
        if (!now) return;
        // The button's own click: a recording started since is not this submit's to stop.
        replaying = true;
        try { now.click(); } finally { replaying = false; }
      }, 0);
    });
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (isLetterD(e)) dHeld = false;
    if (e.key === " ") spaceHeld = false;
    if (!keysHeld) return;
    if (dictationShortcutAction(e) !== "up") return;
    keysHeld = false;
    releaseDictation(e.timeStamp);
  };

  const onBlur = (): void => {
    keysHeld = false;
    dHeld = false;
    spaceHeld = false;
    notifyWindowBlur();
  };

  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("click", onClick, true);
  win.addEventListener("blur", onBlur);
  // The controller waits for an open IME composition before it writes into the field (R6-S3).
  const stopComposition = trackComposition(win);
  return () => {
    win.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("keyup", onKeyUp, true);
    win.removeEventListener("click", onClick, true);
    win.removeEventListener("blur", onBlur);
    stopComposition();
    heldSubmits.clear();
    keysHeld = false;
    dHeld = false;
    spaceHeld = false;
  };
}
