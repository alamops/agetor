/**
 * "React has committed what the submit queued" as a promise (docs/plans/agetor-whisper-review-2.md R2-M1).
 *
 * A submit ends with `setText("")` or `onClose()` after an `await`. React renders that in a later scheduler task, so the
 * submit's promise settles BEFORE the box is cleared or the form is gone. A transcript placed in that gap goes into the
 * old text (and the queued clear or the handler of the insert then overrides it) or into a form that is closing. So
 * `trackSubmit` (`submit-scope.ts`) does not count a submit as settled when its promise does, but when this probe has
 * seen a commit that came after the settle.
 *
 * How: `CommitProbe` is mounted once, inside the same React root as every form (`DictationProvider` in `App.tsx`). It
 * owns a counter. `afterNextCommit()` is called in the task where the submit settled, so the bump it makes is queued in
 * the same lane as the form's own `setX("")` / `onClose()` and renders in the same batch; the probe's passive effect
 * runs after that commit and resolves the waiters whose bump is in it. No timer decides anything: the commit does.
 *
 * Three bounded exits, so a hold never outlives its use:
 *   - no probe is mounted (a unit test, a window without the provider): the wait is over at once, which is how a submit
 *     was settled before this module existed;
 *   - the probe unmounts (the window is going away): every waiter is released;
 *   - the probe is mounted but React never commits (a render that keeps throwing, a hung main thread): `capMs`, then
 *     the wait ends anyway. The controller's own 10 s bound on a held transcript (`DRAFT_WRITE_WAIT_MS`) sits above it.
 *
 * Exports
 *   CommitProbe()                     the component to mount (renders nothing)
 *   afterNextCommit()                 resolves after the commit that follows this call (or at once with no probe)
 *   registerCommitProbe(probe, opts)  what `CommitProbe` does on mount; a test installs a fake one
 */
import { useEffect, useRef, useState } from "react";

/** A mounted probe, as `afterNextCommit` sees it. */
export interface CommitProbeApi {
  /** Ask React for one more commit; resolves once a commit that includes this request has happened. */
  wait(): Promise<void>;
}

/** Longer than any real commit, shorter than the 10 s the controller holds a transcript for. */
const DEFAULT_CAP_MS = 3_000;

let active: { probe: CommitProbeApi; capMs: number } | null = null;

/** Install `probe` as the one `afterNextCommit` asks. Returns the function that removes it (and only it). */
export function registerCommitProbe(probe: CommitProbeApi | null, opts: { capMs?: number } = {}): () => void {
  if (!probe) {
    active = null;
    return () => undefined;
  }
  const entry = { probe, capMs: opts.capMs ?? DEFAULT_CAP_MS };
  active = entry;
  return () => {
    if (active === entry) active = null;
  };
}

/** Resolves once React has committed what was queued before this call. Never rejects. */
export function afterNextCommit(): Promise<void> {
  const entry = active;
  if (!entry) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (): void => {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
      resolve();
    };
    timer = setTimeout(done, entry.capMs);
    entry.probe.wait().then(done, done);
  });
}

interface Waiter {
  /** The number of the bump this waiter asked for: it is in every render whose counter is at least this. */
  ticket: number;
  resolve: () => void;
}

/** Mount once under the app's React root. Renders nothing. */
export function CommitProbe(): null {
  const [commits, setCommits] = useState(0);
  // Per mount: the counter and the waiters restart together with the state.
  const mine = useRef<{ asked: number; waiters: Waiter[] }>({ asked: 0, waiters: [] });

  useEffect(() => {
    const me = mine.current;
    const off = registerCommitProbe({
      wait: () =>
        new Promise<void>((resolve) => {
          me.waiters.push({ ticket: ++me.asked, resolve });
          setCommits((n) => n + 1);
        }),
    });
    return () => {
      off();
      // The tree is going away: nothing will commit for these any more.
      for (const w of me.waiters.splice(0)) w.resolve();
    };
  }, []);

  // Runs after the commit of every render of this component: the ones whose bump is in `commits` are done.
  useEffect(() => {
    const me = mine.current;
    if (me.waiters.length === 0) return;
    const ready = me.waiters.filter((w) => w.ticket <= commits);
    if (ready.length === 0) return;
    me.waiters = me.waiters.filter((w) => w.ticket > commits);
    for (const w of ready) w.resolve();
  }, [commits]);

  return null;
}
