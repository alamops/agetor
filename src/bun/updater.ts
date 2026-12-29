import { Updater } from "electrobun/bun";
import { publishGlobalEvent } from "./orchestrator.ts";
import { dataDir } from "./db-path.ts";
import { armForceQuit, consumeForceQuit } from "./quit-guard.ts";
import {
  UPDATE_RESUME_MAX_AGE_MS,
  defaultUpdateBackgroundDeps,
  prepareBackgroundForUpdate,
  resumeBackgroundAfterUpdate,
} from "./update-background.ts";
import type { UpdateStatus } from "../shared/types.ts";

/**
 * Wraps Electrobun's `Updater` with the tiny surface our UI needs:
 *
 *   - A coarse-grained status (`UpdateStatus`) that hides the ~25 substates
 *     the underlying state machine emits — the UI only renders "is there
 *     something to install, yes/no" + an error fallback.
 *   - One periodic poller that runs on app start + every 6 hours.
 *   - A single public broadcast channel (the global SSE stream) so the
 *     webview learns about updates without polling.
 *
 * The Electrobun `Updater` is stateful and singleton-shaped — every fn here
 * touches the same instance. We keep the latest status + version cached
 * here too so a fresh client (SSE is live-only, no replay) can `GET
 * /updates/status` and render the current state without waiting for the
 * next event tick.
 */

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

export interface UpdaterSnapshot {
  status: UpdateStatus;
  version: string | null;
  /** Last error message, surfaced for diagnostics. Cleared on next successful tick. */
  error: string | null;
  /** Wall-clock ts of the last check (success or failure). */
  lastCheckedAt: number | null;
}

let snapshot: UpdaterSnapshot = {
  status: "idle",
  version: null,
  error: null,
  lastCheckedAt: null,
};

let pollTimer: ReturnType<typeof setInterval> | null = null;
let inFlight: Promise<void> | null = null;

function setStatus(status: UpdateStatus, opts: { version?: string | null; error?: string | null; message?: string | null } = {}) {
  snapshot = {
    status,
    version: opts.version !== undefined ? opts.version : snapshot.version,
    error: opts.error !== undefined ? opts.error : (status === "error" ? snapshot.error : null),
    lastCheckedAt: status === "checking" ? snapshot.lastCheckedAt : Date.now(),
  };
  publishGlobalEvent({
    kind: "update",
    status,
    version: snapshot.version,
    message: opts.message ?? snapshot.error ?? null,
    ts: Date.now(),
  });
}

export function getUpdateSnapshot(): UpdaterSnapshot {
  return { ...snapshot };
}

/**
 * Probe the update feed; if a newer hash is published, download the bundle
 * so it's staged for `applyUpdate()`. Coalesces concurrent callers onto a
 * single in-flight check — the periodic timer and a manual UI trigger can
 * race otherwise.
 */
export async function checkForUpdate(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      setStatus("checking");
      const info = await Updater.checkForUpdate();
      if (info.error) {
        setStatus("error", { error: info.error, message: info.error });
        return;
      }
      if (!info.updateAvailable) {
        setStatus("idle", { version: info.version });
        return;
      }
      if (info.updateReady) {
        setStatus("ready", { version: info.version });
        return;
      }
      // Update available but not yet downloaded — fetch the bundle now so
      // the UI's "Restart now" button is instant when the user clicks.
      setStatus("downloading", { version: info.version });
      try {
        await Updater.downloadUpdate();
        setStatus("ready", { version: info.version });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setStatus("error", { error: msg, message: `update download failed: ${msg}` });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // The most common error here in dev is "channel === 'dev', updates
      // disabled" — Updater short-circuits but doesn't throw, so this
      // branch is reserved for real failures (network down, malformed
      // update.json, etc).
      setStatus("error", { error: msg, message: msg });
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** What `applyUpdate` needs from Electrobun's `Updater` and the quit machinery; the defaults are the real ones. */
export interface ApplyUpdateDeps {
  /** Electrobun's `Updater.applyUpdate()`. */
  apply(): Promise<void>;
  /** Electrobun's status log, oldest first: the only record of how `apply()` ended, since it resolves on failure too. */
  statusLog(): Array<{ status: string; message?: string; details?: { errorMessage?: string } }>;
  prepareBackground(): Promise<unknown>;
  /** Undo `prepareBackground` after a failed update: the supervisor stopped for it comes back, the handback marker goes. */
  restoreBackground(): void;
  armForceQuit(): void;
  consumeForceQuit(): unknown;
}

const defaultApplyDeps: ApplyUpdateDeps = {
  apply: () => Updater.applyUpdate(),
  statusLog: () => Updater.getStatusHistory(),
  prepareBackground: () => prepareBackgroundForUpdate(defaultUpdateBackgroundDeps(dataDir)),
  restoreBackground: () => {
    const deps = defaultUpdateBackgroundDeps(dataDir);
    // Windows and Linux: start the supervisor the update stopped (it reads the marker). Elsewhere nothing was stopped; the marker only
    // told the supervisor a quit was an update, and it must not outlive a quit that never came.
    if (deps.usesStartupEntry) resumeBackgroundAfterUpdate(deps);
    else deps.takeHandbackMarker(UPDATE_RESUME_MAX_AGE_MS, dataDir);
  },
  armForceQuit: () => { armForceQuit({ completely: false, tasks: "keep" }); },
  consumeForceQuit: () => consumeForceQuit(),
};

/**
 * Apply the staged update: Electrobun replaces the .app on disk, quits, and relaunches into the new bundle. Callers check
 * `getUpdateSnapshot().status === "ready"` first (the route handler does, and answers 409 otherwise).
 *
 * A successful `Updater.applyUpdate()` ends by logging `complete` and calling `quit()`. A failed one (no staged update, a bad
 * archive, the replace failing) logs `error` or stops part way and RESOLVES, so a try/catch never sees it. What is observable is
 * that log: unless this call's last entry is `complete`, the update did not start, and the force-quit flag armed for its quit is
 * taken back (otherwise the user's next, ordinary Cmd+Q skips the dialog and, on Windows and Linux, the background core the update
 * stopped stays stopped). The status becomes `error`, which the next check turns back into `ready` or a new download.
 */
export async function applyUpdate(deps: ApplyUpdateDeps = defaultApplyDeps): Promise<void> {
  // An update never asks about tasks and never stops them: the agents live in their hosts. What it does about the background
  // supervisor: on macOS it tells it this quit is an update (D8), so it takes the port back and waits for the relaunch instead of
  // reading the app's disappearance as a crash; on Windows and Linux the supervisor (on Windows a `bun.exe`, which the updater waits for with no end)
  // and its core are stopped first, and the new app starts them again (P6, update-background.ts). Never blocks the update for
  // more than the bounded wait.
  try {
    await deps.prepareBackground();
  } catch (err) {
    console.warn("[agetor] preparing the background supervisor for the update failed:", err);
  }
  // The quit the update makes never asks and never stops the tasks (§7.2): the force-quit flag is armed for it with
  // "keep", so `before-quit` lets it through without the dialog and the agents go on in their hosts.
  deps.armForceQuit();
  let logged = 0;
  try {
    logged = deps.statusLog().length;
  } catch {
    /* no log to read: the end of the call is judged from what it gives below */
  }
  const giveUp = (reason: string): void => {
    // The update did not quit the app: the flag is not left armed for the user's next, ordinary quit.
    deps.consumeForceQuit();
    try {
      deps.restoreBackground();
    } catch (err) {
      console.warn("[agetor] restoring the background supervisor after the failed update failed:", err);
    }
    console.warn(`[agetor] the update did not start: ${reason}`);
    setStatus("error", { error: reason, message: `update failed: ${reason}` });
  };
  try {
    await deps.apply();
  } catch (err) {
    giveUp(err instanceof Error ? err.message : String(err));
    throw err;
  }
  let entries: ReturnType<ApplyUpdateDeps["statusLog"]> = [];
  try {
    entries = deps.statusLog().slice(logged);
  } catch {
    /* judged below: no entries is a failure */
  }
  if (entries[entries.length - 1]?.status === "complete") return; // quit() has been called: the quit flag is for it
  const failure = [...entries].reverse().find((e) => e.status === "error");
  giveUp(failure?.details?.errorMessage ?? failure?.message ?? "the update could not be installed");
}

/**
 * Kick off the initial check and arm the periodic poller. Idempotent — a
 * second call is a no-op so test fixtures that import `index.ts` twice
 * don't end up with two timers running.
 */
export function startUpdaterLoop(): void {
  if (pollTimer) return;
  // Defer the first check past app-start critical-path so it doesn't slow
  // window open / DB warmup. 5 s is well under the user's first interaction.
  setTimeout(() => { void checkForUpdate(); }, 5_000);
  pollTimer = setInterval(() => { void checkForUpdate(); }, CHECK_INTERVAL_MS);
}

/** Test hook: stops the timer so tests don't leak handles. */
export function stopUpdaterLoop(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
