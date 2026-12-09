/**
 * Which fields have an IME composition open (R6-S3 of docs/plans/agetor-whisper-review-6.md).
 *
 * A transcript that is inserted while the user is composing with an input method (Japanese, Chinese, Korean) freezes the
 * half-typed word: the box held "abc にほ" (not yet converted) and became "abc にほ Hello world.". The controller asks here
 * before it writes into a focused field and waits for the composition to end.
 *
 * Exports
 *   trackComposition(win)              capture-phase `compositionstart` / `compositionupdate` / `compositionend` listeners on the
 *                                      window; returns the disposer. Installed by `installDictationShortcut`, so it lives and dies
 *                                      with the shortcut.
 *   isComposingIn(el)                  a composition is open in `el` (the event's target; focus is implied: the browser only
 *                                      composes in the focused field)
 *   waitForCompositionEnd(el, ms, timers, maxMs)
 *                                      resolves `true` when the composition in `el` ends, `false` when it is still open `ms` after its
 *                                      last `compositionupdate` (the user pauses) or `maxMs` after the wait began (a hard stop), so the
 *                                      words always land (R7-S3). `timers` is the controller's clock (a fake one in tests).
 *
 * State is a WeakSet of the elements that started a composition and have not ended it, so a field that goes away takes its flag
 * with it, and disposing the tracker clears every flag (a composition left open when the shortcut is removed is forgotten).
 */

type Listener = (e: Event) => void;
type CompositionWin = Pick<Window, "addEventListener" | "removeEventListener">;

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

let composing = new WeakSet<object>();
interface Waiter {
  /** The composition ended (or nothing will end it any more). */
  resume: () => void;
  /** The composition changed: the idle limit starts again. */
  bump: () => void;
}
/** Callbacks waiting for the end of the composition in an element. */
const waiters = new Map<object, Set<Waiter>>();

function targetOf(e: Event): object | null {
  const t = (e as { target?: unknown }).target;
  return t !== null && typeof t === "object" ? t : null;
}

export function trackComposition(win: CompositionWin): () => void {
  const onStart: Listener = (e) => {
    const t = targetOf(e);
    if (t) composing.add(t);
  };
  // Every keystroke of the composition is an update: someone who is typing is not idle, however long the word takes (R7-S3).
  const onUpdate: Listener = (e) => {
    const t = targetOf(e);
    if (!t) return;
    for (const w of [...(waiters.get(t) ?? [])]) w.bump();
  };
  const onEnd: Listener = (e) => {
    const t = targetOf(e);
    if (!t) return;
    composing.delete(t);
    const waiting = waiters.get(t);
    if (!waiting) return;
    waiters.delete(t);
    for (const w of [...waiting]) w.resume();
  };
  win.addEventListener("compositionstart", onStart, true);
  win.addEventListener("compositionupdate", onUpdate, true);
  win.addEventListener("compositionend", onEnd, true);
  return () => {
    win.removeEventListener("compositionstart", onStart, true);
    win.removeEventListener("compositionupdate", onUpdate, true);
    win.removeEventListener("compositionend", onEnd, true);
    composing = new WeakSet();
    // Nothing will end those compositions now: let every waiter go on.
    const all = [...waiters.values()];
    waiters.clear();
    for (const set of all) for (const w of [...set]) w.resume();
  };
}

export function isComposingIn(el: object): boolean {
  return composing.has(el);
}

/**
 * Resolves `true` when the composition in `el` ended (or none is open), `false` when the limit ran out first: `ms` with no
 * `compositionupdate` in `el`, or `maxMs` since the wait began. A `false` means the composition is still open, so what the caller
 * writes must not replace the field's selection: that selection belongs to the input method.
 */
export function waitForCompositionEnd(el: object, ms: number, timers: Timers, maxMs: number = Number.POSITIVE_INFINITY): Promise<boolean> {
  if (!composing.has(el)) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let idle: unknown;
    let hard: unknown;
    const finish = (ended: boolean): void => {
      timers.clearTimeout(idle);
      if (hard !== undefined) timers.clearTimeout(hard);
      const set = waiters.get(el);
      if (set) {
        set.delete(waiter);
        if (set.size === 0) waiters.delete(el);
      }
      resolve(ended);
    };
    const arm = (): void => {
      timers.clearTimeout(idle);
      idle = timers.setTimeout(() => finish(false), ms);
    };
    const waiter: Waiter = { resume: () => finish(true), bump: arm };
    const set = waiters.get(el) ?? new Set<Waiter>();
    set.add(waiter);
    waiters.set(el, set);
    arm();
    if (Number.isFinite(maxMs)) hard = timers.setTimeout(() => finish(false), maxMs);
  });
}
