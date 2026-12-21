/**
 * What a task shows about its Claude extensions without being asked (docs/plans/claude-mcp-plugins-parity.md §3.12, §7.5): the
 * project servers to approve, servers that stopped working, parked requests, and why a restart is offered. It is state, not
 * history: every read works it out again, so a notice goes when its cause does.
 *
 * Changes go out with `broadcastAppEvent` only. The phone's gateway listens to the global events and must not see these.
 */

import type { CapabilitiesResult, McpStatusRow, Overview, PendingServer, RestartReason } from "../../shared/claude-ext.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { ClaudeSeenServer } from "../db-core/ops/claude-ext.ts";
import { broadcastAppEvent } from "../quit-guard.ts";
import { connectsLive, pendingServers, unjudged } from "./approvals.ts";
import { strictReasonOf } from "./launch-hold.ts";
import { ExtError, type Approvals, type Census, type ClassifiedEntry, type DriverView, type ExtSession, type ExtSessions, type Notices } from "./types.ts";

/** Servers get this long to connect after a launch before the first look; until then "pending" says nothing. */
export const FIRST_LOOK_MS = 5_000;
const CALL_TIMEOUT_MS = 15_000;
/**
 * The overview takes a read of the project servers this recent instead of its own: at a turn's end the session was compared with
 * the files just before, and every read starts child processes. A fresh one is not needed, because nothing starts on what the
 * overview says: an approval, a reconnect and a reload each read the files themselves, and a stored answer drops the shared read.
 */
const RECENT_CHAIN_MS = 5_000;

export interface NoticesDeps {
  sessions: Pick<ExtSessions, "live">;
  approvals: Pick<Approvals, "chainFor">;
  census: Pick<Census, "stored" | "noteLiveStatus" | "forgetSession">;
  driver: Pick<DriverView, "parkedAsksOf">;
  /** `claudeExt` of `db-async.ts`. */
  seen: {
    seen(harnessId: string): Promise<ClaudeSeenServer[]>;
    markSeen(harnessId: string, scopeKey: string, names: string[], at: number): Promise<void>;
  };
  getTask(taskId: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `propagate.ts`, which needs this module too: call it through a closure. */
  waitingChanges(taskId: string): number;
  /** `launch-hold.ts`. */
  holdSwitchedOff(): boolean;
  /** Tests only, like the two below. */
  broadcast?: typeof broadcastAppEvent;
  now?: () => number;
  /** Returns its cancel. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface NoticesService extends Notices {
  /** Reads the status of the task's live session, if it has one, and reports what changed. Never throws. */
  refresh(taskId: string): Promise<void>;
  /** The task is gone. */
  forgetTask(taskId: string): void;
  /** The account is gone, and what was recorded for it. */
  forgetHarness(harnessId: string): void;
}

type StatusRow = Pick<McpStatusRow, "name" | "status" | "scope">;

/** What is known about one task's session. A launch starts it again from nothing. */
interface SessionFacts {
  launchedAt: number | null;
  cancelFirstLook: (() => void) | null;
  /** The last status anyone read; null until the first. */
  rows: StatusRow[] | null;
  /** How many reads of the status were begun, and which of them `rows` are from: one begun earlier can answer later. */
  begun: number;
  noted: number;
  /** It was read before the servers had their time to connect. */
  early: boolean;
  /** Where `rows` come from: the source repository, "" outside one; null while git could not say. */
  scopeKey: string | null;
  /** Last answer of the host, for when it does not answer. */
  caps: CapabilitiesResult | null;
  /** The folder of the last live session. */
  cwd: string | null;
  pending: PendingServer[];
  /** Every name this session has shown as pending. */
  shown: Set<string>;
  restart: Set<RestartReason>;
  violations: Set<string>;
}

const noFacts = (): SessionFacts => ({
  launchedAt: null, cancelFirstLook: null, rows: null, begun: 0, noted: 0, early: false, scopeKey: "", caps: null, cwd: null, pending: [], shown: new Set(), restart: new Set(), violations: new Set(),
});

/**
 * The reason shown when several hold. All of them end with the same restart, which also stops a server that should not run, and
 * that one keeps its own row in the servers list. A sign-in comes first: the account tab offers the restart for it alone, right
 * where the person signed in, and a reason shown in its place would leave them no restart there.
 */
const RESTART_ORDER: readonly RestartReason[] = ["signed-in", "stale-server", "load-approved", "duplicate-found"];

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

const describe = (e: unknown): string => (e instanceof ExtError ? e.code : e instanceof Error ? e.name : "unknown error");
const warn = (what: string, e: unknown): void => console.warn(`[agetor:claude-ext] ${what}: ${describe(e)}`);

/** A server that belongs to one repository: its name means another one elsewhere. */
const ofRepository = (r: Pick<StatusRow, "scope">): boolean => r.scope === "project" || r.scope === "local" || r.scope === "dynamic";

/** Starts or has started: a switched-off or failed server does not run. */
const runs = (r: StatusRow): boolean => r.status === "connected" || r.status === "pending";

export function makeNotices(deps: NoticesDeps): NoticesService {
  const { sessions } = deps;
  const now = deps.now ?? Date.now;
  const schedule = deps.schedule ?? defaultSchedule;
  const broadcast = deps.broadcast ?? broadcastAppEvent;

  const facts = new Map<string, SessionFacts>();
  /** Per task, the overview last told about, and the comparison that is under way. */
  const told = new Map<string, { json: string | null; running: boolean; again: boolean }>();
  /** Connected servers already recorded, by account, then repository: a list that is polled writes nothing new. */
  const recorded = new Map<string, Map<string, string>>();

  const factsOf = (taskId: string): SessionFacts => {
    let f = facts.get(taskId);
    if (!f) facts.set(taskId, (f = noFacts()));
    return f;
  };
  const liveOf = (taskId: string): ExtSession | undefined => sessions.live().find((s) => s.taskId === taskId);

  // -- the overview --------------------------------------------------------------

  /** The host's own account of its launch, so it is right after a core restart; the last one when it does not answer. */
  async function capabilitiesOf(s: ExtSession, f: SessionFacts): Promise<CapabilitiesResult | "unsupported" | null> {
    try {
      f.caps = await s.call<CapabilitiesResult>("capabilities", undefined, { timeoutMs: CALL_TIMEOUT_MS });
    } catch (e) {
      if (e instanceof ExtError && e.code === "ext-unsupported") return "unsupported";
    }
    return f.caps;
  }

  /** The folder's project servers with their answers; null when it cannot be told now. */
  async function chainOf(cwd: string, harnessId: string, taskId: string): Promise<ClassifiedEntry[] | null> {
    try {
      const harness = await deps.getHarness(harnessId);
      const chain = harness ? await deps.approvals.chainFor(cwd, harness, { recentMs: RECENT_CHAIN_MS, taskId }) : "unknown";
      // Whose servers they are is not known now, so neither is which of them still wait for an answer.
      return chain === "unknown" || unjudged(chain) ? null : chain;
    } catch (e) {
      warn("could not read a task's project servers", e);
      return null;
    }
  }

  /** Whether each server has connected before on the account. A server that belongs to one repository counts there only. */
  async function connectedBefore(harnessId: string, scopeKey: string | null): Promise<(r: StatusRow) => boolean> {
    try {
      const seen = await deps.seen.seen(harnessId);
      return (r) => {
        return seen.some((x) => x.serverName === r.name && (!ofRepository(r) || x.scopeKey === scopeKey));
      };
    } catch (e) {
      // Not known is never an alarm: it counts as quiet.
      warn("could not read the servers seen on an account", e);
      return () => false;
    }
  }

  async function serverNotices(f: SessionFacts, harnessId: string): Promise<Pick<Overview, "attention" | "quiet">> {
    const { rows } = f;
    if (rows === null) return { attention: [], quiet: 0 };
    const attention: Overview["attention"] = [];
    let quiet = 0;
    const down = rows.filter((r) => r.status === "failed" || r.status === "needs-auth");
    const before = down.length > 0 ? await connectedBefore(harnessId, f.scopeKey) : () => false;
    for (const r of rows) {
      if (r.status === "failed" || r.status === "needs-auth") {
        if (before(r)) attention.push({ name: r.name, status: r.status });
        else quiet++;
      } else if (r.status === "pending" && !f.early) quiet++;
    }
    // A plugin's server Claude dropped for a connector nobody could name has no row at all.
    const census = await deps.census.stored(harnessId).catch(() => null);
    quiet += (census?.unidentified ?? []).filter((u) => !rows.some((r) => r.name === u.server)).length;
    return { attention, quiet };
  }

  /** Why only a new session would help. The set reasons are events; the other two are read off what runs now. */
  function restartReason(f: SessionFacts, chain: ClassifiedEntry[] | null, caps: CapabilitiesResult | null): RestartReason | null {
    const reasons = new Set(f.restart);
    if (f.rows && chain && caps) {
      const loaded = f.rows.filter((r) => r.scope === "project");
      // One nobody has decided on runs when a `/reload-plugins` sent as a message started it.
      if (chain.some((e) => e.state !== "approved" && loaded.some((r) => r.name === e.name && runs(r)))) {
        reasons.add("stale-server");
      }
      const dynamic = new Set(caps.dynamic.map((d) => d.name));
      const loadsNext = (e: ClassifiedEntry): boolean =>
        // Only what Agetor held back, or what came into the files while the session ran and waited for an answer. A server Claude
        // itself leaves out stays out after a restart too.
        (caps.held.includes(e.name) || f.shown.has(e.name))
        && !connectsLive(chain, e)
        && !dynamic.has(e.name)
        && !loaded.some((r) => r.name === e.name)
        && chain.every((x) => x.name !== e.name || x.state === "approved");
      // Started without servers by the account's own arguments, the next process is too: a restart loads nothing.
      const ownArguments = caps.launch.strict && strictReasonOf(caps.launch) === null;
      if (!ownArguments && chain.some(loadsNext)) reasons.add("load-approved");
    }
    return RESTART_ORDER.find((r) => reasons.has(r)) ?? null;
  }

  async function overview(taskId: string): Promise<Overview> {
    const live = liveOf(taskId);
    let harnessId = live?.harnessId;
    if (harnessId === undefined) {
      const task = await deps.getTask(taskId);
      if (!task) throw new ExtError("not-found", "That task no longer exists");
      const harness = await deps.getHarness(task.agent);
      if (harness && harness.kind !== "claude-code") throw new ExtError("invalid", "That task does not run on Claude Code");
      harnessId = harness?.id ?? task.agent;
    }
    const f = facts.get(taskId) ?? (live ? factsOf(taskId) : noFacts());
    if (live) f.cwd = live.cwd;
    const caps = live ? await capabilitiesOf(live, f) : null;
    const base: Overview = {
      session: live ? "live" : "none",
      supported: caps !== "unsupported",
      pending: [],
      attention: [],
      asks: deps.driver.parkedAsksOf(taskId),
      quiet: 0,
      waitingChanges: 0,
      restart: null,
      strict: null,
      holdOff: deps.holdSwitchedOff(),
      violations: [],
    };
    // It started every server and cannot say so; the manager offers "Restart session" and nothing else.
    if (caps === "unsupported") return base;

    const holdOff = caps ? caps.launch.reason === "switched-off" : base.holdOff;
    // None when the account's own arguments asked for it: Agetor has nothing to explain there.
    const strict = caps ? strictReasonOf(caps.launch) : null;
    // With no session since this core started there is nothing to show, and nothing is started to find out.
    const chain = f.cwd === null || holdOff ? null : await chainOf(f.cwd, harnessId, taskId);
    // A folder that cannot be read for a moment does not take a notice away.
    if (chain) f.pending = pendingServers(chain);
    if (live) for (const p of f.pending) f.shown.add(p.name);
    // Approving cannot connect anything in a session that was started without servers, whoever asked for it.
    const pending = holdOff ? [] : caps?.launch.strict ? f.pending.map((p) => ({ ...p, liveConnect: false })) : f.pending;
    return {
      ...base,
      ...(await serverNotices(f, harnessId)),
      pending,
      waitingChanges: live ? deps.waitingChanges(taskId) : 0,
      restart: live ? restartReason(f, chain, caps) : null,
      strict,
      holdOff,
      violations: live ? [...f.violations].sort() : [],
    };
  }

  // -- telling the app ---------------------------------------------------------------

  function send(harnessId: string, taskId?: string): void {
    try {
      broadcast({ type: "claude_ext_changed", harnessId, ...(taskId === undefined ? {} : { taskId }) });
    } catch (e) {
      warn("an app event was not sent", e);
    }
  }

  /** Compares the task's overview with the one last told about. One at a time per task, and once more when asked meanwhile. */
  async function compare(harnessId: string, taskId: string): Promise<void> {
    const t = told.get(taskId) ?? { json: null, running: false, again: false };
    told.set(taskId, t);
    if (t.running) {
      t.again = true;
      return;
    }
    t.running = true;
    try {
      do {
        t.again = false;
        const json = JSON.stringify(await overview(taskId));
        // Forgotten meanwhile: the task is gone, and so is whoever would read it.
        if (told.get(taskId) !== t) return;
        if (json === t.json) continue;
        t.json = json;
        send(harnessId, taskId);
      } while (t.again);
    } finally {
      t.running = false;
    }
  }

  function changed(harnessId: string, taskId?: string): void {
    if (taskId === undefined) {
      // Always sent: what the caller saw change on the account (a sign-in that ended, a stored server) is in no task's
      // overview, so a comparison would swallow it.
      send(harnessId);
      // A connector picked, taken back or checked again changes what the next launch hides. A session that offers a restart
      // for a duplicate reads its status again, so the offer goes when the restart would no longer help.
      for (const s of sessions.live()) {
        if (s.harnessId === harnessId && s.taskId !== undefined && facts.get(s.taskId)?.restart.has("duplicate-found")) {
          void refresh(s.taskId).catch((e: unknown) => warn("could not read a session's status again", e));
        }
      }
      return;
    }
    void compare(harnessId, taskId).catch((e: unknown) => {
      if (!(e instanceof ExtError && e.code === "not-found")) warn("could not work out what changed for a task", e);
    });
  }

  // -- what a status read says ----------------------------------------------------------

  async function recordSeen(s: ExtSession, rows: McpStatusRow[]): Promise<void> {
    // While git cannot say whose repository it is, only the servers that belong to none: the others would count for no folder.
    const names = rows.filter((r) => r.status === "connected" && !(s.repoUnknown === true && ofRepository(r))).map((r) => r.name).sort();
    if (names.length === 0) return;
    const scopeKey = s.repoKey ?? "";
    const list = JSON.stringify(names);
    const before = recorded.get(s.harnessId) ?? new Map<string, string>();
    if (before.get(scopeKey) === list) return;
    recorded.set(s.harnessId, before);
    await deps.seen.markSeen(s.harnessId, scopeKey, names, now());
    before.set(scopeKey, list);
  }

  /** Servers Claude started although they were in its launch list (E6): the one sign that a hold did not work. */
  async function findViolations(s: ExtSession, f: SessionFacts, rows: McpStatusRow[]): Promise<void> {
    const loaded = rows.filter((r) => r.scope === "project" && r.status !== "disabled");
    if (loaded.length === 0) return;
    const caps = await capabilitiesOf(s, f);
    if (caps === null || caps === "unsupported") return;
    const held = new Set(caps.launch.disabledMcpjsonServers);
    for (const r of loaded) if (held.has(r.name)) f.violations.add(r.name);
  }

  /** `nr`: which read of the task's status these rows are the answer of. */
  async function note(s: ExtSession, rows: McpStatusRow[], f: SessionFacts | null, nr = 0): Promise<void> {
    const parts: [string, Promise<unknown>][] = [["recording connected servers", recordSeen(s, rows)]];
    // A helper session says nothing about the task's own one, and speaks for the task only while that one is not running.
    let read: StatusRow[] | null = null;
    if (f && (s.kind === "live" || liveOf(s.taskId!) === undefined)) {
      f.rows = read = rows.map(({ name, status, scope }) => ({ name, status, scope }));
      f.noted = nr;
      f.early = f.launchedAt !== null && now() - f.launchedAt < FIRST_LOOK_MS;
      f.scopeKey = s.repoKey ?? (s.repoUnknown === true ? null : "");
    }
    if (f && s.kind === "live") {
      parts.push(["looking for held servers that started", findViolations(s, f, rows)]);
      parts.push(["looking for duplicate connectors", deps.census.noteLiveStatus(s, rows).then((runsWithOne) => {
        // A later read has the newer answer.
        if (f.rows !== read) return;
        // Each read says it anew: a session that runs the plugin's server, or whose connector is gone, has no duplicate. With
        // the hold switched off a launch hides no connector, so a restart would not help either.
        if (runsWithOne && !deps.holdSwitchedOff()) f.restart.add("duplicate-found");
        else f.restart.delete("duplicate-found");
      })]);
    }
    // Each on its own: one that fails leaves the others' results.
    const results = await Promise.allSettled(parts.map(([, work]) => work));
    results.forEach((r, i) => {
      if (r.status === "rejected") warn(`${parts[i]![0]} failed`, r.reason);
    });
  }

  /** `nr`: the read `all` is the answer of, when the caller counted it; else it is taken for the newest one. */
  async function noteRead(s: ExtSession, all: McpStatusRow[], nr?: number): Promise<void> {
    // Agetor gives a pipeline step this server itself; it is not the user's to see, sign in to or restart.
    // A server of the user's that happens to have its name has another scope.
    const rows = all.filter((r) => r.name !== PIPELINE_MCP_SERVER_NAME || (r.scope !== undefined && r.scope !== "dynamic"));
    if (s.taskId === undefined) return note(s, rows, null);
    const f = factsOf(s.taskId);
    await note(s, rows, f, nr ?? (f.begun += 1));
    changed(s.harnessId, s.taskId);
  }

  async function refresh(taskId: string): Promise<void> {
    const s = liveOf(taskId);
    if (!s) return;
    const f = factsOf(taskId);
    const nr = (f.begun += 1);
    let rows: McpStatusRow[] | null = null;
    try {
      rows = await s.call<McpStatusRow[]>("status", undefined, { timeoutMs: CALL_TIMEOUT_MS });
    } catch {
      // An older host, a session that ended or no answer: the overview says which, from what else is known.
    }
    // Launched again while this was asked: the answer is about the process before.
    if (facts.get(taskId) !== f) return;
    // A read begun after this one has answered already: what this one says is from before it.
    if (rows && nr > f.noted) await noteRead(s, rows, nr);
    else changed(s.harnessId, taskId);
  }

  return {
    overview,
    noteStatus: (s, rows) => noteRead(s, rows),
    changed,
    refresh,

    setRestart(taskId, reason) {
      const f = factsOf(taskId);
      if (reason === null) f.restart.clear();
      else f.restart.add(reason);
      const s = liveOf(taskId);
      if (s) changed(s.harnessId, taskId);
    },

    sessionLaunched(taskId) {
      facts.get(taskId)?.cancelFirstLook?.();
      deps.census.forgetSession(taskId);
      const f: SessionFacts = { ...noFacts(), launchedAt: now() };
      facts.set(taskId, f);
      f.cancelFirstLook = schedule(() => {
        f.cancelFirstLook = null;
        void refresh(taskId).catch((e: unknown) => warn("could not read a session's status", e));
      }, FIRST_LOOK_MS);
    },

    forgetTask(taskId) {
      facts.get(taskId)?.cancelFirstLook?.();
      deps.census.forgetSession(taskId);
      facts.delete(taskId);
      told.delete(taskId);
    },

    forgetHarness: (harnessId) => void recorded.delete(harnessId),
  };
}
