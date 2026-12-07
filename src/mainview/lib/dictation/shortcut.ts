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
 * already running, so it can stop it from anywhere). Anywhere else it does
 * nothing and is not `preventDefault`ed. Escape is taken, in the capture phase
 * and before a dialog sees it, ONLY while a recording or transcription is
 * active (`isDictationActive()`); the recording UI also carries
 * `data-popover-open=""` with `data-popover-keys="escape-only"`, so dialog.tsx
 * yields to it too (docs/architecture/prompt-composer.md). The window `blur`
 * is forwarded to the controller, which applies the hold rule.
 */
import type { DictationFieldKind } from "../../../shared/dictation.ts";
import { isMacPlatform, type PlatformNavigator } from "../platform.ts";
import {
  cancelDictation,
  isDictationActive,
  notifyWindowBlur,
  releaseDictation,
  startDictation,
  tapDictation,
  type DictationTarget,
} from "./controller.ts";
import { isDictationEnabled } from "./store.ts";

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

/** The chord's keys, ignoring the repeat flag (a repeat is not a press, but it must not leak). */
function isDictationChord(e: KeyboardEvent): boolean {
  return dictationShortcutAction({ type: "keydown", key: e.key, code: e.code, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey }) === "down";
}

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

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      if (isDictationActive()) {
        // Taken before any dialog or panel listener sees it; nothing else closes.
        e.preventDefault();
        e.stopPropagation();
        cancelDictation("escape");
      }
      return;
    }
    if (e.isComposing) return;
    if (e.repeat && isDictationChord(e)) {
      // A held chord auto-repeats: swallow the repeats so the default action never leaks through (e.g. a bookmark).
      const el = doc.activeElement;
      if (isDictationActive() || (isDictationEnabled() && dictationKindOf(el))) e.preventDefault();
      return;
    }
    if (dictationShortcutAction(e) !== "down") return;
    if (!isDictationEnabled()) return;
    if (isDictationActive()) {
      // A recording is running: the chord is its stop button, from wherever focus is.
      e.preventDefault();
      keysHeld = true;
      tapDictation("keys");
      return;
    }
    const el = doc.activeElement;
    const kind = dictationKindOf(el);
    if (!el || !kind) return;
    const target = getTarget(el as HTMLTextAreaElement | HTMLInputElement, kind);
    if (!target) return;
    e.preventDefault();
    keysHeld = true;
    startDictation(target, "keys");
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    if (!keysHeld) return;
    if (dictationShortcutAction(e) !== "up") return;
    keysHeld = false;
    releaseDictation();
  };

  const onBlur = (): void => {
    keysHeld = false;
    notifyWindowBlur();
  };

  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("keyup", onKeyUp, true);
  win.addEventListener("blur", onBlur);
  return () => {
    win.removeEventListener("keydown", onKeyDown, true);
    win.removeEventListener("keyup", onKeyUp, true);
    win.removeEventListener("blur", onBlur);
    keysHeld = false;
  };
}
