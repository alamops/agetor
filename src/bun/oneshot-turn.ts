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
//   - is known to `detachLiveOneshotHosts` (the quit that keeps agents only closes the connections) and to
//     `stopOneshotHostOfTask`; a Stop-all ends each host through `stopHost`.
//
// A launch that is refused because the previous turn's host has not quite left yet (`HostLaunchRefusedError`, right
// after a one-shot's `done`, or a host that cannot be told dead) is tried again (`launchWhenFree`) until it has left or the
// user's Stop ends the wait: that is waiting for a process to leave, never a failure and never a clock on work.

import { SESSION_DIED_STATUS_PREFIX, type AgentKind } from "../shared/types.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import { runs } from "./db-async.ts";
import { launchWhenFree, LaunchCancelledError, LAUNCH_FREE_SLOW_STEP_MS, LAUNCH_FREE_STEP_MS, LAUNCH_FREE_WAIT_MS } from "./launch-wait.ts";
import { cleanupHostFiles, endHostLeftovers, hostAgentGone, hostLiveness, STARTING_GRACE_MS, stopHost } from "./host/registry.ts";
import { cleanupHostFilesWhenDead } from "./claude-sdk-driver.ts";
import { findHostsOfRun, OneshotHostLostError } from "./oneshot-host.ts";
import { markDelivered, markUncertain } from "./queued-inputs.ts";

export { launchWhenFree, LaunchCancelledError, LAUNCH_FREE_SLOW_STEP_MS, LAUNCH_FREE_STEP_MS, LAUNCH_FREE_WAIT_MS };

/** What a driver over a host hands back (`OneshotHostAgent`, `OpencodeRunAgent`, or a supervised one). */
export interface OneshotHandle {
  kill(): void;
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

/** Close every connection to a live one-shot host and nothing else: the agents go on in their hosts (a quit that keeps tasks). */
export function detachLiveOneshotHosts(): number {
  const all = [...liveRuns.values()];
  for (const a of all) a.detach();
  return all.length;
}

/** Test seam: the runs a live one-shot host serves in this core. */
export function __liveOneshotRunIdsForTest(): string[] {
  return [...liveRuns.keys()];
}

/**
 * §7.2 "Host unknown: forced end". A Stop on a host that cannot be verified (its connection is down, its state is not
 * readable) sends `stop` into a client nobody reads, and would wait for an answer that never comes. The host is asked
 * once more through its own socket (2 s), then, when its pid, start time and command line match, it and its agent's tree
 * are ended (`stopHost` with `force`). A host verified alive or dead is left to the normal stop. Returns whether the host
 * and its agent are verified gone after it (so the run can settle); false when one could not be, or the host was not unknown.
 */
export async function forceEndUnknownHost(dataDir: string, hostId: string): Promise<boolean> {
  if (hostId === "") return false;
  const live = await hostLiveness(dataDir, hostId).catch(() => null);
  if (live === null || live.kind !== "unknown") return false;
  const ended = await stopHost(dataDir, hostId, { force: true }).catch(() => null);
  const gone = ended !== null && (ended.kind === "ended" || ended.kind === "stopped" || ended.kind === "not-running");
  // `not-running` is said of the host alone (S53).
  return gone && await hostAgentGone(dataDir, hostId).catch(() => false);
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
  /** How a Stop ends a host that cannot be verified (§7.2); the default is `forceEndUnknownHost` on `dataDir`. A test passes its own. */
  forceEnd?: (hostId: string) => Promise<boolean>;
  /** Test seam: how long the end of a lost host's leftovers waits on a process it cannot verify, and how often it asks again. */
  leftoverWait?: { unverifiedWaitMs?: number; retryMs: number };
}

/**
 * Remove the files of a host that was lost before it started its agent, once its process is gone (`cleanupHostFiles` refuses
 * while it may be alive, so it is asked again, a bounded number of times). Never throws.
 */
async function removeLostHostFiles(dataDir: string, hostId: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const r = await cleanupHostFiles(dataDir, hostId, { allRunsSettled: true }).catch(() => null);
    if (r === null || r.kind === "deleted") return;
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** Wrap the driver's handle of one run. */
export function superviseOneshot(o: SuperviseOptions): SupervisedOneshot {
  let current: OneshotHandle = o.first;
  let killed = false;
  let detached = false;
  const forgetRun = (): void => forgetHostedRun(o.runId, agent);
  // A Stop on a host that cannot be verified ends it by force (S1); the run then settles stopped, as for a Stop that was answered.
  let settleForced!: (code: number) => void;
  const forced = new Promise<number>((resolve) => {
    settleForced = resolve;
  });
  const forceIfUnknown = (): void => {
    void (o.forceEnd ?? ((id: string) => forceEndUnknownHost(o.dataDir, id)))(current.hostId ?? "")
      .then((gone) => {
        if (gone) settleForced(1);
      })
      .catch(() => undefined);
  };
  const loop = (async (): Promise<number> => {
    for (;;) {
      try {
        return await current.done;
      } catch (err) {
        if (!(err instanceof OneshotHostLostError)) throw err;
        // The host is gone and its log holds no end of the run. Whatever the agent left running is ended first (§3.5).
        await Promise.resolve().then(() => endHostLeftovers(o.dataDir, err.hostId, o.leftoverWait)).catch(() => undefined);
        // S53: a stopped run settles only once the agent is verified gone. No time limit: it may still be working.
        for (let said = false; killed && !detached && !(await hostAgentGone(o.dataDir, err.hostId).catch(() => false)); said = true) {
          if (!said) o.onChunk("status", "Stop could not end the agent or check that it is gone: it may still be working. The run stays open until that can be checked; deleting the task gives up on it.");
          await new Promise((r) => setTimeout(r, o.leftoverWait?.retryMs ?? 2_000));
          await Promise.resolve().then(() => endHostLeftovers(o.dataDir, err.hostId, { ...o.leftoverWait, unverifiedWaitMs: 0, quiet: true })).catch(() => undefined);
        }
        if (killed || detached) return 1; // a Stop, or a quit that keeps tasks: nothing to start or fail here
        if (!err.sawStarting && o.restart) {
          const next = await o.restart().catch((e: unknown) => {
            console.warn(`[agetor] starting run ${o.runId} again failed:`, e);
            return null;
          });
          if (next) {
            current = next;
            if (killed) next.kill();
            // The lost host never started its agent, so its files hold nothing of the run. Removed now, not at the run's
            // end: a core that restarts before then would list two hosts for the run and read the dead one as the first
            // attempt of a resume relaunch (the attempt numbers and a "resume failed" line of an OpenCode reattach).
            void removeLostHostFiles(o.dataDir, err.hostId);
            continue;
          }
          if (killed) return 1; // a Stop ended the wait for the new host: the run is cancelled, never orphaned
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
  loop.catch(() => undefined);
  const done = Promise.race([loop, forced]);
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
      forceIfUnknown();
    },
    done,
    stop: (timeoutMs) => {
      killed = true;
      forceIfUnknown();
      const stopped = current.stop ? current.stop(timeoutMs) : Promise.resolve(true);
      return Promise.race([stopped, forced.then(() => true)]);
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
 * `detachLiveOneshotHosts`, `oneshotTaskActive`) until its `done` settles, and remove the host's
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
  const cleanUp = (): void => scheduleSettledHostCleanup(o.dataDir, o.runId, o.findHosts ?? findHostsOfRun, agent.hostId);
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
 * second pass. Giving up costs nothing: the log of a settled run is not read again by anything but that pass, which
 * deletes the files of every host whose run settled or whose task is gone (`reconcileOneshotHostFile`), so the only price
 * is a few small files until the next start, or the task's delete or archive, which clean the task's hosts themselves.
 * `lastHostId` is the host the run was followed on: one ended by force has no `.json` left to be found by, and reads as
 * starting until its files are `STARTING_GRACE_MS` old, so it is named here and asked for longer than that.
 * The wait is not a clock on work: the run settled, and no agent is cut short by it.
 */
export function scheduleSettledHostCleanup(dataDir: string, runId: string, findHosts: (dataDir: string, runId: string) => Promise<string[]>, lastHostId = ""): void {
  void (async () => {
    const end = Date.now() + SETTLED_CLEANUP_WAIT_MS;
    for (;;) {
      // Only a successful read that says the run is settled (or gone) lets the files go: a read that failed is asked again (S5).
      const row = await runs.get(runId).then((r) => ({ read: true as const, row: r ?? null }), () => ({ read: false as const, row: null }));
      if (row.read && (row.row === null || row.row.status !== "running")) break;
      if (Date.now() >= end) return;
      await new Promise((r) => setTimeout(r, 250).unref?.());
    }
    for (const id of new Set([...(await findHosts(dataDir, runId)), ...(lastHostId === "" ? [] : [lastHostId])])) {
      await cleanupHostFilesWhenDead(id, { withTask: false, allRunsSettled: true, waitMs: STARTING_GRACE_MS + 5000 });
    }
  })().catch((err: unknown) => console.warn(`[agetor] removing the host files of run ${runId} failed:`, err));
}

/** Mark the launch message delivered and wait for it (a fake driver, which reads its message at once, before anything can fail after it). */
export async function markLaunchDelivered(messageId: string, runId: string): Promise<void> {
  await markDelivered(messageId, runId).catch((err: unknown) => console.warn(`[agetor] marking message ${messageId} delivered failed:`, err));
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
