// What Cursor, Antigravity and fx share when a turn runs on an agent host in `acp` mode (docs/plans/agent-host-claude-sdk.md
// T60, §3.1 "Replaying an ACP log", §3.3 rows 5 to 8, §7.2, P10, P20). The drivers (`cursor-acp.ts`, `antigravity-acp.ts`,
// `fx-acp.ts`) build their ACP driver over an `AcpHostTransport` and hand back the handle, the transport and the host id;
// this file wraps that triple so the orchestrator's one settle path sees a single handle (the counterpart of
// `superviseOneshot` in `oneshot-turn.ts`, and it shares that file's registry of live hosts) that:
//
//   - is started again through a new host with the same first message, once, when the host ended before the prompt was
//     read (row 6: `transport.restartNeeded`, or a dead host whose log has no `sent` record for the message);
//   - settles a run whose host died with no end in its log (row 8) as the same "session ended" failure the old drivers gave
//     (the card goes to Blocked), or, at boot, hands it to `onOrphan` (the card goes to Ready);
//   - lets an `exit`/`fail` record in the log settle the run through the driver (the log is the truth, P3), never here;
//   - saves each message as delivered once the host's log shows the agent was sent it (the first prompt and every steer);
//   - is known to `detachLiveOneshotHosts` (the quit path that keeps agents) and to `stopOneshotHostOfTask`.
//
// A liveness of "unknown" is never an end: `onGone` fires only for a host verified dead.

import { SESSION_DIED_STATUS_PREFIX, type AgentKind } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import type { AcpHostTransport } from "./acp-host-transport.ts";
import { forEachLogFromAsync } from "./host/client.ts";
import { endHostLeftovers, hostAgentGone, listHosts, readHostState } from "./host/registry.ts";
import { forceEndUnknownHost, forgetHostedRun, scheduleSettledHostCleanup, trackHostedRun, type SupervisedOneshot } from "./oneshot-turn.ts";
import { markDelivered, requeue } from "./queued-inputs.ts";

/** What each ACP driver's agent offers (its `steer` differs: fx's is synchronous, Antigravity's answers once `agy` took the text). */
export interface AcpDriverAgent {
  kill(): void;
  readonly done: Promise<number>;
  /** A binding to include in the final run update even if the early session write failed. */
  readonly sessionIdForSettlement?: string | null;
  /** Let go of the host without ending it (the driver drops what is half done and settles nothing). */
  dispose(): void;
  steer?: (line: string, msg?: string) => boolean | Promise<boolean>;
}

/**
 * One driver over one host. A run started again at boot (`restart`) comes back as a handle that has its own supervisor
 * (`acpHandleOf`): it has no transport here, because its own supervisor reads that, and it stops through its own `stop`.
 */
export interface AcpHandle {
  agent: AcpDriverAgent;
  transport: AcpHostTransport | null;
  readonly hostId: string;
  stop?: (timeoutMs?: number) => Promise<boolean>;
}

/** A run that has its own supervisor (a run started again), as the handle its caller follows. */
export function acpHandleOf(a: SupervisedAcp): AcpHandle {
  return {
    get hostId(): string {
      return a.hostId;
    },
    transport: null,
    stop: (ms) => a.stop(ms),
    agent: {
      kill: () => a.kill(),
      done: a.done,
      get sessionIdForSettlement() { return a.sessionIdForSettlement; },
      dispose: () => a.detach(),
      steer: a.steerAcked ? (line, msg) => a.steerAcked!(line, msg) : a.steer ? (line, msg) => a.steer!(line, msg) : undefined,
    },
  };
}

/** The handle the orchestrator registers for an ACP run. */
export interface SupervisedAcp extends SupervisedOneshot {
  readonly sessionIdForSettlement?: string | null;
  /** fx: fold a follow-up into the turn. `msg` is the saved message's id; without it the steer is declined (the caller queues). */
  steer?: (line: string, msg?: string) => boolean;
  /** Antigravity: the same, answered once the agent took the text. */
  steerAcked?: (line: string, msg?: string) => Promise<boolean>;
  /**
   * The turn is over and every steer the agent handed back has been put back in the queue: the steers it kept are delivered
   * now. (The host's log shows a steer was WRITTEN, not that the agent took it: a steer fx drops answers an error after
   * the `sent` record, so delivery waits for the end.)
   */
  deliverSteers(): Promise<void>;
}

export interface AcpSuperviseOptions {
  kind: AgentKind;
  dataDir: string;
  taskId: string;
  runId: string;
  /** The `queued_inputs` id of the run's first message; null when the run has none. */
  messageId: string | null;
  first: AcpHandle;
  /**
   * Start the same run again through a new host with the same message (§3.3 row 6), or null when it may not (the message is
   * not waiting, or this was the second try). Absent: a run is never started again.
   */
  restart?: () => Promise<AcpHandle | SupervisedAcp | SupervisedOneshot | null>;
  /** §3.3 row 8 at boot: the run is orphaned (card to Ready) instead of failed. The run's `done` then never settles. */
  onOrphan?: () => void;
  onChunk: ChunkHandler;
  /** How a Stop ends a host that cannot be verified (§7.2); the default is `forceEndUnknownHost` on `dataDir`. A test passes its own. */
  forceEnd?: (hostId: string) => Promise<boolean>;
  /** `"sync"` for fx's `steer`, `"acked"` for Antigravity's; null for a kind that cannot steer. */
  steerShape: "sync" | "acked" | null;
  /** Messages already `sending` for this run (a replayed run's steers): saved as delivered once the log shows them sent. */
  pendingMessages?: readonly string[];
  /** Steers saved as `sending` for this run before the core ended: delivered at the end of the turn unless the agent handed them back. */
  pendingSteers?: readonly string[];
  /** Test seam: the pause between two reads of the log while a message waits to be seen sent. */
  deliveryPollMs?: number;
  /** Test seam: how the end of a lost host's leftovers waits for a process it cannot verify, and how often it asks again. */
  leftoverWait?: { unverifiedWaitMs?: number; retryMs: number };
}

/** What a host's log says about the run: whether it holds an end, and which messages were sent to the agent. */
export interface AcpLogFacts {
  ended: boolean;
  sent: Set<string>;
  /** Messages whose command failed on the host after it was acked: never given to the agent (an `err` record that names them). */
  failed: Set<string>;
  /** The newest record read. */
  lastSeq: number;
  /** The last read failed on a log that exists (not ENOENT): what it holds past `lastSeq` is not known (N55). */
  unreadable?: boolean;
}

/**
 * Read a host's log after `from` (all of it with 0). A log that cannot be read yields what was read, with `unreadable` set
 * unless the log does not exist (no log: nothing was written).
 */
export async function readAcpLogFacts(dataDir: string, hostId: string, from = 0, into?: AcpLogFacts): Promise<AcpLogFacts> {
  const facts: AcpLogFacts = into ?? { ended: false, sent: new Set(), failed: new Set(), lastSeq: from };
  facts.unreadable = false;
  try {
    await forEachLogFromAsync(dataDir, hostId, from, (rec) => {
      if (rec.seq > facts.lastSeq) facts.lastSeq = rec.seq;
      if (rec.k === "exit" || rec.k === "fail") facts.ended = true;
      else if (rec.k === "sent" && rec.msg !== undefined) facts.sent.add(rec.msg);
      else if (rec.k === "err" && rec.msg !== undefined) facts.failed.add(rec.msg);
    });
  } catch (e) {
    // No log: nothing was written. Any other failure says nothing about what the host did (N55).
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") facts.unreadable = true;
  }
  return facts;
}

/** How many times a dead host's log that cannot be read is read again before the run is given up instead of started again. */
const UNREADABLE_LOG_TRIES = 5;

const DELIVERY_POLL_MS = 150;
const DELIVERY_POLL_MAX_MS = 2_000;

/**
 * Saves each waiting message as delivered once the host's log has a `sent` record for it. Idle while nothing waits.
 * `drained` resolves after the last pass, once the run is over: the run's `done` waits for it, so nothing that follows the
 * run's end (boot's queue sweep in particular) sees a message the log shows sent still `sending`.
 */
function watchDelivery(o: {
  dataDir: string;
  runId: string;
  host: () => string;
  waiting: Set<string>;
  finished: Promise<unknown>;
  pollMs: number;
}): { add(msg: string): void; drained: Promise<void> } {
  let over = false;
  let wake: (() => void) | null = null;
  const nudge = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  const reading = { hostId: "", facts: { ended: false, sent: new Set<string>(), failed: new Set<string>(), lastSeq: 0 } as AcpLogFacts };
  const pass = async (): Promise<void> => {
    const hostId = o.host();
    if (hostId === "") return;
    if (reading.hostId !== hostId) {
      reading.hostId = hostId;
      reading.facts = { ended: false, sent: new Set(), failed: new Set(), lastSeq: 0 };
    }
    await readAcpLogFacts(o.dataDir, hostId, reading.facts.lastSeq, reading.facts);
    for (const msg of [...o.waiting]) {
      if (reading.facts.failed.has(msg) && !reading.facts.sent.has(msg)) {
        // The host could not write it to the agent (the command was acked, then failed): it was never sent, so it waits in the queue again.
        o.waiting.delete(msg);
        await requeue(msg, { front: true }).catch((err: unknown) => console.warn(`[agetor] putting message ${msg} back in the queue failed:`, err));
        continue;
      }
      if (!reading.facts.sent.has(msg)) continue;
      o.waiting.delete(msg);
      await markDelivered(msg, o.runId).catch((err: unknown) => console.warn(`[agetor] marking message ${msg} delivered failed:`, err));
    }
  };
  const drained = (async () => {
    let pause = o.pollMs;
    while (!over) {
      if (o.waiting.size === 0) {
        await new Promise<void>((r) => {
          wake = r;
        });
        pause = o.pollMs;
        continue;
      }
      await pass().catch(() => undefined);
      if (o.waiting.size === 0) continue;
      await new Promise<void>((r) => {
        wake = r;
        setTimeout(nudge, pause).unref?.();
      });
      pause = Math.min(pause * 2, DELIVERY_POLL_MAX_MS);
    }
    // The run is over: what the log shows sent now is the last word.
    await pass().catch(() => undefined);
  })().catch(() => undefined);
  void o.finished.then(
    () => {
      over = true;
      nudge();
    },
    () => {
      over = true;
      nudge();
    },
  );
  return {
    add(msg) {
      o.waiting.add(msg);
      nudge();
    },
    drained,
  };
}

/** Every ACP host (`acp` mode) the run started, for the removal of their files once the run settled (P18). */
export async function findAcpHostsOfRun(dataDir: string, runId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const h of await listHosts(dataDir)) {
    if (!h.hasState) continue;
    const st = readHostState(dataDir, h.id);
    if (st.kind === "ok" && st.state.runId === runId && st.state.mode === "acp") ids.push(h.id);
  }
  return ids.sort();
}

/** Wrap the driver's handle of one run. */
export function superviseAcp(o: AcpSuperviseOptions): SupervisedAcp {
  let current: AcpHandle = o.first;
  let killed = false;
  let detached = false;
  let settled = false;
  let resolveDone!: (code: number) => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<number>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  done.catch(() => undefined);
  const settle = (code: number): void => {
    if (settled) return;
    settled = true;
    resolveDone(code);
  };

  // §7.2 "Host unknown": a Stop on a host that cannot be verified ends it by force, and the run settles stopped (S1).
  const forceIfUnknown = (): void => {
    const hostId = current.hostId;
    void (o.forceEnd ?? ((id: string) => forceEndUnknownHost(o.dataDir, id)))(hostId)
      .then((gone) => {
        if (gone && current.hostId === hostId) settle(1);
      })
      .catch(() => undefined);
  };

  /**
   * S53: a stopped run whose host is gone settles only once the agent that host started is verified gone. No time limit:
   * it may still be working. The host's driver is not told a host is gone, so nothing else ends such a run.
   */
  let settlingStop = false;
  const settleStopped = async (h: AcpHandle): Promise<void> => {
    if (settlingStop) return;
    settlingStop = true;
    try {
      for (let said = false; !settled && !detached && current === h; said = true) {
        if (await hostAgentGone(o.dataDir, h.hostId).catch(() => false)) return settle(1);
        if (!said) o.onChunk("status", "Stop could not end the agent or check that it is gone: it may still be working. The run stays open until that can be checked; deleting the task gives up on it.");
        await new Promise((r) => setTimeout(r, o.leftoverWait?.retryMs ?? 2_000));
        await Promise.resolve().then(() => endHostLeftovers(o.dataDir, h.hostId, { unverifiedWaitMs: 0, quiet: true })).catch(() => undefined);
      }
    } finally {
      settlingStop = false;
    }
  };

  /** Give the run up: orphaned at boot, failed while the core lives. */
  const giveUp = async (h: AcpHandle): Promise<void> => {
    // Whatever the agent left running is ended first (§3.5).
    await Promise.resolve().then(() => endHostLeftovers(o.dataDir, h.hostId, o.leftoverWait)).catch(() => undefined);
    if (killed) return await settleStopped(h); // a Stop pressed while the leftovers were ended
    if (settled || detached || current !== h) return;
    if (o.onOrphan) {
      forgetHostedRun(o.runId, agent);
      o.onOrphan();
      // Once the run is saved as orphaned, the dead host's files go (P18); the boot's second pass is the net under this.
      scheduleSettledHostCleanup(o.dataDir, o.runId, findAcpHostsOfRun, h.hostId);
      return; // the run is orphaned: its `done` never settles
    }
    o.onChunk("status", `${SESSION_DIED_STATUS_PREFIX}${o.kind} host stopped unexpectedly — task blocked`);
    settle(1);
  };

  /** Row 6: the message was not read. Start the run again through a new host, or give it up. */
  const startAgain = async (h: AcpHandle): Promise<void> => {
    if (settled || killed || detached || current !== h) return;
    h.agent.dispose();
    await Promise.resolve().then(() => endHostLeftovers(o.dataDir, h.hostId, o.leftoverWait)).catch(() => undefined);
    if (killed) return await settleStopped(h); // a Stop pressed while the leftovers were ended: nothing is started
    const started = o.restart
      ? await o.restart().catch((e: unknown) => {
          console.warn(`[agetor] starting run ${o.runId} again failed:`, e);
          return null;
        })
      : null;
    const next = started === null ? null : "transport" in started ? started : acpHandleOf(started as SupervisedAcp);
    if (settled || detached || current !== h) {
      next?.agent.dispose();
      return;
    }
    if (killed) {
      // A Stop landed while the new host started: that host is already on the run's row and running the prompt, so it is
      // ended here (never left unobserved), and the run settles stopped.
      if (!next) return await settleStopped(h);
      current = next;
      await (next.stop ? next.stop() : Promise.resolve(next.agent.kill())).catch(() => undefined);
      settle(1);
      return;
    }
    if (!next) {
      await giveUp(h);
      return;
    }
    current = next;
    if (o.messageId !== null) delivery.add(o.messageId);
    follow(next);
  };

  const follow = (h: AcpHandle): void => {
    h.agent.done.then(
      (code) => {
        if (current === h) settle(code);
      },
      (err: unknown) => {
        if (current !== h || settled) return;
        settled = true;
        rejectDone(err);
      },
    );
    // A run started again with its own supervisor reads its own transport.
    void h.transport?.restartNeeded.then(() => {
      if (current === h) void startAgain(h);
    });
    h.transport?.onGone(() => {
      if (current !== h) return;
      void (async () => {
        // Every record of the dead host was delivered. An end in the log settles the run through the driver.
        let facts = await readAcpLogFacts(o.dataDir, h.hostId);
        // A log that cannot be read says nothing about whether the message was sent (N55): it is read again a few times (an
        // EMFILE passes), and a log that stays unreadable never starts the message again: the run is given up.
        for (let tries = 0; facts.unreadable && tries < UNREADABLE_LOG_TRIES && !settled && !detached && current === h; tries++) {
          await new Promise((r) => setTimeout(r, o.leftoverWait?.retryMs ?? 2_000));
          facts = await readAcpLogFacts(o.dataDir, h.hostId);
        }
        if (settled || detached || current !== h || facts.ended) return;
        if (killed) {
          await Promise.resolve().then(() => endHostLeftovers(o.dataDir, h.hostId, o.leftoverWait)).catch(() => undefined);
          return await settleStopped(h);
        }
        if (o.restart && o.messageId !== null && !facts.unreadable && !facts.sent.has(o.messageId)) await startAgain(h);
        else await giveUp(h);
      })().catch((err: unknown) => console.warn(`[agetor] judging the ended agent host of run ${o.runId} failed:`, err));
    });
  };

  const waiting = new Set<string>(o.pendingMessages ?? []);
  const heldSteers = new Set<string>(o.pendingSteers ?? []);
  if (o.messageId !== null) waiting.add(o.messageId);
  const delivery = watchDelivery({
    dataDir: o.dataDir,
    runId: o.runId,
    host: () => current.hostId,
    waiting,
    finished: done,
    pollMs: o.deliveryPollMs ?? DELIVERY_POLL_MS,
  });
  // The run ends once the delivery watcher's last pass is saved: a message the log shows sent is `delivered` before anything
  // that follows the run's end looks at it. Without this, boot's queue sweep could find it still `sending` on a run that has
  // just settled, call it "may not have been delivered", and the watcher would then mark it delivered under that line.
  const runDone: Promise<number> = done.then(
    async (code) => {
      await delivery.drained;
      return code;
    },
    async (err: unknown) => {
      await delivery.drained;
      throw err;
    },
  );
  runDone.catch(() => undefined);

  const agent: SupervisedAcp = {
    oneshotHost: true,
    kind: o.kind,
    get sessionIdForSettlement() { return current.agent.sessionIdForSettlement; },
    get hostId(): string {
      return current.hostId;
    },
    kill: () => {
      killed = true;
      current.agent.kill();
      forceIfUnknown();
    },
    done: runDone,
    stop: async (timeoutMs) => {
      if (settled) return true;
      killed = true;
      forceIfUnknown();
      const h = current;
      if (h.stop) return await h.stop(timeoutMs);
      h.agent.kill();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gone = (h.transport?.exited ?? h.agent.done.then(() => null, () => null)).then(() => true);
      const late = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs ?? 5_000);
      });
      try {
        return await Promise.race([gone, late]);
      } finally {
        clearTimeout(timer);
      }
    },
    detach: () => {
      detached = true;
      current.agent.dispose();
    },
    deliverSteers: async (): Promise<void> => {
      const msgs = [...heldSteers];
      heldSteers.clear();
      for (const msg of msgs) await markDelivered(msg, o.runId).catch((err: unknown) => console.warn(`[agetor] marking steer ${msg} delivered failed:`, err));
    },
    ...(o.steerShape === "sync"
      ? {
          steer: (line: string, msg?: string): boolean => {
            if (msg === undefined) return false;
            const ok = current.agent.steer?.(line, msg) === true;
            if (ok) heldSteers.add(msg);
            return ok;
          },
        }
      : {}),
    ...(o.steerShape === "acked"
      ? {
          steerAcked: async (line: string, msg?: string): Promise<boolean> => {
            if (msg === undefined) return false;
            const taken = (await current.agent.steer?.(line, msg)) === true;
            // The agent answered that it took the text: delivered. Refused: the caller queues it (the message stays `sending`).
            if (taken) await markDelivered(msg, o.runId).catch((err: unknown) => console.warn(`[agetor] marking steer ${msg} delivered failed:`, err));
            return taken;
          },
        }
      : {}),
  };
  follow(o.first);
  trackHostedRun(agent, { dataDir: o.dataDir, taskId: o.taskId, runId: o.runId, done: runDone, findHosts: findAcpHostsOfRun });
  return agent;
}

/** A handle for a launch the driver refused before a host started: its rows are saved, the run ends with exit code 1. */
export function refusedAcpAgent(kind: AgentKind): SupervisedAcp {
  return {
    oneshotHost: true,
    kind,
    hostId: "",
    kill: () => undefined,
    done: Promise.resolve(1),
    stop: () => Promise.resolve(true),
    detach: () => undefined,
    deliverSteers: () => Promise.resolve(),
  };
}
