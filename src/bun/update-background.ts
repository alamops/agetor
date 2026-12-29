// What an update does about the background supervisor and its core (docs/plans/agent-host-claude-sdk.md P6, T62).
//
// An update never asks about tasks and never stops them: the agents live in their own hosts, which a restart of the app does
// not touch (on Windows a host runs from a copy of the runtime in the data folder, P5, so the installer does not wait for it).
//
// The supervisor is another matter on Windows. It is a `bun.exe` in the install folder, and Electrobun's updater waits with
// no end while any `bun.exe` is running, then replaces the folder (F20, F21): an update with the background option on hangs
// today. So before the update is applied on Windows the supervisor is asked to stop (its core child is ended with it), the
// wait is bounded, and a marker is left; the new app finds the marker, sees the background option is still on, and starts the
// supervisor again. Linux does the same, because nothing there starts the supervisor again before the next login: left alone, the old
// version would go on in the background. On macOS nothing is stopped: launchd restarts the job, and the marker tells the supervisor the app's
// disappearance is an update, not a crash (D8).
//
// A leaf: `login-daemon-state.ts`, `core-creds.ts` and `login-item-helper.ts` only, no database, no Electrobun; every effect is
// a dependency, so the sequence runs under fakes.

import { isPidAlive } from "./core-creds.ts";
import {
  liveSupervisor,
  requestSupervisorStop,
  takeHandbackMarker,
  writeHandbackMarker,
  type LoginDaemonState,
} from "./login-daemon-state.ts";
import { startSupervisor, startupEntryExists, USES_STARTUP_ENTRY } from "./login-item-helper.ts";

/** How long the supervisor and its core get to leave before the update goes on anyway. */
export const UPDATE_STOP_WAIT_MS = 15_000;
/** How long after an update the new app still counts the marker as its own. An install and a relaunch take far less. */
export const UPDATE_RESUME_MAX_AGE_MS = 15 * 60_000;

export interface UpdateBackgroundDeps {
  usesStartupEntry: boolean;
  dataDir: string;
  liveSupervisor(dataDir: string): LoginDaemonState | null;
  requestSupervisorStop(dataDir: string): void;
  writeHandbackMarker(dataDir: string): void;
  takeHandbackMarker(maxAgeMs: number, dataDir: string): { reason: "update"; at: number } | null;
  isPidAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  startSupervisor(dataDir: string): boolean;
  startupEntryExists(): boolean;
  log(msg: string): void;
}

export function defaultUpdateBackgroundDeps(dataDir: string): UpdateBackgroundDeps {
  return {
    usesStartupEntry: USES_STARTUP_ENTRY,
    dataDir,
    liveSupervisor: (d) => liveSupervisor(d),
    requestSupervisorStop: (d) => requestSupervisorStop(d),
    writeHandbackMarker: (d) => writeHandbackMarker("update", d),
    takeHandbackMarker: (ms, d) => takeHandbackMarker(ms, d),
    isPidAlive,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    startSupervisor: (d) => startSupervisor(d),
    startupEntryExists: () => startupEntryExists(),
    log: (m) => console.warn(m),
  };
}

export type PrepareUpdateResult =
  /** macOS: the supervisor was told this quit is an update and takes the port back. */
  | { kind: "handed-back" }
  /** Windows and Linux, no supervisor was running: nothing to stop and nothing to start again. */
  | { kind: "none" }
  /** Windows and Linux: the supervisor and its core are gone. A marker asks the new app to start it again. */
  | { kind: "stopped" }
  /** Windows and Linux: they were still there after the wait. The update goes on; the marker is left. */
  | { kind: "stuck"; supervisorPid: number; corePid: number | null };

/** Before `Updater.applyUpdate()`. Never throws; bounded by `waitMs`. */
export async function prepareBackgroundForUpdate(deps: UpdateBackgroundDeps, waitMs: number = UPDATE_STOP_WAIT_MS): Promise<PrepareUpdateResult> {
  if (!deps.usesStartupEntry) {
    try {
      deps.writeHandbackMarker(deps.dataDir);
    } catch (err) {
      deps.log(`[agetor] failed to write the update handback marker: ${String(err)}`);
    }
    return { kind: "handed-back" };
  }
  const sup = deps.liveSupervisor(deps.dataDir);
  if (!sup) return { kind: "none" };
  try {
    deps.requestSupervisorStop(deps.dataDir);
  } catch (err) {
    deps.log(`[agetor] failed to write the supervisor stop request: ${String(err)}`);
  }
  // The marker is the memory that the background option was on, for the new app (the supervisor, once stopped, never reads it).
  try {
    deps.writeHandbackMarker(deps.dataDir);
  } catch (err) {
    deps.log(`[agetor] failed to write the update marker: ${String(err)}`);
  }
  const gone = (): boolean => deps.liveSupervisor(deps.dataDir) === null && (sup.corePid === null || !deps.isPidAlive(sup.corePid));
  const deadline = deps.now() + waitMs;
  while (!gone() && deps.now() < deadline) await deps.sleep(200);
  if (gone()) return { kind: "stopped" };
  // It did not leave in time. Nothing is signalled by pid here: a pid read from a file is not proof of whose process it is.
  // The update goes on and the installer's own wait decides; the marker stays so the new app starts it again.
  deps.log("[agetor] the background supervisor was still running when the update was applied");
  return { kind: "stuck", supervisorPid: sup.pid, corePid: sup.corePid };
}

/**
 * At the new app's start. When the update stopped the supervisor (the marker), the background option is still on (its Startup
 * entry exists) and no supervisor runs, start it again. True when it was started. Never throws.
 */
export function resumeBackgroundAfterUpdate(deps: UpdateBackgroundDeps, maxAgeMs: number = UPDATE_RESUME_MAX_AGE_MS): boolean {
  if (!deps.usesStartupEntry) return false;
  try {
    // On macOS the supervisor itself consumes the marker; here, only an app on Windows or Linux reads it.
    const marker = deps.takeHandbackMarker(maxAgeMs, deps.dataDir);
    if (!marker) return false;
    if (!deps.startupEntryExists()) return false;
    if (deps.liveSupervisor(deps.dataDir) !== null) return false;
    return deps.startSupervisor(deps.dataDir);
  } catch (err) {
    deps.log(`[agetor] starting the background supervisor again after the update failed: ${String(err)}`);
    return false;
  }
}
