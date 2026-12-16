/**
 * The death-watch scheduler the transcript reader (`claude-session-tailer.ts`) runs for every session with a turn in
 * flight. A backend that tracks its session itself (the agent host's client connection: `controlKnownAlive`,
 * `subscribeGone`) lets the watch back off to a safety backstop and wake at once when the session is reported gone;
 * a backend that does not is probed every `pollMs`. It was part of `session-liveness.ts`, whose pane-pid probe went
 * with the terminal driver.
 */

/** Safety backstop interval while the backend itself reports the session alive (and pushes its end), instead of the
 *  steady-state poll, while preserving an upper bound on recovery. */
export const DEATH_CONTROL_BACKSTOP_MS = 15_000;

export type AdaptiveDeathTickResult = "ok" | "fast" | "stop";

export interface AdaptiveDeathWatchHandle {
  stop(): void;
}

export interface AdaptiveDeathWatchOptions {
  sessionName: string;
  pollMs: number;
  controlBackstopMs?: number;
  controlKnownAlive: (sessionName: string) => boolean | null;
  subscribeSessionGone: (sessionName: string, onGoneOrDisconnect: () => void) => () => void;
  /** Run one tick. Return:
   *   - `"stop"` when death fired (watch tears itself down),
   *   - `"fast"` when caller wants the next tick at `pollMs` (e.g., confirming
   *     consecutive `gone` misses, or waiting for a log file `fs.watch` to attach),
   *   - `"ok"` when healthy — backs off to `controlBackstopMs` while control
   *     mode confirms the session is alive, else stays at `pollMs`. */
  onTick: () => Promise<AdaptiveDeathTickResult>;
}

/**
 * Push-aware death-watch scheduler.
 *
 * When the backend confirms the session is live (`controlKnownAlive`), the watch suspends its poll loop in favor of a
 * 15 s safety backstop + an immediate push wake via `subscribeSessionGone` whenever the backend reports the session
 * gone or its connection lost. When the backend cannot say (`null`), it runs at `pollMs`.
 */
export function createAdaptiveDeathWatch(opts: AdaptiveDeathWatchOptions): AdaptiveDeathWatchHandle {
  const backstopMs = opts.controlBackstopMs ?? DEATH_CONTROL_BACKSTOP_MS;
  let stopped = false;
  let tickInFlight = false;
  let wakeRequested = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runTick();
    }, delayMs);
    timer.unref?.();
  };

  const runTick = () => {
    if (stopped) return;
    if (tickInFlight) {
      wakeRequested = true;
      return;
    }
    tickInFlight = true;
    wakeRequested = false;
    void opts
      .onTick()
      .then((res) => {
        if (stopped) return;
        if (res === "stop") {
          stop();
          return;
        }
        if (wakeRequested) {
          wakeRequested = false;
          schedule(0);
          return;
        }
        const canBackoff = res === "ok" && opts.controlKnownAlive(opts.sessionName) === true;
        schedule(canBackoff ? backstopMs : opts.pollMs);
      })
      .catch(() => {
        if (!stopped) schedule(opts.pollMs);
      })
      .finally(() => {
        tickInFlight = false;
      });
  };

  const unsub = opts.subscribeSessionGone(opts.sessionName, () => {
    if (stopped) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
      runTick();
    } else if (tickInFlight) {
      wakeRequested = true;
    }
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    unsub();
  };

  // Always run the first tick after `pollMs` so drivers that attach a log
  // watcher inside `onTick` can return `"fast"` until the file appears, then
  // back off to `backstopMs` once healthy.
  schedule(opts.pollMs);

  return { stop };
}
