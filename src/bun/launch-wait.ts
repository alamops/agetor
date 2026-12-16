// Waiting for the host of an earlier turn of a task to leave before a new host starts (docs/plans/agent-host-claude-sdk.md
// §3.2, §7.8: waiting for a host is never a failure and has no clock of its own). Shared by every kind that starts a
// host: the one-shot kinds (`oneshot-turn.ts`) and Claude (`claude-sdk-driver.ts`), which is why it is not in either.

import { HostLaunchRefusedError } from "./host/launcher.ts";

/** How long a refused launch is tried again every `LAUNCH_FREE_STEP_MS`; after it the pauses are `LAUNCH_FREE_SLOW_STEP_MS`. */
export const LAUNCH_FREE_WAIT_MS = 15_000;
/** The fixed pause between two tries, for the first `LAUNCH_FREE_WAIT_MS`. */
export const LAUNCH_FREE_STEP_MS = 250;
/** The pause between two tries once the previous host has been in the way longer than `LAUNCH_FREE_WAIT_MS`. */
export const LAUNCH_FREE_SLOW_STEP_MS = 2_000;

/** A launch that was waiting for a refused host slot was taken away (Stop, delete, archive, a harness switch) before it started. */
export class LaunchCancelledError extends Error {
  constructor() {
    super("stopped before the agent launched");
    this.name = "LaunchCancelledError";
  }
}

/**
 * Run `start` (one launch of a host) and try it again while the launcher refuses it because a host of the task is still
 * alive, not yet verified dead, or a launch of the task is in progress. Waiting for a host is never a failure (§7.8,
 * §3.2: an unverified host is not a dead one): the wait has no end of its own, only a pause that grows from
 * `LAUNCH_FREE_STEP_MS` to `LAUNCH_FREE_SLOW_STEP_MS` after `LAUNCH_FREE_WAIT_MS`. `cancelled` is asked before and after
 * each pause and ends the wait with `LaunchCancelledError` (the caller's Stop). A test may pass `maxMs`: after it the last refusal
 * goes up. Any other failure goes up at once.
 */
export async function launchWhenFree<T>(
  start: () => Promise<T>,
  o: {
    maxMs?: number;
    stepMs?: number;
    slowStepMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    cancelled?: () => boolean | Promise<boolean>;
    /** Called once, when the first try is refused: the run shows that it is waiting, not stuck. */
    onWaiting?: () => void;
  } = {},
): Promise<T> {
  const stepMs = o.stepMs ?? LAUNCH_FREE_STEP_MS;
  const slowStepMs = o.slowStepMs ?? LAUNCH_FREE_SLOW_STEP_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const began = now();
  const deadline = o.maxMs === undefined ? null : began + o.maxMs;
  let waiting = false;
  for (;;) {
    try {
      return await start();
    } catch (err) {
      if (!(err instanceof HostLaunchRefusedError) || (deadline !== null && now() >= deadline)) throw err;
    }
    if (!waiting) {
      waiting = true;
      o.onWaiting?.();
    }
    if (o.cancelled && (await o.cancelled())) throw new LaunchCancelledError();
    await sleep(now() - began >= LAUNCH_FREE_WAIT_MS ? slowStepMs : stepMs);
    // Asked again after the pause: the host in the way may have left during it, and the next try would then launch.
    if (o.cancelled && (await o.cancelled())) throw new LaunchCancelledError();
  }
}
