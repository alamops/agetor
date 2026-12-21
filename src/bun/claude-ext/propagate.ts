/**
 * Carries a change to the Claude sessions that are already running (docs/plans/claude-mcp-plugins-parity.md §3.11): a session
 * reads its configuration when it starts, and one session's sign-in or switch does not reach another (facts F11, F12).
 *
 * What a session has not taken yet is a mark on its task, not a queue of events. A session takes its marks when no turn is open:
 * in the request that made them, else at its next idle moment (`sessionIdle`). A core that restarted knows nothing about its
 * sessions, so each is marked once. A reload that would cost a cached conversation is never made on its own: it is kept as
 * waiting until the user picks "Apply now" or "From the next session".
 */

import path from "node:path";
import type { CapabilitiesResult, ClaudeExtOp, ExtStackView, McpStatusRow, ReloadPluginsResult, SessionApplyRequest } from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import { discoveryFs, singleFile } from "../discovery-fs.ts";
import { claudeConfigDirFor, claudeJsonDirFor } from "../harness-config-root.ts";
import { whileChangingAlone } from "./session.ts";
import { folderKeyOf } from "./settings-files.ts";
import { ExtError, type AfterChange, type Approvals, type ExtChange, type ExtSession, type ExtSessions, type Notices } from "./types.ts";

const CALL_TIMEOUT_MS = 15_000;
/** A reload waits for the servers it starts, which Claude gives up to 30 s (F29). */
const RELOAD_TIMEOUT_MS = 45_000;
/** Sessions caught up at once in the background. Each reads its folders' files through child processes, and after a restart all of them are due. */
const BACKGROUND_SESSIONS = 4;
/** A failed step is tried again at the next idle moment, this often in all. */
const MAX_TRIES = 3;
/** How long before `sessionLaunched` a starting `claude` can already have read its files. */
const LAUNCH_READS_MS = 60_000;
/** A launch that has shown no session by then is not waited for any more. */
const LAUNCH_SEEN_MS = 10 * 60_000;

export interface PropagateDeps {
  sessions: Pick<ExtSessions, "live" | "turnOpen" | "close" | "staleChildren">;
  approvals: Pick<Approvals, "reconcileSession" | "guardSession" | "guardedReconnect" | "mayEnable" | "forgetRecent">;
  /** `refresh` reads the session's status again and reports what changed. */
  notices: Pick<Notices, "changed"> & { refresh(taskId: string): Promise<void> };
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  stackView(harnessId: string): Promise<ExtStackView | null>;
  /** Every account, for the ones that share a configuration folder: `harnesses.list` unless a test gives one. */
  listAccounts?: () => Promise<Harness[]>;
  /** The account's `.claude.json` as it is now, where Claude stores a server's switch per repository (F13); null when it cannot be read. */
  readAccountJson?: (harness: Harness) => Promise<unknown>;
  /** Tests only. */
  now?: () => number;
}

/** What is left of a change for one session. `held`: it waits for the user's choice. */
export interface Remaining {
  waiting: number;
  held: boolean;
}

export interface Propagate {
  /** Never throws: the change is stored, and a session that could not take it is tried again. Waits for the acting session only. */
  afterChange: AfterChange;
  /** A turn ended, a host attached or a replay finished. Never throws. */
  sessionIdle(taskId: string): Promise<void>;
  /** A new process was started for the task: it has read everything, and what the old one had not taken is moot. */
  sessionLaunched(taskId: string): void;
  /** The reload the user asked for. Throws `ext-busy`, `ext-held` (nothing was applied) or `ext-not-trusted`. */
  reload(session: ExtSession): Promise<Remaining & { errorCount: number }>;
  /** `now`: take the waiting changes at their cost. `next-session`: leave them to the task's next process. */
  apply(session: ExtSession, mode: SessionApplyRequest["mode"]): Promise<Remaining>;
  /** Changes of the task's session that wait for the user's choice. */
  waitingChanges(taskId: string): number;
  /** The task is gone. */
  forgetTask(taskId: string): void;
}

interface Marks {
  reload: boolean;
  /** Servers with an edited definition: a reload keeps the old one running (F9), so each is reconnected after it. */
  reconnect: Set<string>;
  skills: boolean;
  /**
   * Servers to reconnect as the session has them, with no reload: a sign-in made in another session, or an edited server whose
   * reconnect after the reload found a turn open.
   */
  due: Set<string>;
  toggles: Map<string, boolean>;
  /** Compare the project servers that run with the approvals. */
  reconcile: boolean;
}

interface SessionState {
  marks: Marks;
  /** Claude held a reload back for its cost, or the reload failed too often to go on trying: the user decides. */
  held: boolean;
  /** Approved servers that would change a cached conversation's tools, from the last reconcile. */
  waiting: string[];
  /** Those of them the user left to the next session. */
  dismissed: Set<string>;
  /** Failures in a row, per step. */
  tries: Map<string, number>;
  /** One thing at a time per session. */
  tail: Promise<unknown>;
  /** A pass that has not started yet: whatever is marked until it does is in it. */
  nextPass: Promise<void> | null;
  /** Set from a launch until its session is first seen: the changes the new process may have started too early to read. */
  launch: { at: number; changes: Change[] } | null;
}

/** One change and the sessions it concerns. `harnessIds` null: every account. */
interface Change {
  change: ExtChange;
  harnessIds: string[] | null;
  at: number;
}

const noMarks = (): Marks => ({ reload: false, reconnect: new Set(), skills: false, due: new Set(), toggles: new Map(), reconcile: false });

const newState = (marks: Marks): SessionState => ({
  marks, held: false, waiting: [], dismissed: new Set(), tries: new Map(), tail: Promise.resolve(), nextPass: null, launch: null,
});

/** This session will never do it: its host is an older build, or its `claude` does not know the request. */
const cannot = (e: unknown): boolean => e instanceof ExtError && (e.code === "ext-unsupported" || e.code === "ext-cli-too-old");
/** Nobody refused: the session was busy or gone, or its answer was lost. Anything else is an answer, and stays one. */
const unanswered = (e: unknown): boolean =>
  !(e instanceof ExtError) || e.code === "ext-busy" || e.code === "ext-no-session" || e.code === "ext-not-confirmed";
/** Waiting for the session is not a failed try. */
const notATry = (e: unknown): boolean => e instanceof ExtError && (e.code === "ext-busy" || e.code === "ext-no-session");
const reason = (e: unknown): string => (e instanceof ExtError ? e.code : e instanceof Error ? e.name : "unknown error");
/** What a session is asked without changing anything in it. */
const READS: ReadonlySet<ClaudeExtOp> = new Set(["capabilities", "status"]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const member = (o: unknown, key: string): unknown => (isObj(o) && Object.hasOwn(o, key) ? o[key] : undefined);
const listHas = (list: unknown, name: string): boolean => Array.isArray(list) && list.includes(name);

/**
 * What an account's `.claude.json` says of the switch of `name` for the repository `key`: the list that names it, or `unlisted`
 * where neither does, which is on for most servers and off for one that is off by default. `unreadable`: the file says nothing.
 */
type StoredSwitch = "on" | "off" | "unlisted" | "unreadable";
function storedSwitch(claudeJson: unknown, key: string, name: string): StoredSwitch {
  if (!isObj(claudeJson)) return "unreadable";
  const project = member(member(claudeJson, "projects"), key);
  if (listHas(member(project, "enabledMcpServers"), name)) return "on";
  return listHas(member(project, "disabledMcpServers"), name) ? "off" : "unlisted";
}

/** Never the value of an earlier read: `readJsonCached` answers that one when a read times out, and it is from before the change. */
async function defaultReadAccountJson(harness: Harness): Promise<unknown> {
  const file = path.join(claudeJsonDirFor(harness), ".claude.json");
  return (await discoveryFs().load([singleFile(file)])).json(file, { cached: true });
}

/** The folders an account's servers, plugins, skills, settings and sign-ins are in. */
const foldersOf = (harness: Harness): string[] => [claudeConfigDirFor(harness), claudeJsonDirFor(harness)].map(folderKeyOf);

export function makePropagate(deps: PropagateDeps): Propagate {
  const { sessions, approvals, notices } = deps;
  const now = deps.now ?? Date.now;
  const readAccountJson = deps.readAccountJson ?? defaultReadAccountJson;
  const listAccounts = deps.listAccounts ?? (() => harnesses.list());
  const states = new Map<string, SessionState>();
  /** The changes of the last minute, for a session whose launch is reported after it read its files. */
  let recent: Change[] = [];

  // -- what a session has to take ---------------------------------------------

  function mark(marks: Marks, change: ExtChange): void {
    switch (change.kind) {
      case "config":
        marks.reload = true;
        for (const name of change.reconnect ?? []) marks.reconnect.add(name);
        break;
      case "skills":
        marks.skills = true;
        break;
      case "auth":
        marks.due.add(change.name);
        break;
      case "toggle":
        marks.toggles.set(change.name, change.enabled);
        break;
      case "approval":
        marks.reconcile = true;
        break;
      case "settings":
        break; // Claude reads it by itself (F19).
    }
  }

  const concerns = ({ change, harnessIds }: Change, s: ExtSession): boolean =>
    change.kind !== "settings"
    && (harnessIds === null || harnessIds.includes(s.harnessId))
    // Claude files a switch made outside a repository under the folder itself.
    && (change.kind !== "toggle" || (s.repoKey ?? s.cwd) === change.key);

  function stateOf(s: ExtSession): SessionState {
    const key = s.taskId ?? "";
    let st = states.get(key);
    if (!st) {
      // Running since before this core: it may have missed any change.
      st = newState({ ...noMarks(), reload: true, reconcile: true });
      states.set(key, st);
    }
    if (st.launch) {
      for (const c of st.launch.changes) if (concerns(c, s)) mark(st.marks, c.change);
      st.launch = null;
    }
    return st;
  }

  const liveOf = (taskId: string): ExtSession | undefined => sessions.live().find((s) => s.taskId === taskId);
  const visible = (st: SessionState): number => st.waiting.filter((w) => !st.dismissed.has(w)).length;

  // -- one session, one step at a time ------------------------------------------

  /**
   * The session as this module hands it on, to the approvals too: the turn is asked about again right before each change sent,
   * and one that has opened meanwhile refuses it with `ext-busy`, which leaves the change marked for the next idle moment. A
   * helper session has no turn.
   */
  function idleOnly(s: ExtSession): ExtSession {
    if (s.kind !== "live") return s;
    const guarded: ExtSession = Object.create(s) as ExtSession;
    guarded.call = <T = unknown>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T> => {
      if (!READS.has(op) && sessions.turnOpen(s)) return Promise.reject(new ExtError("ext-busy", "Claude is working. The change is made when its turn ends."));
      return s.call<T>(op, args, opts);
    };
    return guarded;
  }

  function enqueue<T>(st: SessionState, work: () => Promise<T>): Promise<T> {
    const run = st.tail.then(work);
    st.tail = run.catch(() => {});
    return run;
  }

  /** After a failed step: true when it is to be tried again at the next idle moment. */
  function tryAgain(st: SessionState, step: string, e: unknown): boolean {
    if (notATry(e)) return true;
    const tries = (st.tries.get(step) ?? 0) + 1;
    console.warn(`[agetor:claude-ext] a running Claude session did not take a change (${step.split(" ")[0]}, try ${tries}): ${reason(e)}`);
    if (tries < MAX_TRIES) {
      st.tries.set(step, tries);
      return true;
    }
    st.tries.delete(step);
    return false;
  }

  async function startedStrict(s: ExtSession): Promise<boolean> {
    return (await s.call<CapabilitiesResult>("capabilities", undefined, { timeoutMs: CALL_TIMEOUT_MS })).launch.strict;
  }

  /**
   * The only reload Agetor makes: what nobody approved is held back first, and a failure to do so means no reload. Claude itself
   * refuses it once a turn has started (F10): a turn can open between the question asked here and the request's arrival.
   */
  async function guardedReload(s: ExtSession, holdOnCacheImpact: boolean): Promise<ReloadPluginsResult> {
    await approvals.guardSession(s);
    return s.call<ReloadPluginsResult>("reload-plugins", { holdOnCacheImpact, refuseIfBusy: true }, { timeoutMs: RELOAD_TIMEOUT_MS });
  }

  /** Reconnects what was edited. Returns the names a turn kept from it, which are due at the next idle moment. */
  async function reconnectEdited(s: ExtSession, names: Iterable<string>, rows: McpStatusRow[]): Promise<string[]> {
    const kept: string[] = [];
    for (const name of names) {
      // Switched off here: there is no old copy to replace.
      if (rows.some((r) => r.name === name && r.status === "disabled")) continue;
      try {
        await approvals.guardedReconnect(s, name);
      } catch (e) {
        if (notATry(e)) kept.push(name);
        // Refused, or the new definition does not connect: the session's own list shows which.
        else console.warn(`[agetor:claude-ext] an edited MCP server was not reconnected in a running session: ${reason(e)}`);
      }
    }
    return kept;
  }

  async function reconcile(s: ExtSession, st: SessionState, userAsked: boolean): Promise<void> {
    st.marks.reconcile = false;
    let waiting: string[];
    try {
      waiting = (await approvals.reconcileSession(s, { userAsked })).waiting;
    } catch (e) {
      if (!cannot(e)) st.marks.reconcile = true;
      throw e;
    }
    // A turn that opened meanwhile stopped it part way, and what it calls waiting may only have met that turn: the end of the
    // turn compares again, and until then the last full answer stands.
    if (sessions.turnOpen(s)) {
      st.marks.reconcile = true;
      return;
    }
    st.waiting = waiting;
  }

  /** Reloads and settles the marks a reload answers. With `hold`, one that would cost the conversation is left waiting. */
  async function reloadStep(s: ExtSession, st: SessionState, hold: boolean): Promise<ReloadPluginsResult> {
    const { marks } = st;
    const names = [...marks.reconnect];
    marks.reload = false;
    marks.reconnect.clear();
    const putBack = (): void => names.forEach((n) => marks.reconnect.add(n));
    let done: ReloadPluginsResult;
    try {
      done = await guardedReload(s, hold);
    } catch (e) {
      putBack();
      throw e;
    }
    st.held = done.held;
    if (done.held) putBack();
    else for (const name of await reconnectEdited(s, names, done.servers)) marks.due.add(name);
    marks.reconcile = true;
    return done;
  }

  /** Takes everything the session is marked with. Stops where a turn opened; what is left stays marked. Never throws. */
  async function takeMarks(session: ExtSession, st: SessionState): Promise<void> {
    const s = idleOnly(session);
    const { marks } = st;
    const closed = (): boolean => !sessions.turnOpen(s);
    let applied = false;

    if (marks.reload && closed()) {
      try {
        if (await startedStrict(s)) {
          // It was started with no MCP server at all; only "Restart session" changes that, and then it reads everything.
          marks.reload = false;
          marks.reconnect.clear();
        } else {
          applied = !(await reloadStep(s, st, true)).held;
          st.tries.delete("reload");
        }
      } catch (e) {
        if (cannot(e)) {
          // Never, so nothing that waits for a reload is left marked.
          marks.reload = false;
          marks.reconnect.clear();
        } else if (tryAgain(st, "reload", e)) marks.reload = true;
        else {
          // Never dropped in silence: it is shown as waiting, and "Apply now" tries once more.
          marks.reload = false;
          st.held = true;
        }
      }
    }
    if (marks.skills && closed()) {
      marks.skills = false;
      try {
        await s.call("reload-skills", undefined, { timeoutMs: CALL_TIMEOUT_MS });
        applied = true;
        st.tries.delete("skills");
      } catch (e) {
        if (unanswered(e) && tryAgain(st, "skills", e)) marks.skills = true;
      }
    }
    if ((marks.toggles.size > 0 || marks.due.size > 0) && closed()) applied = (await switchAndReconnect(s, st, closed)) || applied;
    if (marks.reconcile && closed()) {
      try {
        await reconcile(s, st, false);
      } catch (e) {
        // Marked again, and due at every idle moment anyway.
        if (!cannot(e) && !notATry(e)) console.warn(`[agetor:claude-ext] comparing a session's project servers with their approvals failed: ${reason(e)}`);
      }
    }
    if (applied) notices.changed(s.harnessId);
  }

  /** The switches and sign-ins made in another session, and the reconnects a turn kept back. True when one was applied. */
  async function switchAndReconnect(s: ExtSession, st: SessionState, closed: () => boolean): Promise<boolean> {
    const { marks } = st;
    let rows: McpStatusRow[];
    try {
      rows = await s.call<McpStatusRow[]>("status", undefined, { timeoutMs: CALL_TIMEOUT_MS });
    } catch (e) {
      if (!(unanswered(e) && tryAgain(st, "status", e))) {
        marks.toggles.clear();
        marks.due.clear();
      }
      return false;
    }
    st.tries.delete("status");
    const statusOf = (name: string) => rows.find((r) => r.name === name)?.status;
    let applied = false;

    for (const [name, enabled] of [...marks.toggles]) {
      if (!closed()) return applied;
      marks.toggles.delete(name);
      const status = statusOf(name);
      // Not in this session, or already as asked.
      if (status === undefined || (status !== "disabled") === enabled) continue;
      try {
        if (enabled && !(await approvals.mayEnable(s, name))) continue;
        await s.call("toggle", { name, enabled }, { timeoutMs: CALL_TIMEOUT_MS });
        applied = true;
        st.tries.delete(`toggle ${name}`);
      } catch (e) {
        if (unanswered(e) && tryAgain(st, `toggle ${name}`, e) && !marks.toggles.has(name)) marks.toggles.set(name, enabled);
      }
    }
    for (const name of [...marks.due]) {
      if (!closed()) return applied;
      marks.due.delete(name);
      const status = statusOf(name);
      if (status === undefined || status === "disabled") continue;
      try {
        await approvals.guardedReconnect(s, name);
        applied = true;
        st.tries.delete(`reconnect ${name}`);
      } catch (e) {
        if (unanswered(e) && tryAgain(st, `reconnect ${name}`, e)) marks.due.add(name);
      }
    }
    return applied;
  }

  function pass(s: ExtSession, st: SessionState): Promise<void> {
    return (st.nextPass ??= enqueue(st, () => {
      st.nextPass = null;
      return takeMarks(s, st);
    }));
  }

  // -- the sessions in the background ---------------------------------------------

  let running = 0;
  const lineUp: (() => void)[] = [];

  async function inBackground(work: () => Promise<void>): Promise<void> {
    if (running < BACKGROUND_SESSIONS) running++;
    else await new Promise<void>((resolve) => lineUp.push(resolve));
    try {
      await work();
    } finally {
      const next = lineUp.shift();
      if (next) next();
      else running--;
    }
  }

  /** Takes the marks of a session nobody waits for, then reads its status again. Never throws. */
  async function catchUp(s: ExtSession): Promise<void> {
    try {
      // As a change of its own, also when a route's change started it: that one ends when the route answers, and would let the
      // session be released as idle in the middle of this pass (`whileChangingAlone`).
      await inBackground(() => whileChangingAlone(async () => {
        await pass(s, stateOf(s));
        if (s.taskId !== undefined) await notices.refresh(s.taskId);
      }));
    } catch (e) {
      console.warn(`[agetor:claude-ext] catching up a running Claude session failed: ${reason(e)}`);
    }
  }

  // -- changes ----------------------------------------------------------------------

  /**
   * Whether the account has the switch stored as the change says, on or off. Only one that has is told to switch: a session that
   * switches it stores it on its own account, which would then hold what the copy of the stack did not give it. A backup that
   * kept its own opposite switch, or whose file cannot be read, keeps its session as it is. One whose lists do not name the
   * server has it on only when the account the switch was made on (`own`) has it on in the same way: where that one's file names
   * it, the copy did not bring the switch, and for a server that is off by default it is off here.
   */
  async function holdsSwitch(harnessId: string, own: string, change: Extract<ExtChange, { kind: "toggle" }>): Promise<boolean> {
    const switchOf = async (id: string): Promise<StoredSwitch | null> => {
      const harness = await deps.getHarness(id);
      return harness ? storedSwitch(await readAccountJson(harness).catch(() => null), change.key, change.name) : null;
    };
    const stored = await switchOf(harnessId);
    if (stored === null) return false;
    // Its running sessions keep the server as it was until they start again, from the file the copy wrote.
    if (stored === "unreadable") console.warn("[agetor:claude-ext] a server switch did not reach the running sessions of a stack account: its .claude.json could not be read");
    if (stored === "unlisted") return change.enabled && (await switchOf(own)) === "unlisted";
    return stored === (change.enabled ? "on" : "off");
  }

  /**
   * `ids`, and the accounts that keep their configuration in the folder of one of them: they have one set of servers, plugins,
   * skills, settings and sign-ins, so a change of one is a change of the others. When the accounts cannot be listed, `ids` alone.
   */
  async function withSharedFolders(ids: string[]): Promise<string[]> {
    try {
      const all = (await listAccounts()).filter((h) => h.kind === "claude-code");
      const folders = new Set(all.filter((h) => ids.includes(h.id)).flatMap(foldersOf));
      return [...ids, ...all.filter((h) => !ids.includes(h.id) && foldersOf(h).some((f) => folders.has(f))).map((h) => h.id)];
    } catch (e) {
      console.warn(`[agetor:claude-ext] could not tell which accounts share a configuration folder: ${reason(e)}`);
      return ids;
    }
  }

  /**
   * A config, skill or switch change made on a stack is the whole stack's; a sign-in belongs to one account, an approval to a
   * file. A switch, on or off, reaches the other accounts that hold it so. A change of one account's own file is that account's
   * alone. Whoever keeps their configuration in the same folder has the change too.
   */
  async function accountsOf(harnessId: string, change: ExtChange): Promise<{ own: string; harnessIds: string[] | null }> {
    let own = harnessId;
    try {
      own = (await deps.getHarness(harnessId))?.id ?? harnessId;
      if (change.kind === "approval") return { own, harnessIds: null };
      if ((change.kind !== "config" && change.kind !== "skills" && change.kind !== "toggle") || (change.kind === "config" && change.own)) {
        return { own, harnessIds: await withSharedFolders([own]) };
      }
      const members = await withSharedFolders((await deps.stackView(own))?.members ?? [own]);
      if (change.kind !== "toggle") return { own, harnessIds: members };
      const holding = await Promise.all(members.map((id) => (id === own ? Promise.resolve(true) : holdsSwitch(id, own, change).catch(() => false))));
      return { own, harnessIds: members.filter((_, i) => holding[i]) };
    } catch (e) {
      // Which accounts share the change is not known, so every session looks: a reload too many changes nothing. A switch
      // stays on its own account: another one would store it without knowing whether its copy of the stack has it.
      console.warn(`[agetor:claude-ext] could not read the stack of an account: ${reason(e)}`);
      return { own, harnessIds: change.kind === "config" || change.kind === "skills" || change.kind === "approval" ? null : [own] };
    }
  }

  function remember(c: Change): void {
    recent = [...recent.filter((r) => c.at - r.at <= LAUNCH_READS_MS), c];
    for (const st of states.values()) if (st.launch && c.at - st.launch.at < LAUNCH_SEEN_MS) st.launch.changes.push(c);
  }

  /** The manager's own helper session has no conversation to protect. One that cannot take a change is closed: the next one reads it. */
  async function changeChild(s: ExtSession, change: ExtChange): Promise<Remaining> {
    try {
      if (change.kind === "config") {
        const done = await guardedReload(s, false);
        await reconnectEdited(s, change.reconnect ?? [], done.servers);
      }
      if (change.kind === "skills") await s.call("reload-skills", undefined, { timeoutMs: CALL_TIMEOUT_MS });
      if (change.kind === "config" || change.kind === "approval") await approvals.reconcileSession(s, { userAsked: true });
    } catch (e) {
      console.warn(`[agetor:claude-ext] a helper session did not take a change and is closed: ${reason(e)}`);
      await sessions.close(s).catch(() => {});
    }
    return { waiting: 0, held: false };
  }

  async function changeActing(s: ExtSession, change: ExtChange): Promise<Remaining> {
    // The sign-in or switch was made in this session.
    if (change.kind === "auth" || change.kind === "toggle" || change.kind === "settings") return { waiting: 0, held: false };
    if (s.kind === "child") return changeChild(s, change);
    const st = stateOf(s);
    mark(st.marks, change);
    await pass(s, st);
    if (change.kind === "skills") return { waiting: st.marks.skills ? 1 : 0, held: false };
    if (change.kind === "config") return { waiting: st.marks.reload || st.held ? 1 : 0, held: st.held };
    // Still marked: a turn is open, and it is done when the turn ends.
    if (st.marks.reconcile) return { waiting: Math.max(1, visible(st)), held: false };
    return { waiting: visible(st), held: visible(st) > 0 };
  }

  const afterChange: AfterChange = async (harnessId, change, acting) => {
    // First: during a turn no session is compared with the files, so a refresh would show the project servers of before the change.
    if (change.kind === "config") approvals.forgetRecent();
    const { own, harnessIds } = await accountsOf(harnessId, change);
    const c: Change = { change, harnessIds, at: now() };
    // The manager's other helper sessions read the old files. Settings reach them by themselves (F19).
    if (change.kind !== "settings") sessions.staleChildren(harnessIds, acting);
    const asking = acting?.kind === "live" ? acting.taskId : undefined;
    const others = sessions.live().filter((s) => s.taskId !== asking && concerns(c, s));
    for (const s of others) mark(stateOf(s).marks, change);
    const left = acting ? changeActing(acting, change) : Promise.resolve<Remaining>({ waiting: 0, held: false });
    remember(c);
    // The others are caught up behind the request: a reload can take as long as a server needs to start.
    const behind = others.map(catchUp);
    if (acting?.taskId !== undefined) {
      const { taskId } = acting;
      behind.push(left.then(() => notices.refresh(taskId)).catch(() => {}));
    }
    // What the account itself shows is new even when no session runs on it.
    void Promise.all(behind).then(() => {
      for (const id of new Set([own, ...(harnessIds ?? [])])) notices.changed(id);
    });
    try {
      return await left;
    } catch (e) {
      console.warn(`[agetor:claude-ext] the session a change was made in did not take it: ${reason(e)}`);
      return { waiting: 1, held: false };
    }
  };

  // -- the user's own reload and choice ------------------------------------------------

  function refuseOpenTurn(s: ExtSession): void {
    if (sessions.turnOpen(s)) throw new ExtError("ext-busy", "Claude is working. Try again when its turn ends.");
  }

  return {
    afterChange,

    async sessionIdle(taskId) {
      const s = liveOf(taskId);
      if (!s) return;
      stateOf(s).marks.reconcile = true;
      await catchUp(s);
    },

    sessionLaunched(taskId) {
      const at = now();
      const st = newState(noMarks());
      st.launch = { at, changes: recent.filter((c) => at - c.at <= LAUNCH_READS_MS) };
      st.tail = states.get(taskId)?.tail ?? st.tail;
      states.set(taskId, st);
    },

    async reload(s) {
      const st = s.kind === "live" ? stateOf(s) : newState(noMarks());
      const { errorCount, held, cacheImpact } = await enqueue(st, async () => {
        refuseOpenTurn(s);
        const due = st.marks.reload;
        let done: ReloadPluginsResult;
        try {
          done = await reloadStep(idleOnly(s), st, s.kind === "live");
        } catch (e) {
          // The user sees this failure; a change the session had not taken before is still due at the next idle moment.
          if (due) st.marks.reload = true;
          throw e;
        }
        if (!done.held) await takeMarks(s, st);
        return done;
      });
      if (s.taskId !== undefined) void notices.refresh(s.taskId).catch(() => {});
      if (held) {
        throw new ExtError("ext-held", "Reloading now would change this conversation's tools, so its next message is read again at full price. Nothing was changed.", {
          ...(cacheImpact ? { cacheImpact } : {}),
        });
      }
      return { errorCount, waiting: visible(st), held: visible(st) > 0 };
    },

    async apply(s, mode) {
      const st = s.kind === "live" ? stateOf(s) : newState(noMarks());
      await enqueue(st, async () => {
        const { marks } = st;
        if (mode === "next-session") {
          st.held = false;
          marks.reload = false;
          marks.reconnect.clear();
          st.dismissed = new Set(st.waiting);
          return;
        }
        refuseOpenTurn(s);
        const idle = idleOnly(s);
        if (st.held || marks.reload) {
          try {
            await reloadStep(idle, st, false);
          } catch (e) {
            st.held = true;
            throw e;
          }
        }
        st.dismissed.clear();
        await reconcile(idle, st, true);
        await takeMarks(s, st);
      });
      if (s.taskId !== undefined) {
        notices.changed(s.harnessId, s.taskId);
        if (mode === "now") void notices.refresh(s.taskId).catch(() => {});
      }
      return { waiting: visible(st), held: visible(st) > 0 };
    },

    waitingChanges(taskId) {
      const st = states.get(taskId);
      return st ? (st.held ? 1 : 0) + visible(st) : 0;
    },

    forgetTask(taskId) {
      states.delete(taskId);
    },
  };
}
