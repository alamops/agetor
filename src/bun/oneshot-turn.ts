// What every one-shot kind that runs on an agent host (Codex, Gemini, Copilot, OpenCode 1.x) shares when a turn is
// started (docs/plans/agent-host-claude-sdk.md T60, §3.3 rows 5 to 8, §7.2, P10, P20). The drivers
// (`codex-exec.ts`, `gemini-exec.ts`, `copilot-exec.ts`, `opencode-run.ts`) start and follow one host each; this file
// wraps the handle they return so the orchestrator's one settle path sees a single `SpawnedAgent` that:
//
//   - is started again through a new host, with the same message, once, when its host ended before the agent was ever
//     started (row 6: no `starting` record in the log). A host that logged `starting` but never `launched` is not
//     started again (a one-shot agent may have taken the prompt): the message becomes `uncertain` and the run is
//     orphaned at boot, failed while the core is alive (row 8);
//   - settles a run whose host died while the agent ran as the same "session ended" failure the old driver gave, so
//     the card goes to Blocked and the next message continues the conversation;
//   - is known to `stopLiveOneshotHosts` and `detachLiveOneshotHosts` (the quit paths), so a Stop-all ends every host
//     and a quit that keeps agents only closes the connections.
//
// A launch that is refused because the previous turn's host has not quite left yet (`HostLaunchRefusedError`, right
// after a one-shot's `done`, or a host that cannot be told dead) is tried again (`launchWhenFree`) until it has left or the
// user's Stop ends the wait: that is waiting for a process to leave, never a failure and never a clock on work.

import { SESSION_DIED_STATUS_PREFIX, type AgentKind } from "../shared/types.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import { runs } from "./db-async.ts";
import { HostLaunchRefusedError } from "./host/launcher.ts";
import { endHostLeftovers } from "./host/registry.ts";
import { cleanupHostFilesWhenDead } from "./claude-sdk-driver.ts";
import { findHostsOfRun, OneshotHostLostError } from "./oneshot-host.ts";
import { markDelivered, markUncertain } from "./queued-inputs.ts";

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
 * `LAUNCH_FREE_STEP_MS` to `LAUNCH_FREE_SLOW_STEP_MS` after `LAUNCH_FREE_WAIT_MS`. `cancelled` is asked between two tries
 * and ends the wait with `LaunchCancelledError` (the caller's Stop). A test may pass `maxMs`: after it the last refusal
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
  }
}

/** What a driver over a host hands back (`OneshotHostAgent`, `OpencodeRunAgent`, or a supervised one). */
export interface OneshotHandle {
  kill(): void;
  writeInput(line: string): boolean;
  readonly done: Promise<number>;
  /** The newest host of the run. */
  readonly hostId?: string;
  stop?(timeoutMs?: number): Promise<boolean>;
  detach?(): void;
}

/** The handle the orchestrator registers: `SpawnedAgent` plus what an agent on a host also offers. */
export interface SupervisedOneshot extends SpawnedAgent {
  readonly oneshotHost: true;
  readonly kind: AgentKind;
  readonly hostId: string;
  stop(timeoutMs?: number): Promise<boolean>;
  detach(): void;
}

export function isSupervisedOneshot(agent: unknown): agent is SupervisedOneshot {
  return typeof agent === "object" && agent !== null && (agent as { oneshotHost?: unknown }).oneshotHost === true;
}

const liveRuns = new Map<string, SupervisedOneshot>();
const liveRunTasks = new Map<string, string>();

/** Whether a one-shot host of this task is followed by this core right now (the held-task pass reads it for OpenCode's subagent rows). */
export function oneshotTaskActive(taskId: string): boolean {
  for (const t of liveRunTasks.values()) if (t === taskId) return true;
  return false;
}

/** Stop the live one-shot host of a task, if this core follows one (a Stop, archive, delete or harness switch). True when one was asked to stop. */
export async function stopOneshotHostOfTask(taskId: string, timeoutMs: number): Promise<boolean> {
  const mine = [...liveRunTasks].filter(([, t]) => t === taskId).map(([runId]) => liveRuns.get(runId)).filter((a): a is SupervisedOneshot => a !== undefined);
  if (mine.length === 0) return false;
  await Promise.all(mine.map((a) => a.stop(timeoutMs).catch(() => false)));
  return true;
}

/** Ask every live one-shot host of this core to stop and wait at most `timeoutMs` for the agents' `exit` records (Stop all). */
export async function stopLiveOneshotHosts(timeoutMs: number): Promise<{ stopped: number; unconfirmed: number }> {
  const all = [...liveRuns.values()];
  const results = await Promise.all(all.map((a) => a.stop(timeoutMs).catch(() => false)));
  const stopped = results.filter(Boolean).length;
  return { stopped, unconfirmed: results.length - stopped };
}

/** Close every connection to a live one-shot host and nothing else: the agents go on in their hosts (a quit that keeps tasks). */
export function detachLiveOneshotHosts(): number {
  const all = [...liveRuns.values()];
  for (const a of all) a.detach();
  return all.length;
}

/** The runs a live one-shot host serves in this core (tests, diagnostics). */
export function liveOneshotRunIds(): string[] {
  return [...liveRuns.keys()];
}

export interface SuperviseOptions {
  kind: AgentKind;
  dataDir: string;
  taskId: string;
  runId: string;
  /** The `queued_inputs` id of the run's message; null when the run has none (nothing can be marked). */
  messageId: string | null;
  first: OneshotHandle;
  /**
   * Start the same run again through a new host with the same message (§3.3 row 6), or null when it may not (the
   * message is not waiting, or this was the second try). Absent: a run is never started again.
   */
  restart?: () => Promise<OneshotHandle | null>;
  /** §3.3 row 8 at boot: the run is orphaned (card to Ready) instead of failed. The run's `done` then never settles. */
  onOrphan?: () => void;
  onChunk: ChunkHandler;
}

/** Wrap the driver's handle of one run. */
export function superviseOneshot(o: SuperviseOptions): SupervisedOneshot {
  let current: OneshotHandle = o.first;
  let killed = false;
  let detached = false;
  const forgetRun = (): void => forgetHostedRun(o.runId, agent);
  const done = (async (): Promise<number> => {
    for (;;) {
      try {
        return await current.done;
      } catch (err) {
        if (!(err instanceof OneshotHostLostError)) throw err;
        // The host is gone and its log holds no end of the run. Whatever the agent left running is ended first (§3.5).
        await Promise.resolve().then(() => endHostLeftovers(o.dataDir, err.hostId)).catch(() => undefined);
        if (killed || detached) return 1; // a Stop, or a quit that keeps tasks: nothing to start or fail here
        if (!err.sawStarting && o.restart) {
          const next = await o.restart().catch((e: unknown) => {
            console.warn(`[agetor] starting run ${o.runId} again failed:`, e);
            return null;
          });
          if (next) {
            current = next;
            if (killed) next.kill();
            continue;
          }
        }
        if (err.sawStarting && !err.sawLaunched && o.messageId !== null) {
          // A one-shot agent may have taken the prompt: never sent again by itself, the user decides (P10 is Claude's only).
          await markUncertain(o.messageId, o.kind).catch(() => undefined);
        }
        if (o.onOrphan) {
          forgetRun(); // the run is orphaned: nothing of it is live in this core any more
          o.onOrphan();
          return await new Promise<number>(() => {});
        }
        o.onChunk("status", `${SESSION_DIED_STATUS_PREFIX}${o.kind} host stopped unexpectedly — task blocked`);
        return 1;
      }
    }
  })();
  done.catch(() => undefined);
  const agent: SupervisedOneshot = {
    oneshotHost: true,
    kind: o.kind,
    get hostId(): string {
      return current.hostId ?? "";
    },
    kill: () => {
      killed = true;
      current.kill();
    },
    writeInput: () => false,
    done,
    stop: (timeoutMs) => {
      killed = true;
      return current.stop ? current.stop(timeoutMs) : Promise.resolve(true);
    },
    detach: () => {
      detached = true;
      current.detach?.();
    },
  };
  trackHostedRun(agent, { dataDir: o.dataDir, taskId: o.taskId, runId: o.runId, done });
  return agent;
}

/**
 * Make a run's supervised handle known to the quit and teardown paths (`stopOneshotHostOfTask`,
 * `stopLiveOneshotHosts`, `detachLiveOneshotHosts`, `oneshotTaskActive`) until its `done` settles, and remove the host's
 * files once it did and the run is saved as settled (P18). Every kind that runs on a host, one-shot or ACP, is tracked here.
 */
export function trackHostedRun(
  agent: SupervisedOneshot,
  o: { dataDir: string; taskId: string; runId: string; done: Promise<number>; findHosts?: (dataDir: string, runId: string) => Promise<string[]> },
): void {
  liveRuns.set(o.runId, agent);
  liveRunTasks.set(o.runId, o.taskId);
  const forget = (): void => forgetHostedRun(o.runId, agent);
  o.done.then(forget, forget);
  const cleanUp = (): void => scheduleSettledHostCleanup(o.dataDir, o.runId, o.findHosts ?? findHostsOfRun);
  o.done.then(cleanUp, cleanUp);
}

/** Take a run out of the tracked set (it settled, or it was orphaned and nothing of it is live in this core any more). */
export function forgetHostedRun(runId: string, agent: SupervisedOneshot): void {
  if (liveRuns.get(runId) === agent) {
    liveRuns.delete(runId);
    liveRunTasks.delete(runId);
  }
}

/** How long a settled run's row is waited for before its hosts' files are removed anyway. */
export const SETTLED_CLEANUP_WAIT_MS = 60_000;

/**
 * P18: once a run is settled in the database, its hosts' files (log, state, launch, socket) are deleted when the hosts
 * are gone. Never before the run's row says so: a core that ended in between would find a `running` run with no host
 * and start it again (row 6). A host that is still alive is asked again for a bounded time, then left for the boot's
 * second pass.
 */
export function scheduleSettledHostCleanup(dataDir: string, runId: string, findHosts: (dataDir: string, runId: string) => Promise<string[]>): void {
  void (async () => {
    const end = Date.now() + SETTLED_CLEANUP_WAIT_MS;
    for (;;) {
      const row = await runs.get(runId).catch(() => null);
      if (row === null || row.status !== "running") break;
      if (Date.now() >= end) return;
      await new Promise((r) => setTimeout(r, 250).unref?.());
    }
    for (const id of await findHosts(dataDir, runId)) {
      await cleanupHostFilesWhenDead(id, { withTask: false, allRunsSettled: true, waitMs: 30_000 });
    }
  })().catch((err: unknown) => console.warn(`[agetor] removing the host files of run ${runId} failed:`, err));
}

/** Report the launch of a run's message: the agent was started with it, so it is delivered (idempotent, replay included). */
export function deliveredHook(messageId: string | null, runId: string): () => void {
  return () => {
    if (messageId === null) return;
    void markDelivered(messageId, runId).catch((err: unknown) => console.warn(`[agetor] marking message ${messageId} delivered failed:`, err));
  };
}

/** Save the host of a run on its row (each host of an OpenCode run, the newest last). */
export function hostIdHook(runId: string): (hostId: string) => void {
  return (hostId) => {
    void runs.setHostId(runId, hostId).catch((err: unknown) => console.warn(`[agetor] saving the host of run ${runId} failed:`, err));
  };
}
