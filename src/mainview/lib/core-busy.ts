// "Is the core answering?" watchdog behind the app-level busy banner.
//
// WHY: every webview request goes through `j()` (api.ts) → `fetchWithRecovery`
// (net-retry.ts), whose `/health` probe only runs after a *transit*
// rejection. A request the core accepted but never answers — because the
// Bun main thread is blocked (a session restore seeding a large task, a
// VACUUM) — simply hangs, and the UI shows a skeleton forever with no hint
// why. This module watches the requests `j()` registers: once any of them
// has been pending longer than `PENDING_THRESHOLD_MS`, it probes the
// unauthenticated `GET /health` route with a short abort. Two consecutive
// probes with no answer mean the core itself is stuck (not just one slow
// route), so the banner shows; the next successful probe — or every tracked
// request settling — clears it. One miss alone never shows it: the probe
// shares the webview's ~6-connections-per-host pool with the requests it
// watches, so a single probe can queue behind them on a healthy core.
//
// HEARTBEAT FIRST. A probe is itself a request, so it waits for one of the
// webview's ~6 connections per host: with the global, app and task event
// streams open for good and a few images loading, a healthy core looked stuck.
// The core now sends a heartbeat every second on the global event stream
// (`GET /events?beat=1`, src/shared/core-heartbeat.ts), a connection that is
// already open. Once a heartbeat has arrived on the current connection, the
// verdict reads the heartbeat instead of probing: no frame for
// HEARTBEAT_STALE_MS on STALE_CHECKS_TO_SHOW checks in a row means the core's
// main thread stopped ("core"); a heartbeat reporting a database request older
// than DB_BACKLOG_TO_SHOW_MS means the core answers but its database worker is
// behind ("database"). A check that itself ran late by more than
// SELF_STALL_MS means the webview's own thread was frozen, so frames may be
// waiting unread: that check judges nothing. The `/health` probe stays as the
// fallback for a stream that is down or a core that sends no heartbeat.
//
// It is purely observational: nothing is aborted, retried or re-issued
// because of it (mutations stay `retry: false` in api.ts), and the copy the
// banner shows is neutral, because the webview's ~6-connections-per-host
// cap can occasionally delay a probe on a perfectly healthy core. Expected
// blocks (the Compact database request, which freezes the core for its
// whole duration behind its own modal) suspend it via `suspendCoreBusy()`.
//
// Plan: docs/plans/non-blocking-session-restore.md (decision E, task T5).

/** How long a tracked request must be pending before the first probe. */
export const PENDING_THRESHOLD_MS = 3000;
/** Abort for one `/health` probe. Mirrors net-retry.ts's default. */
export const PROBE_TIMEOUT_MS = 1500;
/** Interval between probes while a request stays over the threshold. */
export const REPROBE_INTERVAL_MS = 2000;
/** Consecutive unanswered probes before the banner shows. */
export const FAILED_PROBES_TO_SHOW = 2;
/** No heartbeat for this long means the core's main thread is not running. */
export const HEARTBEAT_STALE_MS = 3000;
/** Interval between heartbeat checks while a request is over the threshold. */
export const HEARTBEAT_CHECK_MS = 1000;
/** Consecutive stale checks before the banner shows. */
export const STALE_CHECKS_TO_SHOW = 2;
/** A check that runs this much later than scheduled means the webview itself
 *  was frozen: it judges nothing. */
export const SELF_STALL_MS = 1500;
/** A heartbeat reporting a database request waiting this long shows the
 *  database variant of the banner. */
export const DB_BACKLOG_TO_SHOW_MS = 5000;

/** Why the banner shows: the core stopped answering, or it answers but its
 *  database worker is behind. */
export type CoreBusyReason = "core" | "database";

/** What a heartbeat frame tells the monitor. */
export interface CoreHeartbeat {
  /** How long the oldest unanswered database request has waited, in ms. */
  dbOldestMs: number;
}

type TimerHandle = ReturnType<typeof setTimeout>;

/** The one fetch shape the probe needs — narrower than `typeof fetch`
 *  (whose Bun typing carries `preconnect`) so a test double is a plain
 *  function. */
export type CoreBusyFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface CoreBusyDeps {
  fetchImpl: CoreBusyFetch;
  /** API origin, e.g. `http://127.0.0.1:4317` — the probe hits `${base}/health`. */
  base: string;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
}

export interface CoreBusyMonitor {
  /** Registers `p` as an in-flight request for its lifetime and returns a
   *  promise settling exactly like `p` (same value, same rejection). */
  trackRequest<T>(p: Promise<T>): Promise<T>;
  /** Suspends probing (and hides the banner) until the returned disposer
   *  runs. Nested suspensions stack; the disposer is idempotent. */
  suspend(): () => void;
  subscribe(fn: () => void): () => void;
  /** True once the core is judged stuck (or its database behind) and nothing
   *  suspends it. */
  getBusy(): boolean;
  /** The visible reason, or null when the banner is hidden. */
  getReason(): CoreBusyReason | null;
  /** A heartbeat frame arrived on the global event stream. */
  noteHeartbeat(beat: CoreHeartbeat): void;
  /** Any other frame arrived on it: the core's main thread is running. */
  noteCoreFrame(): void;
  /** The global event stream connected or dropped. Heartbeats count only once
   *  one has arrived on the current connection. */
  setHeartbeatConnected(connected: boolean): void;
  /** Test/HMR helper: forgets every tracked request, timer and listener. */
  reset(): void;
}

/** Builds an independent monitor. The app uses the module-level default
 *  below; tests build their own with injected fetch/clock/timers. */
export function createCoreBusyMonitor(deps: CoreBusyDeps): CoreBusyMonitor {
  const pending = new Map<number, number>(); // request id → start time
  const listeners = new Set<() => void>();
  let nextId = 1;
  let reason: CoreBusyReason | null = null;
  /** Consecutive unanswered probes since the last answer / clean slate. */
  let failedProbes = 0;
  let suspendCount = 0;
  let timer: TimerHandle | null = null;
  /** When the armed timer is due: a check that runs much later than this
   *  means the webview's own thread was frozen. */
  let timerDueAt = 0;
  let probing = false;
  /** Heartbeat channel: connected, and a heartbeat seen on this connection. */
  let streamConnected = false;
  let beatSeen = false;
  let lastFrameAt = 0;
  let dbOldestMs = 0;
  /** `now()` when `dbOldestMs` was reported. */
  let dbReportedAt = 0;
  /** Consecutive heartbeat checks that found the stream silent. */
  let staleChecks = 0;

  const visibleReason = (): CoreBusyReason | null => (suspendCount === 0 ? reason : null);
  const visibleBusy = () => visibleReason() !== null;
  const heartbeatLive = () => streamConnected && beatSeen;

  function setReason(next: CoreBusyReason | null): void {
    const before = visibleReason();
    reason = next;
    if (visibleReason() !== before) notify();
  }

  function setBusy(next: boolean): void {
    setReason(next ? "core" : null);
  }

  function notify(): void {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (e) {
        console.warn("[agetor] core-busy listener threw", e);
      }
    }
  }

  function clearTimer(): void {
    if (timer !== null) {
      deps.clearTimeout(timer);
      timer = null;
    }
  }

  function arm(ms: number, fn: () => void): void {
    timerDueAt = deps.now() + ms;
    timer = deps.setTimeout(() => {
      timer = null;
      fn();
    }, ms);
  }

  /** Oldest still-pending request's start, or null when nothing is in flight. */
  function oldestStart(): number | null {
    let oldest: number | null = null;
    for (const start of pending.values()) {
      if (oldest === null || start < oldest) oldest = start;
    }
    return oldest;
  }

  /** Re-derives what should happen next from the current state: idle when
   *  nothing is in flight (or suspended), a timer to the moment the oldest
   *  request crosses the threshold, or a verdict right now. While the banner
   *  shows, every call judges again, whatever the age of the waiting requests:
   *  the app issues requests all the time, so "nothing waits" may never come,
   *  and a young request must not keep an old verdict on screen. Safe to call
   *  from any transition — it never arms two timers or two probes. */
  function schedule(): void {
    if (probing) return; // the probe's own completion re-schedules
    clearTimer();
    const oldest = oldestStart();
    if (oldest === null) {
      // Every tracked request settled, so the core demonstrably answered.
      failedProbes = 0;
      staleChecks = 0;
      setReason(null);
      return;
    }
    if (suspendCount > 0) return; // resume() re-schedules
    const dueIn = oldest + PENDING_THRESHOLD_MS - deps.now();
    if (dueIn > 0 && reason === null) {
      arm(dueIn, schedule);
      return;
    }
    if (heartbeatLive()) {
      checkHeartbeat();
      return;
    }
    void probe();
  }

  /** One heartbeat verdict, then the next check. Runs only while the heartbeat
   *  channel is live and a tracked request is over the threshold or the banner
   *  shows. */
  function checkHeartbeat(): void {
    const now = deps.now();
    const ranLate = now - timerDueAt;
    if (ranLate > SELF_STALL_MS) {
      // The webview's own thread was held: frames may be queued unread, so
      // silence proves nothing. Start counting again.
      staleChecks = 0;
    } else if (now - lastFrameAt >= HEARTBEAT_STALE_MS) {
      staleChecks++;
    } else {
      staleChecks = 0;
    }
    failedProbes = 0;
    if (staleChecks >= STALE_CHECKS_TO_SHOW) {
      setReason("core");
    } else if (staleChecks === 0 && ranLate <= SELF_STALL_MS) {
      // The core is running: the banner shows only for a database backlog the
      // last heartbeat reported (aged by the time since it was reported).
      const backlog = dbOldestMs > 0 ? dbOldestMs + (now - dbReportedAt) : 0;
      setReason(backlog >= DB_BACKLOG_TO_SHOW_MS ? "database" : null);
    }
    arm(HEARTBEAT_CHECK_MS, schedule);
  }

  async function probe(): Promise<void> {
    probing = true;
    const controller = new AbortController();
    const abortTimer = deps.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    let alive = false;
    try {
      const res = await deps.fetchImpl(`${deps.base}/health`, { signal: controller.signal });
      alive = res.ok;
    } catch {
      alive = false;
    } finally {
      deps.clearTimeout(abortTimer);
      probing = false;
    }
    clearTimer();
    if (pending.size === 0) {
      // Everything settled while the probe ran: the core answered.
      failedProbes = 0;
      setBusy(false);
      return;
    }
    // A suspension that began mid-probe wins: the expected block it covers
    // must not flip the banner on (nor count toward it).
    if (suspendCount > 0) return;
    // Heartbeats that came back while the probe ran decide instead: an
    // obsolete probe must not raise the core banner over a live core.
    if (heartbeatLive()) {
      failedProbes = 0;
      timerDueAt = deps.now();
      schedule();
      return;
    }
    // An answer clears the banner and enough misses show it. A single miss
    // changes nothing: a banner the heartbeat raised stays up when the stream
    // drops, until a probe answers.
    failedProbes = alive ? 0 : failedProbes + 1;
    if (alive) setBusy(false);
    else if (failedProbes >= FAILED_PROBES_TO_SHOW) setBusy(true);
    // Something is still over the threshold (or will be): keep watching at
    // the re-probe cadence so the banner both appears for a newly stuck
    // core and clears as soon as it answers again.
    arm(REPROBE_INTERVAL_MS, schedule);
  }

  return {
    trackRequest<T>(p: Promise<T>): Promise<T> {
      const id = nextId++;
      pending.set(id, deps.now());
      if (timer === null && !probing) schedule();
      return p.finally(() => {
        pending.delete(id);
        if (pending.size === 0) schedule();
      });
    },
    suspend(): () => void {
      const before = visibleBusy();
      suspendCount++;
      clearTimer();
      if (visibleBusy() !== before) notify();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        suspendCount--;
        if (suspendCount === 0) {
          // Whatever the core was doing during the expected block is over or
          // about to be; start from a clean slate rather than re-showing a
          // stale verdict from before the suspension.
          reason = null;
          failedProbes = 0;
          staleChecks = 0;
          schedule();
        }
      };
    },
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getBusy: visibleBusy,
    getReason: visibleReason,
    noteHeartbeat(beat: CoreHeartbeat): void {
      const now = deps.now();
      lastFrameAt = now;
      dbOldestMs = beat.dbOldestMs;
      dbReportedAt = now;
      if (streamConnected) beatSeen = true;
      // A banner up because the core was silent clears with the next check,
      // at most HEARTBEAT_CHECK_MS away (`schedule`).
    },
    noteCoreFrame(): void {
      lastFrameAt = deps.now();
    },
    setHeartbeatConnected(connected: boolean): void {
      streamConnected = connected;
      // A heartbeat proves the channel only for the connection it came on.
      beatSeen = false;
      staleChecks = 0;
      if (!connected) {
        dbOldestMs = 0;
        // Back to probing: a banner shown from the heartbeat stays until a
        // probe answers or every request settles.
      }
    },
    reset(): void {
      clearTimer();
      pending.clear();
      listeners.clear();
      reason = null;
      failedProbes = 0;
      staleChecks = 0;
      suspendCount = 0;
      probing = false;
      streamConnected = false;
      beatSeen = false;
      lastFrameAt = 0;
      dbOldestMs = 0;
      dbReportedAt = 0;
    },
  };
}

// --- module-level default, used by api.ts and <CoreBusyBanner> -------------

let defaultDeps: CoreBusyDeps = {
  fetchImpl: (url, init) => fetch(url, init),
  base: "",
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

const defaultMonitor = createCoreBusyMonitor({
  fetchImpl: (url, init) => defaultDeps.fetchImpl(url, init),
  get base() {
    return defaultDeps.base;
  },
  now: () => defaultDeps.now(),
  setTimeout: (fn, ms) => defaultDeps.setTimeout(fn, ms),
  clearTimeout: (handle) => defaultDeps.clearTimeout(handle),
});

/** Points the default monitor at the API origin (api.ts calls this once
 *  with its `BASE`) and optionally swaps fetch/clock/timers. Kept separate
 *  from api.ts so this module never imports it — api.ts imports us. */
export function configureCoreBusy(deps: Partial<CoreBusyDeps>): void {
  defaultDeps = { ...defaultDeps, ...deps };
}

export function trackRequest<T>(p: Promise<T>): Promise<T> {
  return defaultMonitor.trackRequest(p);
}

export function suspendCoreBusy(): () => void {
  return defaultMonitor.suspend();
}

export function subscribeCoreBusy(fn: () => void): () => void {
  return defaultMonitor.subscribe(fn);
}

export function getCoreBusy(): boolean {
  return defaultMonitor.getBusy();
}

export function getCoreBusyReason(): CoreBusyReason | null {
  return defaultMonitor.getReason();
}

/** api.ts calls these from the global event stream's handlers. */
export function noteCoreHeartbeat(beat: CoreHeartbeat): void {
  defaultMonitor.noteHeartbeat(beat);
}

export function noteCoreFrame(): void {
  defaultMonitor.noteCoreFrame();
}

export function setCoreHeartbeatConnected(connected: boolean): void {
  defaultMonitor.setHeartbeatConnected(connected);
}
