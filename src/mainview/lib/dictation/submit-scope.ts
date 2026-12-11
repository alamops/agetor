/**
 * A submit that clears or closes its field after an `await`, made safe for
 * dictation (docs/plans/agetor-whisper-review.md R-M2, review 2 R2-M1).
 *
 * The hazard: a field is still typable while its form is saving (a send box, a
 * comment box, a rename dialog). A transcript that lands in that window is
 * inserted into the field, and the `setBody("")` / `onClose()` that follows the
 * `await` throws it away without a word. The controller already knows how to
 * wait for a draft write (`trackDraftWrite`); a submit is the same thing, so
 * the whole submit, from its first line to its last clear, is registered under
 * every key a transcript for those fields would carry (the task id, a sink id,
 * the field element). `deliver()` then holds the words until the submit has
 * settled and places them after the clear (or, when the form closed, behind a
 * Copy button).
 *
 * "Settled" is not "the promise settled". The clear is a React state update that
 * renders in a later scheduler task, so at the promise's settle the box still
 * holds the old text and a closing form is still mounted: words placed then
 * land in text that was already sent (and the insert's `onChange` overrides the
 * queued clear) or in a form that is going away. The registered copy of the
 * promise therefore resolves only after `afterNextCommit()` (`commit-probe.ts`):
 * the first React commit after the settle, which carries the form's own clear or
 * unmount. The caller's promise is `run()`'s own and is never delayed.
 *
 * Exports
 *   trackSubmit(keys, run)        run `run()` and register its promise under every key
 *   dictatedFieldsIn(root)        the dictation fields (`data-dictation-kind`) inside `root`
 *   useSubmitScope()              `{ ref, track }`: the ref goes on the form's container, `track(run, extraKeys?)` wraps a submit
 *
 * Nothing here delays a submit: `run()` is called synchronously and its own
 * result is returned. A submit with nothing dictated costs one extra
 * registration and one cheap commit of the probe; a failed submit settles the
 * same way, so the dictated words land in the box that still holds the text.
 */
import { useCallback, useRef, type RefObject } from "react";
import { afterNextCommit } from "./commit-probe.ts";
import { trackDraftWrite } from "./controller.ts";

/** What a transcript for a field is keyed by: a task id, a `registerSink` id or the field element. */
export type SubmitKey = string | Element | null | undefined;

/** Every dictated field (`data-dictation-kind`, set by the `dictate` prop) inside `root`. */
export function dictatedFieldsIn(root: ParentNode | null | undefined): Element[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll("[data-dictation-kind]"));
}

/**
 * Run `run` and register it under each key until it has settled AND React has
 * committed what it queued. `run` is called before anything else happens, so a
 * transcript can never be placed between the press and the registration. The
 * returned promise is `run`'s own; only the registered copy waits for the commit.
 */
export function trackSubmit<T>(keys: readonly SubmitKey[], run: () => Promise<T>): Promise<T> {
  const p = run();
  const unique = new Set<string | Element>();
  for (const key of keys) if (key != null) unique.add(key);
  if (unique.size === 0) return p;
  // Resolves (never rejects) after the settle and the next commit, whichever way `run` ended.
  const committed = p.then(afterNextCommit, afterNextCommit);
  for (const key of unique) trackDraftWrite(key, committed);
  return p;
}

export interface SubmitScope<E extends HTMLElement> {
  /** Attach to the element that contains the form's dictated fields. */
  ref: RefObject<E | null>;
  /**
   * Wrap a submit. The fields inside `ref` (read at the call) and `extraKeys`
   * (task ids, sink ids) are the keys; read before `run` starts, so a field
   * that the submit itself unmounts is still keyed.
   */
  track: <T>(run: () => Promise<T>, extraKeys?: readonly SubmitKey[]) => Promise<T>;
}

export function useSubmitScope<E extends HTMLElement = HTMLDivElement>(): SubmitScope<E> {
  const ref = useRef<E>(null);
  const track = useCallback(
    <T,>(run: () => Promise<T>, extraKeys: readonly SubmitKey[] = []): Promise<T> =>
      trackSubmit([...dictatedFieldsIn(ref.current), ...extraKeys], run),
    [],
  );
  return { ref, track };
}
