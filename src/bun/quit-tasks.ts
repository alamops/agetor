// What a quit does about the agents that are working (docs/plans/agent-host-claude-sdk.md T62, §7.2, §7.5). One place, called
// by the app's quit sequence (`index.ts`) and the headless core's shutdown (`headless.ts`), so both do the same:
//
//   "keep"  the connections to the agent hosts close and nothing else; every agent goes on in its host, and a session an
//           earlier build left in a terminal is kept for the next core to follow (§7.5: a plain quit never ends it);
//   "stop"  "Stop all and quit": every task with a live run is stopped as its Stop button does it, `stop` is sent to every
//           host of this data folder (≤ 2 s, then a verified forced end of any that did not answer), runs still running are
//           marked cancelled, and the old build's sessions are ended (verified, never by name).
//
// The default is "keep": a missing or unknown choice never stops anything.

import type { QuitTasksChoice } from "../shared/types.ts";
import { detachOneshotHostsOnQuit, stopAllOnQuit } from "./orchestrator.ts";
import { QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS } from "./quit-budget.ts";
import { endLegacyOnQuit } from "./legacy-tmux/index.ts";

export { QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS };

export interface QuitTasksDeps {
  /** `stopAllOnQuit`. */
  stopAll(): Promise<unknown>;
  /** `detachOneshotHostsOnQuit`: close the connections to the one-shot and ACP hosts. */
  detach(): unknown;
  /** `endLegacyOnQuit`. */
  endLegacy(opts: { stopTasks: boolean }): Promise<boolean>;
  log(msg: string): void;
}

const realDeps: QuitTasksDeps = {
  stopAll: () => stopAllOnQuit(),
  detach: () => detachOneshotHostsOnQuit(),
  endLegacy: (opts) => endLegacyOnQuit(opts),
  log: (msg) => console.warn(msg),
};

/**
 * The agents' part of a quit sequence, reading the choice again when it is done: a "Stop all" asked for while a keeping quit
 * was already closing the connections still stops every task (S46). A choice that is already "stop" is applied once.
 */
export async function applyQuitTasksStrongest(current: () => QuitTasksChoice, deps?: QuitTasksDeps): Promise<void> {
  const first = current();
  await applyQuitTasks(first, deps);
  if (first !== "stop" && current() === "stop") await applyQuitTasks("stop", deps);
}

function bounded(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([p.then(() => undefined), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Apply the quit's choice about the tasks. Never throws; every step is bounded. */
export async function applyQuitTasks(choice: QuitTasksChoice, deps: QuitTasksDeps = realDeps): Promise<void> {
  const stopTasks = choice === "stop";
  if (stopTasks) {
    await bounded(deps.stopAll(), QUIT_STOP_ALL_MAX_MS).catch((err: unknown) => deps.log(`[agetor] stopping the tasks on quit failed: ${String(err)}`));
  }
  try {
    deps.detach();
  } catch (err) {
    deps.log(`[agetor] closing the connections to the agent hosts on quit failed: ${String(err)}`);
  }
  await bounded(deps.endLegacy({ stopTasks }), QUIT_LEGACY_MAX_MS).catch((err: unknown) => deps.log(`[agetor] ending the sessions of an earlier version on quit failed: ${String(err)}`));
}
