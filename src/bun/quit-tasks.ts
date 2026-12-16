// What a quit does about the agents that are working (docs/plans/agent-host-claude-sdk.md T62, §7.2, §7.5). One place, called
// by the app's quit sequence (`index.ts`) and the headless core's shutdown (`headless.ts`), so both do the same:
//
//   "keep"  every idle Claude session is asked to end (the host decides; one that is working goes on), then the connections
//           to the agent hosts close; every agent that is working goes on in its host, and a session an earlier build left
//           in a terminal is kept for the next core to follow (§7.5: a plain quit never ends it);
//   "stop"  "Stop all and quit": every task with a live run is stopped as its Stop button does it, `stop` is sent to every
//           host of this data folder (≤ 2 s, then a verified forced end of any that did not answer), runs still running are
//           marked cancelled, and the old build's sessions are ended (verified, never by name).
//
// The default is "keep": a missing or unknown choice never stops anything.

import type { QuitTasksChoice } from "../shared/types.ts";
import { detachOneshotHostsOnQuit, stopAllOnQuit } from "./orchestrator.ts";
import { releaseIdleSessionsOnQuit } from "./claude-sdk-driver.ts";
import { QUIT_DRAIN_MAX_MS, QUIT_IDLE_RELEASE_MAX_MS, QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS, QUIT_TASKS_MAX_MS } from "./quit-budget.ts";
import { endLegacyOnQuit } from "./legacy-tmux/index.ts";
import { drainCoreForQuit, type QuitDrainDeps } from "./boot-db.ts";
import type { BeforeQuitDecision, BeforeQuitDeps } from "./quit-launch-gate.ts";
import { closeDb } from "./db-async.ts";

export { QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS };

export interface QuitTasksDeps {
  /** `stopAllOnQuit`. */
  stopAll(): Promise<unknown>;
  /** `detachOneshotHostsOnQuit`: close the connections to the one-shot and ACP hosts. */
  detach(): unknown;
  /** `releaseIdleSessionsOnQuit`: ask every idle Claude session to end (a quit that keeps the tasks). Optional for a test. */
  releaseIdle?(): Promise<unknown>;
  /** `endLegacyOnQuit`. */
  endLegacy(opts: { stopTasks: boolean }): Promise<boolean>;
  log(msg: string): void;
}

const realDeps: QuitTasksDeps = {
  stopAll: () => stopAllOnQuit(),
  detach: () => detachOneshotHostsOnQuit(),
  releaseIdle: () => releaseIdleSessionsOnQuit(),
  endLegacy: (opts) => endLegacyOnQuit(opts),
  log: (msg) => console.warn(msg),
};

/**
 * The agents' part of one quit sequence. `apply` applies the strongest choice asked for so far that has not been applied
 * yet: "keep" once, then "stop" once if a "Stop all" arrived meanwhile. The quit calls it in its effects and again from
 * the drain (`drainQuitCore`), so a choice made at any point of the sequence is honoured (S46). Calls run one after the
 * other; a "stop" that was applied is never applied again.
 */
export function createQuitAgents(current: () => QuitTasksChoice, deps?: QuitTasksDeps): { apply(): Promise<void> } {
  let applied: QuitTasksChoice | null = null;
  let last: Promise<void> = Promise.resolve();
  const step = async (): Promise<void> => {
    for (;;) {
      const wanted: QuitTasksChoice = current() === "stop" ? "stop" : "keep";
      if (applied === "stop" || applied === wanted) return;
      applied = wanted;
      await applyQuitTasks(wanted, deps);
    }
  };
  return {
    apply: () => {
      last = last.then(step);
      return last;
    },
  };
}

/**
 * The drain of a quit (`drainCoreForQuit`), still honouring a "Stop all" chosen while it runs (S46). Stop all writes the
 * runs and moves the queues, so `lateStop` runs after the log flush and before the database closes. It runs once more
 * after the close: a choice made while the database was closing still ends the agents' hosts (that part reads only their
 * files), and the next boot settles their rows from the hosts' logs.
 */
export async function drainQuitCore(lateStop: () => Promise<void>, deps: QuitDrainDeps = {}): Promise<void> {
  const close = deps.close ?? closeDb;
  await drainCoreForQuit({
    ...deps,
    close: async (opts) => {
      await lateStop();
      await close(opts);
    },
    maxMs: deps.maxMs ?? QUIT_DRAIN_MAX_MS + QUIT_TASKS_MAX_MS,
  });
  await lateStop();
}

/**
 * `before-quit` while the quit sequence is already running: nothing is asked and nothing is held, whatever the quit is.
 * Electrobun's Windows updater calls `quit()` twice and the second one finds the force-quit flag spent, so asking there
 * showed the quit dialog in the middle of an update, where "Stop all" stopped every task (S59). What the quit carries is
 * still consumed and handed to the sequencer, which keeps the stronger choice (S46).
 */
export function decideWhileQuitting(deps: BeforeQuitDeps): BeforeQuitDecision {
  const forced = deps.consumeForceQuit();
  const completely = deps.consumeQuitCompletely() || forced?.completely === true;
  const requestedStop = deps.consumeQuitStopTasks();
  const tasks: QuitTasksChoice = forced?.tasks === "stop" || requestedStop ? "stop" : "keep";
  return { kind: "allow", completely, stopSupervisor: completely && deps.hasSupervisor, tasks };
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
  } else if (deps.releaseIdle) {
    // Idle Claude sessions end with the app; the working ones keep running (docs/architecture/agent-host.md, "Idle Claude sessions").
    await bounded(deps.releaseIdle(), QUIT_IDLE_RELEASE_MAX_MS).catch((err: unknown) => deps.log(`[agetor] asking the idle sessions to end on quit failed: ${String(err)}`));
  }
  try {
    deps.detach();
  } catch (err) {
    deps.log(`[agetor] closing the connections to the agent hosts on quit failed: ${String(err)}`);
  }
  await bounded(deps.endLegacy({ stopTasks }), QUIT_LEGACY_MAX_MS).catch((err: unknown) => deps.log(`[agetor] ending the sessions of an earlier version on quit failed: ${String(err)}`));
}
