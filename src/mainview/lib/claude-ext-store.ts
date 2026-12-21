/**
 * The one copy of the Claude extensions manager's state in the webview (docs/plans/claude-mcp-plugins-parity.md §3.15): what the
 * window shows, the overview of each task somebody looks at, and what is under way. `RunPanel`, the notice, the pickers and the
 * window read it here and call its actions; none of them keeps its own.
 *
 * It opens no event stream (the webview has about six connections, three of them streams while a task is open). `App.tsx`
 * forwards `claude_ext_changed` to `publishClaudeExtChanged` and the stream's state to `setClaudeExtStreamReady`.
 *
 * For the same reason requests go through two lanes, so the manager never has more than two requests under way:
 *   - the read lane: looks at running jobs, what a user asked to see (`runClaudeExtAction` with `readOnly`: details, a preview,
 *     a check), the open tab's list (`useClaudeExtRead`) and overviews, in that order (`makeReadLane`);
 *   - the action lane: the changes of `runClaudeExtAction`, first come, first served.
 * A second request waits its turn. An action that answered with a job gives its lane back; the job is followed on the read lane.
 * A look the user asked for may take minutes and cannot be sent again, so while one is under way and no change is, the other
 * reads go beside it on the action lane's connection; a change that comes takes the connection back, and the read it put back
 * is sent again (`makeReadLane`'s `lend`).
 *
 * A change that would take away what only another account of a stack has (`ext-stack-replaces`) is asked about here, for every
 * action: the question is `replace`, `ClaudeExtDialog` shows it, and `answerClaudeExtReplace` sends the same request again with
 * the answer, or ends the action.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import {
  isExtPending,
  type CacheImpact,
  type ExtJob,
  type ExtReply,
  type ExtScope,
  type ManagerIntent,
  type ManagerSlashTarget,
  type ManagerTab,
  type Overview,
  type StackReplacement,
} from "../../shared/claude-ext.ts";
import type { AppEvent } from "../../shared/types.ts";
import { ApiError, ClaudeExtApiError, api as realApi, withClaudeExtAcceptReplace } from "./api.ts";
import { ApiTransitError } from "./net-retry.ts";

/** How often the open window reads its active tab again (`tickClaudeExtPoll`). */
export const CLAUDE_EXT_POLL_MS = 5_000;
/** The wait between two looks at a running job that no event asked for; it doubles up to the second while the core does not answer. */
const JOB_POLL_MS = 2_000;
const JOB_POLL_MAX_MS = 10_000;
/** How long such a look waits for a list or an overview that is under way, before that is put back for it. */
const JOB_LOOK_PATIENCE_MS = 10_000;
/** An overview that could not be read is tried again after this. */
const OVERVIEW_RETRY_MS = 5_000;
/**
 * When the webview gives a read up, so a request that hangs does not hold the lane for ever. Each is longer than the core's own
 * limits for that read (a list waits up to 120 s for a `claude` command, after a session that may take a minute to start), so
 * a slow answer is still shown.
 */
const READ_LIMIT_MS = { job: 30_000, look: 300_000, list: 300_000, overview: 60_000 } as const;
/** How often a list or an overview lets a more urgent one go first. After that it is next, and runs to its end. */
const MAX_GIVEN_WAY = 3;
/** Ended jobs nobody dismissed. Running ones are never dropped. */
const MAX_ENDED_JOBS = 20;

/* ── State ──────────────────────────────────────────────────────────────── */

/** What the opener asked the tab for. The tab pre-fills a confirmation or scrolls to a row; it never acts by itself. */
export interface ClaudeExtIntent {
  /** `focus`: only bring the row into view. */
  kind: ManagerIntent | "focus";
  /** A server or plugin name as the user typed it, which may match nothing. */
  focus?: string;
  /** What the intent acts on when it is no listed row: a plugin id to install, a marketplace source to add. */
  argument?: string;
}

export interface ClaudeExtOpen {
  scope: ExtScope;
  tab: ManagerTab;
  /** Null once the tab took it. A new object for every `openClaudeExt`, so asking for the same thing twice is seen twice. */
  intent: ClaudeExtIntent | null;
}

/** An action the core answered with a job. It outlives the component that asked, and the window. */
export interface ClaudeExtJobState {
  id: string;
  scope: ExtScope;
  /** The `key` of the action. */
  key: string;
  startedAt: number;
  state: "running" | "done" | "failed";
  /** On `done`. */
  result?: unknown;
  /** On `failed`. */
  error?: Error;
}

/** A change that would replace what other accounts of the stack have of their own, waiting for the user's answer. */
export interface ClaudeExtReplaceQuestion {
  id: number;
  scope: ExtScope;
  /** The `key` of the action that asks. */
  key: string;
  replaces: StackReplacement[];
}

/** A change this session has not taken yet, because it would cost the conversation: what it would change, when known. */
export interface ClaudeExtHeldChange {
  impact?: CacheImpact;
}

export interface ClaudeExtState {
  open: ClaudeExtOpen | null;
  /** How many times the window was asked for (`openClaudeExt`): a new ask brings it to the front. */
  opened: number;
  /** By task id; only tasks somebody watches (`useClaudeExtOverview`), and only once read. */
  overviews: ReadonlyMap<string, Overview>;
  /** By the core's job id, running and ended. */
  jobs: ReadonlyMap<string, ClaudeExtJobState>;
  /** Actions that have not ended, waiting ones and running jobs included. Ask with `isClaudeExtBusy`. */
  busy: ReadonlyMap<string, number>;
  /** Goes up whenever something about the extensions may have changed: an event, a change made here, a stream that came back. */
  version: number;
  /** Questions about replacing other accounts' own settings, the first one shown. */
  replace: readonly ClaudeExtReplaceQuestion[];
  /** By task id: the last change this session held, until the overview says nothing waits (`claudeExtHeldOf`). */
  held: ReadonlyMap<string, ClaudeExtHeldChange>;
}

const initial = (): ClaudeExtState => ({
  open: null, opened: 0, overviews: new Map(), jobs: new Map(), busy: new Map(), version: 0, replace: [], held: new Map(),
});

let state = initial();
const listeners = new Set<() => void>();

function set(patch: Partial<ClaudeExtState>): void {
  state = { ...state, ...patch };
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.warn("[agetor] claude extensions listener threw", err);
    }
  }
}

export function subscribeClaudeExt(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** A new object per change, the same one between changes. */
export function getClaudeExtState(): ClaudeExtState {
  return state;
}

export function useClaudeExt(): ClaudeExtState {
  return useSyncExternalStore(subscribeClaudeExt, getClaudeExtState, getClaudeExtState);
}

const getVersion = (): number => state.version;
/** For a list that only wants to read again when something changed. */
export function useClaudeExtVersion(): number {
  return useSyncExternalStore(subscribeClaudeExt, getVersion, getVersion);
}

/** One string per scope: a React key, a map key. */
export function claudeExtScopeKey(scope: ExtScope): string {
  return "task" in scope ? `task:${scope.task}` : `harness:${scope.harness}`;
}

/* ── The window ─────────────────────────────────────────────────────────── */

/**
 * Opens the manager, or shows it something else when it is open: the scope, tab and intent are replaced together. Takes a
 * `managerSlashTarget` as it is: `openClaudeExt({ scope: { task }, ...target })`.
 */
export function openClaudeExt(to: { scope: ExtScope } & Partial<ManagerSlashTarget>): void {
  const kind = to.intent ?? (to.focus === undefined ? null : "focus");
  const intent: ClaudeExtIntent | null = kind === null ? null : {
    kind,
    ...(to.focus === undefined ? {} : { focus: to.focus }),
    ...(to.argument === undefined ? {} : { argument: to.argument }),
  };
  set({ open: { scope: to.scope, tab: to.tab ?? "servers", intent }, opened: state.opened + 1 });
}

/** Actions and jobs go on: closing the window cancels nothing. */
export function closeClaudeExt(): void {
  if (state.open) set({ open: null });
}

/** The user picked a tab. An intent the old tab had not taken is dropped with it. */
export function selectClaudeExtTab(tab: ManagerTab): void {
  if (state.open && state.open.tab !== tab) set({ open: { ...state.open, tab, intent: null } });
}

/** The tab took `intent`. One that was replaced meanwhile by a newer one clears nothing. */
export function finishClaudeExtIntent(intent: ClaudeExtIntent): void {
  if (state.open?.intent === intent) set({ open: { ...state.open, intent: null } });
}

/** What every tab of the window is given. The window mounts the active tab only, under a `key` made from the scope. */
export interface ClaudeExtTabProps {
  scope: ExtScope;
  /** Null for an account, and until a task's was read. */
  overview: Overview | null;
  /** Null when nothing was asked for. */
  intent: ClaudeExtIntent | null;
  /** Call it once the intent was shown (the confirmation opened, the row scrolled to), also when its row does not exist. */
  onIntentDone(): void;
}

/* ── Lanes ──────────────────────────────────────────────────────────────── */

/** First come, first served. */
interface Lane {
  /** A change is waiting or under way. */
  busy(): boolean;
  run<T>(fn: () => Promise<T>): Promise<T>;
}

/**
 * `claim` is called when the lane is wanted (a change came while none was waiting or under way): what borrowed its connection
 * gives it back first. `free` is called when the last change ended.
 */
function makeLane(claim: () => void = () => {}, free: () => void = () => {}): Lane {
  const waiting: (() => Promise<void>)[] = [];
  let running = false;
  async function drain(): Promise<void> {
    if (running) return;
    running = true;
    claim();
    try {
      for (let next = waiting.shift(); next; next = waiting.shift()) await next();
    } finally {
      running = false;
      free();
    }
  }
  return {
    busy: () => running,
    run: <T>(fn: () => Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        // Settles the caller's promise and never rejects itself, so one failed request does not stop the lane.
        waiting.push(() => Promise.resolve().then(fn).then(resolve, reject));
        void drain();
      }),
  };
}

type ReadRank = keyof typeof READ_LIMIT_MS;
/**
 * Most urgent first: somebody waits for a job's end, then for what they asked to see, then for the open list, and an overview is
 * a count on a button. A look is never put back: it may start work in the core (a preview's copy), which a second sending would
 * start again.
 */
const RANKS: readonly ReadRank[] = ["job", "look", "list", "overview"];
const rankOf = (r: ReadRank): number => RANKS.indexOf(r);

interface ReadRequest {
  rank: ReadRank;
  /** Called again when the request was put back. */
  send(signal: AbortSignal): Promise<unknown>;
  /** Set while it is sent; another one, or none, after it was put back. */
  abort: AbortController | null;
  givenWay: number;
  settle(outcome: { value: unknown } | { error: unknown }): void;
}

interface LaneRead<T> {
  done: Promise<T>;
  /** False while it waits, also again after it was put back: what changes until it is sent, it will see. */
  isSent(): boolean;
}

interface ReadLane {
  /** A read is waiting or under way. */
  busy(): boolean;
  /** `owner` ends it: waiting or sent, it rejects at once. */
  read<T>(a: { rank: ReadRank; owner?: AbortSignal; send: (signal: AbortSignal) => Promise<T> }): LaneRead<T>;
  /**
   * Puts a sent read that is less urgent than `rank` back in the line, to be sent again later. `leave`: how many of the read's
   * turns to give way are not used for this.
   */
  makeWayFor(rank: ReadRank, leave?: number): void;
  /** The action lane wants its connection: a read that borrowed it is put back, to be sent again. */
  giveBack(): void;
  /** The action lane is free again: a read may borrow it. */
  pump(): void;
}

/**
 * One read at a time, the most urgent first and equal ones in the order they came. A read is put back, or passed by a newer
 * list, at most `MAX_GIVEN_WAY` times; then it is not put back any more. So a list that takes longer than the time between two
 * events still ends while a job runs. Looks at jobs that wait go first and count for nothing: they are short, each job has at
 * most one, and it is seconds until its next.
 *
 * A look is never put back, and may take minutes. While one is sent, and `lend` says the action lane is free, one other read
 * (never a look) goes beside it on that lane's connection: the open list read again after a change, a look at a job. When the
 * action lane is wanted (`giveBack`) that read is put back, at once and without counting it, so a change never waits for a read;
 * when the look ends first, the read it was beside goes on as the lane's own.
 */
function makeReadLane(lend: () => boolean): ReadLane {
  const waiting: ReadRequest[] = [];
  /** On the read lane's own connection. */
  let sent: ReadRequest | null = null;
  /** On the action lane's, beside a look in `sent`. */
  let beside: ReadRequest | null = null;
  let pumping = false;

  function take(may: (r: ReadRequest) => boolean): ReadRequest | undefined {
    const pool = waiting.filter(may);
    let next = pool.find((r) => r.rank === "job") ?? pool.find((r) => r.givenWay >= MAX_GIVEN_WAY);
    if (!next) for (const r of pool) if (!next || rankOf(r.rank) < rankOf(next.rank)) next = r;
    if (!next) return undefined;
    if (next.rank !== "job") for (const older of pool.slice(0, pool.indexOf(next))) older.givenWay++;
    waiting.splice(waiting.indexOf(next), 1);
    return next;
  }

  /** Puts a sent read back at the head of the line. */
  function putBack(r: ReadRequest, reason: string): void {
    const { abort } = r;
    r.abort = null;
    if (sent === r) sent = null;
    if (beside === r) beside = null;
    waiting.unshift(r);
    abort?.abort(new DOMException(reason, "AbortError"));
  }

  /** Sends what may be sent now: the most urgent read on the lane's connection, and one beside a look when it may borrow. */
  function fill(): void {
    if (sent === null) {
      const next = take(() => true);
      if (next) void send(next, "own");
    }
    if (sent?.rank === "look" && beside === null && lend()) {
      const next = take((r) => r.rank !== "look");
      if (next) void send(next, "beside");
    }
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    // What is asked for in the same moment is all there before the first is chosen.
    void Promise.resolve().then(() => {
      pumping = false;
      fill();
    });
  }

  async function send(r: ReadRequest, on: "own" | "beside"): Promise<void> {
    const abort = new AbortController();
    r.abort = abort;
    if (on === "own") sent = r;
    else beside = r;
    const cancelLimit = schedule(
      () => abort.abort(new ApiTransitError("Agetor did not answer in time. Try again.")),
      READ_LIMIT_MS[r.rank],
    );
    // Raced, so the lane goes on also when the request does not listen to its signal.
    const givenUp = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(abort.signal.reason as Error), { once: true });
    });
    let outcome: { value: unknown } | { error: unknown };
    try {
      outcome = { value: await Promise.race([r.send(abort.signal), givenUp]) };
    } catch (error) {
      outcome = { error };
    } finally {
      cancelLimit();
    }
    // Put back: what came of this sending is not its answer, and whoever put it back sends what is next.
    if (r.abort !== abort) return;
    if (sent === r) {
      sent = beside;
      beside = null;
    } else if (beside === r) beside = null;
    r.settle(outcome);
    pump();
  }

  return {
    busy: () => pumping || sent !== null || beside !== null || waiting.length > 0,
    read<T>(a: { rank: ReadRank; owner?: AbortSignal; send: (signal: AbortSignal) => Promise<T> }) {
      let request!: ReadRequest;
      const done = new Promise<T>((resolve, reject) => {
        const onGone = (): void => {
          if (request.abort) return request.abort.abort(a.owner!.reason);
          waiting.splice(waiting.indexOf(request), 1);
          reject(a.owner!.reason as Error);
        };
        request = {
          rank: a.rank,
          send: a.send,
          abort: null,
          givenWay: 0,
          settle(outcome) {
            a.owner?.removeEventListener("abort", onGone);
            if ("value" in outcome) resolve(outcome.value as T);
            else reject(outcome.error as Error);
          },
        };
        a.owner?.addEventListener("abort", onGone, { once: true });
        waiting.push(request);
      });
      pump();
      return { done, isSent: () => request.abort !== null };
    },
    makeWayFor(rank, leave = 0) {
      for (const r of [sent, beside]) {
        if (!r?.abort || r.rank === "look" || rankOf(r.rank) <= rankOf(rank) || r.givenWay >= MAX_GIVEN_WAY - leave) continue;
        r.givenWay++;
        putBack(r, "A more urgent request goes first.");
      }
      pump();
    },
    giveBack() {
      if (beside?.abort) putBack(beside, "A change goes first.");
      pump();
    },
    pump,
  };
}

/* ── What the store calls (tests replace both) ──────────────────────────── */

export type ClaudeExtStoreApi = Pick<typeof realApi, "getClaudeExtOverview" | "getClaudeExtJob">;
let api: ClaudeExtStoreApi = realApi;

type Cancel = () => void;
const realSchedule = (fn: () => void, ms: number): Cancel => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};
let schedule = realSchedule;

/** The two lanes, made together: a read borrows the action lane's connection only while that lane is free. */
function makeLanes(): { readLane: ReadLane; actionLane: Lane } {
  const lanes: { readLane: ReadLane; actionLane: Lane } = {} as never;
  lanes.readLane = makeReadLane(() => !lanes.actionLane.busy());
  lanes.actionLane = makeLane(() => lanes.readLane.giveBack(), () => lanes.readLane.pump());
  return lanes;
}
let { readLane, actionLane } = makeLanes();

/** 4xx: asking again gives the same answer. */
const isFinal = (e: unknown): boolean => e instanceof ApiError && e.status >= 400 && e.status < 500;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/* ── Overviews ──────────────────────────────────────────────────────────── */

interface Watch {
  count: number;
  /** Something may have changed since the last read started. */
  dirty: boolean;
  /** A read is waiting for the lane or under way. */
  queued: boolean;
  abort: AbortController;
  cancelRetry: Cancel | null;
}

const watches = new Map<string, Watch>();
let streamReady = false;

function setOverview(taskId: string, next: Overview | null): void {
  const before = state.overviews.get(taskId);
  if (next ? before !== undefined && same(before, next) : before === undefined) return;
  const overviews = new Map(state.overviews);
  if (next) overviews.set(taskId, next);
  else overviews.delete(taskId);
  set({ overviews });
}

/** Orders the moments a change was held and an overview was asked for. */
let seq = 0;
/** When each task's held change was noted, on `seq`. */
const heldAt = new Map<string, number>();

function setHeld(taskId: string, change: ClaudeExtHeldChange | null): void {
  if (change === null && !state.held.has(taskId)) return;
  const held = new Map(state.held);
  if (change) {
    held.set(taskId, change);
    heldAt.set(taskId, ++seq);
  } else {
    held.delete(taskId);
    heldAt.delete(taskId);
  }
  set({ held });
}

/** The change the task's session holds, as its last answer said; null when none, or the overview read since says none waits. */
export function claudeExtHeldOf(s: ClaudeExtState, scope: ExtScope): ClaudeExtHeldChange | null {
  return "task" in scope ? (s.held.get(scope.task) ?? null) : null;
}

function pumpOverview(taskId: string, w: Watch): void {
  if (!w.dirty || w.queued) return;
  // A change that happens while the stream is down is not told, so a refetch now could miss it: it waits for the stream, whose
  // return reads everything again. The first read of a task does not wait; showing nothing helps nobody.
  if (!streamReady && state.overviews.has(taskId)) return;
  w.queued = true;
  w.cancelRetry?.();
  w.cancelRetry = null;
  let askedAt = 0;
  const read = readLane.read({
    rank: "overview",
    owner: w.abort.signal,
    send(signal) {
      // Events up to here are covered by this read; a later one asks for another.
      w.dirty = false;
      askedAt = ++seq;
      return api.getClaudeExtOverview(taskId, { signal });
    },
  });
  void read.done.then(
    (overview) => {
      if (watches.get(taskId) !== w) return;
      setOverview(taskId, overview);
      // Only an answer asked for after the change was held says it is no longer waiting.
      if (overview.waitingChanges === 0 && (heldAt.get(taskId) ?? Infinity) < askedAt) setHeld(taskId, null);
    },
    (e: unknown) => {
      if (watches.get(taskId) !== w) return;
      // The task is gone, or no longer runs on Claude. Anything else says nothing about the task: the last answer stays.
      if (e instanceof ApiError && (e.status === 404 || e.status === 400)) setOverview(taskId, null);
      if (isFinal(e)) return;
      w.dirty = true;
      w.cancelRetry = schedule(() => pumpOverview(taskId, w), OVERVIEW_RETRY_MS);
    },
  ).finally(() => {
    w.queued = false;
    if (watches.get(taskId) === w && w.cancelRetry === null) pumpOverview(taskId, w);
  });
}

function refetchOverviews(taskId?: string): void {
  for (const [id, w] of [...watches]) {
    if (taskId !== undefined && id !== taskId) continue;
    w.dirty = true;
    pumpOverview(id, w);
  }
}

/** Keeps a Claude task's overview in `overviews` until the returned function is called. Several watchers share one. */
export function watchClaudeExtOverview(taskId: string): () => void {
  let w = watches.get(taskId);
  if (w) w.count++;
  else {
    w = { count: 1, dirty: true, queued: false, abort: new AbortController(), cancelRetry: null };
    watches.set(taskId, w);
    pumpOverview(taskId, w);
  }
  const mine = w;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--mine.count > 0 || watches.get(taskId) !== mine) return;
    watches.delete(taskId);
    mine.abort.abort();
    mine.cancelRetry?.();
    // Nobody would keep it up to date.
    setOverview(taskId, null);
  };
}

/** The task's overview, read while this is mounted. Null for no task, until it was read, and when the task is gone. */
export function useClaudeExtOverview(taskId: string | null): Overview | null {
  useEffect(() => (taskId === null ? undefined : watchClaudeExtOverview(taskId)), [taskId]);
  const get = (): Overview | null => (taskId === null ? null : (state.overviews.get(taskId) ?? null));
  return useSyncExternalStore(subscribeClaudeExt, get, get);
}

/* ── Reading a tab's list ───────────────────────────────────────────────── */

export interface ClaudeExtReadState<T> {
  /** The last answer, kept while a newer one is read and when reading fails. The same object while the answer stays the same. */
  data: T | null;
  /** Why the last read failed; null after one that did not. Beside `data`, the list shown may be old. */
  error: unknown;
  /** Nothing was read yet, and nothing failed: show the skeleton. */
  loading: boolean;
}

export interface ClaudeExtReader<T> {
  /** Reads now, and from then on whenever something changes. Returns the stop. */
  start(): () => void;
  /** Drops a read under way and reads again. Ends when that read does. */
  reload(): Promise<void>;
  /** Ends once a read sent after this call has ended, well or not, or the reader stopped. */
  fresh(): Promise<void>;
  subscribe(fn: () => void): () => void;
  get(): ClaudeExtReadState<T>;
}

type Refresh = (how: "soon" | "now") => Promise<void>;
/** Of the readers that are started: in the window, the active tab's. Each refresh ends once its list was read again. */
const readers = new Set<Refresh>();
const refreshReaders = (how: "soon" | "now"): Promise<void>[] => [...readers].map((refresh) => refresh(how));

/** The logic of `useClaudeExtRead`, without React. */
export function createClaudeExtReader<T>(read: (signal: AbortSignal) => Promise<T>, seed?: ClaudeExtReadState<T>): ClaudeExtReader<T> {
  let snapshot: ClaudeExtReadState<T> = seed ?? { data: null, error: null, loading: true };
  const subscribers = new Set<() => void>();
  let started = false;
  let current: { abort: AbortController; isSent(): boolean; sentAs: number } | null = null;
  let again = false;
  /** How many reads were sent, and who waits for one sent after a number of them. */
  let sends = 0;
  let waiting: { after: number; resolve(): void }[] = [];
  const freshUpTo = (sent: number): void => {
    const done = waiting.filter((w) => w.after < sent);
    waiting = waiting.filter((w) => w.after >= sent);
    for (const w of done) w.resolve();
  };
  const fresh = (): Promise<void> => new Promise<void>((resolve) => {
    if (!started) return resolve();
    waiting.push({ after: sends, resolve });
  });

  function show(next: ClaudeExtReadState<T>): void {
    if (next.data === snapshot.data && next.error === snapshot.error && next.loading === snapshot.loading) return;
    snapshot = next;
    for (const fn of [...subscribers]) fn();
  }

  async function load(): Promise<void> {
    current?.abort.abort();
    const abort = new AbortController();
    const mine = { abort, isSent: (): boolean => false, sentAs: 0 };
    const request = readLane.read({
      rank: "list",
      owner: abort.signal,
      send(signal) {
        again = false;
        mine.sentAs = ++sends;
        return read(signal);
      },
    });
    mine.isSent = request.isSent;
    current = mine;
    try {
      const data = await request.done;
      // Replaced or stopped meanwhile: the answer may be from before the change that replaced it.
      if (current !== mine) return;
      show({ data: snapshot.data !== null && same(snapshot.data, data) ? snapshot.data : data, error: null, loading: false });
    } catch (error) {
      if (current !== mine) return;
      show({ data: snapshot.data, error, loading: false });
    }
    current = null;
    freshUpTo(mine.sentAs);
    if (again) void load();
  }

  /** A read somebody waits for: an overview that is under way lets it go first. */
  function loadNow(): Promise<void> {
    const loaded = load();
    readLane.makeWayFor("list");
    return loaded;
  }

  const refresh: Refresh = (how) => {
    const after = fresh();
    if (how === "now") void loadNow();
    else if (current === null) void load();
    // One that was not sent yet will see the change. One that was sent is let finish, or a run of events would never end in a list.
    else if (current.isSent()) again = true;
    return after;
  };

  return {
    start() {
      started = true;
      readers.add(refresh);
      void loadNow();
      return () => {
        started = false;
        readers.delete(refresh);
        current?.abort.abort();
        current = null;
        again = false;
        freshUpTo(Infinity);
      };
    },
    reload: async () => {
      if (started) await loadNow();
    },
    fresh,
    subscribe(fn) {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    get: () => snapshot,
  };
}

const seeds = new Map<string, ClaudeExtReadState<unknown>>();
const readKey = (scope: ExtScope, name: string): string => `${name} ${claudeExtScopeKey(scope)}`;

/**
 * A list of the manager: `useClaudeExtRead(scope, "servers", api.listClaudeExtServers)`. It is read on mount, after every change
 * made here (`runClaudeExtAction`), on every event, and on the window's poll. `name` says which read it is; another scope or
 * name starts again with nothing shown.
 */
export function useClaudeExtRead<T>(
  scope: ExtScope,
  name: string,
  read: (scope: ExtScope, opts: { signal: AbortSignal }) => Promise<T>,
): ClaudeExtReadState<T> & { reload: () => Promise<void> } {
  const key = readKey(scope, name);
  // `key` stands for `scope` and `read`, which are new objects on every render.
  const reader = useMemo(
    () => createClaudeExtReader((signal) => read(scope, { signal }), seeds.get(key) as ClaudeExtReadState<T> | undefined),
    [key],
  );
  useEffect(() => reader.start(), [reader]);
  const snapshot = useSyncExternalStore(reader.subscribe, reader.get, reader.get);
  return useMemo(() => ({ ...snapshot, reload: reader.reload }), [snapshot, reader]);
}

/** The app's window or tab cannot be seen: the poll reads nothing (on Plugins each read starts `claude` twice). */
let hidden = false;

/**
 * One tick of the window's `CLAUDE_EXT_POLL_MS` interval: reads the active tab again. Skipped (false) when the window is closed,
 * while the app cannot be seen, and while any request of the manager is in flight.
 */
export function tickClaudeExtPoll(): boolean {
  if (!state.open || hidden || readLane.busy() || actionLane.busy()) return false;
  void refreshReaders("soon");
  return true;
}

/** The app can be seen (true) or not. Seen again with the window open, the active tab is read at once, once. */
export function setClaudeExtVisible(visible: boolean): void {
  if (hidden === !visible) return;
  hidden = !visible;
  if (visible && state.open) void refreshReaders("soon");
}

/* ── Events ─────────────────────────────────────────────────────────────── */

export type ClaudeExtChangedEvent = Extract<AppEvent, { type: "claude_ext_changed" }>;

/** Called by `App.tsx`'s app-event handler, and by nothing else. */
export function publishClaudeExtChanged(ev: ClaudeExtChangedEvent): void {
  set({ version: state.version + 1 });
  lookAtJobs();
  void refreshReaders("soon");
  // An event with no task is about an account, and which tasks run on it is not known here.
  refetchOverviews(ev.taskId);
}

/** The event may be the one that says a job ended, so a list or an overview that is under way is put back for the look. */
function lookAtJobs(): void {
  if (followed.size === 0) return;
  for (const job of [...followed.values()]) job.look();
  readLane.makeWayFor("job");
}

/**
 * The app-event stream opened (true) or ended (false): `App.tsx` passes it on from `subscribeAppEvents`. When it opens, all that
 * is shown is read again, because events sent before it did are lost.
 */
export function setClaudeExtStreamReady(ready: boolean): void {
  if (ready === streamReady) return;
  streamReady = ready;
  if (!ready) return;
  set({ version: state.version + 1 });
  lookAtJobs();
  void refreshReaders("soon");
  refetchOverviews();
}

/* ── Actions and jobs ───────────────────────────────────────────────────── */

const busyKey = (scope: ExtScope, key: string): string => `${claudeExtScopeKey(scope)} ${key}`;

function addBusy(id: string, by: 1 | -1): void {
  const busy = new Map(state.busy);
  const count = (busy.get(id) ?? 0) + by;
  if (count > 0) busy.set(id, count);
  else busy.delete(id);
  set({ busy });
}

/** True from the click until the action ended, its job included: disable the control meanwhile. */
export function isClaudeExtBusy(s: ClaudeExtState, scope: ExtScope, key: string): boolean {
  return s.busy.has(busyKey(scope, key));
}

/** The job of an action that started last, for progress and for a result that came while nobody looked. */
export function claudeExtJobOf(s: ClaudeExtState, scope: ExtScope, key: string): ClaudeExtJobState | null {
  const id = claudeExtScopeKey(scope);
  let newest: ClaudeExtJobState | null = null;
  for (const job of s.jobs.values()) {
    if (job.key === key && claudeExtScopeKey(job.scope) === id && (newest === null || job.startedAt >= newest.startedAt)) newest = job;
  }
  return newest;
}

/** Forgets an ended job once its result was shown. A running one stays. */
export function dismissClaudeExtJob(id: string): void {
  if ((state.jobs.get(id)?.state ?? "running") === "running") return;
  const jobs = new Map(state.jobs);
  jobs.delete(id);
  set({ jobs });
}

/** The action is made again: how it ended before is no longer its state. */
function forgetEndedJobs(scope: ExtScope, key: string): void {
  const id = claudeExtScopeKey(scope);
  const jobs = new Map([...state.jobs].filter(([, j]) => j.state === "running" || j.key !== key || claudeExtScopeKey(j.scope) !== id));
  if (jobs.size < state.jobs.size) set({ jobs });
}

export interface ClaudeExtAction<T> {
  scope: ExtScope;
  /** Names the action and what it acts on (`"reconnect:docs"`), for `isClaudeExtBusy` and `claudeExtJobOf`. */
  key: string;
  /**
   * Calls one `api` method, at once: when the stack's other accounts are asked about (`ext-stack-replaces`), it is called again
   * with the answer, which `withClaudeExtAcceptReplace` adds to the request that call makes before its first `await`. A look
   * (`readOnly`) is given the read lane's signal: pass it to the request, so a look the lane gave up at its limit, or nobody
   * waits for any more, gives its connection back.
   */
  run: (signal?: AbortSignal) => Promise<ExtReply<T>>;
  /**
   * It only looks (details, an import preview, a check): it goes on the read lane, so it never waits behind a change, and
   * nothing is read again afterwards.
   */
  readOnly?: boolean;
  /** With `readOnly`: a look nobody waits for any more. One still waiting for the lane is dropped; one sent is let go. */
  signal?: AbortSignal;
}

/** The actions the user declined to repeat after `ext-stack-replaces`: nothing was changed, and they chose so. */
const declined = new WeakSet<object>();

/** The action ended because the user answered "Cancel" to what it would replace: nothing was changed, nothing failed. */
export function isClaudeExtDeclined(e: unknown): boolean {
  return typeof e === "object" && e !== null && declined.has(e);
}

let nextQuestion = 1;
const questionAnswers = new Map<number, (accept: boolean) => void>();

function askReplace(action: ClaudeExtAction<unknown>, replaces: StackReplacement[]): Promise<boolean> {
  const id = nextQuestion++;
  set({ replace: [...state.replace, { id, scope: action.scope, key: action.key, replaces }] });
  return new Promise<boolean>((resolve) => questionAnswers.set(id, resolve));
}

/** The user's answer to a `replace` question: `true` sends the same request again, accepting exactly that list. */
export function answerClaudeExtReplace(id: number, accept: boolean): void {
  const answer = questionAnswers.get(id);
  if (!answer) return;
  questionAnswers.delete(id);
  set({ replace: state.replace.filter((q) => q.id !== id) });
  answer(accept);
}

/** What the answer of a change says about a session that holds it; null when it says nothing of that. */
function heldBy(outcome: { result: unknown } | { error: unknown }): ClaudeExtHeldChange | null {
  if ("error" in outcome) {
    const held = outcome.error instanceof ClaudeExtApiError ? outcome.error.extra("ext-held") : null;
    return held ? (held.cacheImpact ? { impact: held.cacheImpact } : {}) : null;
  }
  const r = outcome.result;
  return typeof r === "object" && r !== null && (r as { held?: unknown }).held === true ? {} : null;
}

/** One sending of the action, and the job it answered with followed to its end. */
async function sendAction<T>(action: ClaudeExtAction<T>, accept: string | null): Promise<T> {
  const run = (signal?: AbortSignal): Promise<ExtReply<T>> =>
    accept === null ? action.run(signal) : withClaudeExtAcceptReplace(accept, () => action.run(signal));
  const reply = action.readOnly
    ? await readLane.read({ rank: "look", ...(action.signal ? { owner: action.signal } : {}), send: (signal) => run(signal) }).done
    : await actionLane.run(() => run());
  return isExtPending(reply) ? await followJob<T>(action, reply.jobId) : (reply as T);
}

/**
 * Makes one change and resolves with its result, also when the core answers with a job first. It rejects with what the request
 * or the job failed with: a `ClaudeExtApiError`, or a transit error, after which the change may have been made or not. Either
 * way everything shown is read again, and the action stays busy until the open list was read after it: a switched row is not
 * shown in its old state as if nothing were under way. It goes on when the component or the window is gone.
 *
 * When the stack's other accounts would lose something of their own, the user is asked first (`replace`), and the same request
 * is sent again with their answer; a list that changed meanwhile is asked about again. "Cancel" rejects with the core's refusal,
 * for which `isClaudeExtDeclined` is true.
 */
export async function runClaudeExtAction<T>(action: ClaudeExtAction<T>): Promise<T> {
  const id = busyKey(action.scope, action.key);
  addBusy(id, 1);
  forgetEndedJobs(action.scope, action.key);
  let outcome: { result: T } | { error: unknown } | null = null;
  try {
    let accept: string | null = null;
    for (;;) {
      try {
        outcome = { result: await sendAction(action, accept) };
        return outcome.result;
      } catch (error) {
        outcome = { error };
        const asked = error instanceof ClaudeExtApiError ? error.extra("ext-stack-replaces") : null;
        if (!asked) throw error;
        if (!(await askReplace(action as ClaudeExtAction<unknown>, asked.replaces))) {
          declined.add(error as ClaudeExtApiError);
          throw error;
        }
        accept = asked.accept;
      }
    }
  } finally {
    if (action.readOnly) addBusy(id, -1);
    else {
      const held = outcome ? heldBy(outcome) : null;
      if (held && "task" in action.scope) setHeld(action.scope.task, held);
      set({ version: state.version + 1 });
      refetchOverviews();
      // Now, not soon: a read that is under way may hold the state from before the change.
      const reread = refreshReaders("now");
      if (reread.length === 0) addBusy(id, -1);
      else void Promise.all(reread).then(() => addBusy(id, -1));
    }
  }
}

/** Running jobs. `look` asks for one now. */
const followed = new Map<string, { look(): void; stop(): void }>();

function putJob(job: ClaudeExtJobState): void {
  const jobs = new Map(state.jobs);
  // Last in the map, so the ended ones are in the order they ended and the oldest go first.
  jobs.delete(job.id);
  jobs.set(job.id, job);
  const ended = [...jobs.values()].filter((j) => j.state !== "running");
  for (const old of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_JOBS))) jobs.delete(old.id);
  set({ jobs });
}

/** The core does not know the job: it restarted, or the job ended more than ten minutes ago. */
const lostJob = (): ClaudeExtApiError => {
  const error = "Agetor lost track of this change. It may or may not have been made.";
  return new ClaudeExtApiError(error, 504, { error, code: "ext-not-confirmed" });
};

function followJob<T>(action: ClaudeExtAction<T>, jobId: string): Promise<T> {
  const job: ClaudeExtJobState = { id: jobId, scope: action.scope, key: action.key, startedAt: Date.now(), state: "running" };
  putJob(job);
  return new Promise<T>((resolve, reject) => {
    let cancel: Cancel | null = null;
    let looking: LaneRead<ExtJob> | null = null;
    let again = false;
    let wait = JOB_POLL_MS;
    const stopWaiting = (): void => {
      cancel?.();
      cancel = null;
    };

    const end = (outcome: { result: T } | { error: Error }): void => {
      followed.delete(jobId);
      putJob({ ...job, ...("error" in outcome ? { state: "failed" } : { state: "done" }), ...outcome });
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.result);
    };

    const handle = (answer: ExtJob): boolean => {
      if (answer.state === "running") return false;
      if (answer.state === "done") end({ result: answer.result as T });
      else end({ error: new ClaudeExtApiError(answer.error.error, answer.status, answer.error) });
      return true;
    };

    async function look(): Promise<void> {
      if (looking) {
        // One that still waits for the lane will see what changed.
        if (looking.isSent()) again = true;
        return;
      }
      again = false;
      stopWaiting();
      try {
        looking = readLane.read({ rank: "job", send: (signal) => api.getClaudeExtJob(action.scope, jobId, { signal }) });
        const ended = handle(await looking.done);
        if (ended || !followed.has(jobId)) return;
        wait = JOB_POLL_MS;
      } catch (e) {
        if (!followed.has(jobId)) return;
        if (e instanceof ApiError && e.status === 404) return end({ error: lostJob() });
        if (isFinal(e)) return end({ error: e as Error });
        // No answer says nothing about the job. A core that is gone for good takes the app with it; one that restarts answers 404.
        wait = Math.min(wait * 2, JOB_POLL_MAX_MS);
      } finally {
        looking = null;
        stopWaiting();
      }
      if (again) void look();
      else cancel = schedule(poll, wait);
    }

    /**
     * A look nobody asked for. A list under way is let finish, as most do in seconds, but one that takes minutes does not keep
     * the job from being seen to end. The last of its turns stays for an event, which can be the one that says the job ended.
     */
    function poll(): void {
      void look();
      cancel = schedule(() => {
        cancel = null;
        if (looking && !looking.isSent()) readLane.makeWayFor("job", 1);
      }, JOB_LOOK_PATIENCE_MS);
    }

    followed.set(jobId, {
      look: () => void look(),
      stop: () => {
        followed.delete(jobId);
        stopWaiting();
      },
    });
    cancel = schedule(poll, wait);
  });
}

/* ── Tests ──────────────────────────────────────────────────────────────── */

/** Test-only: production code must never call this. The module is one per process, so a test resets it before it starts. */
export const __forTest = {
  setApi(next: ClaudeExtStoreApi): void {
    api = next;
  },
  setSchedule(next: typeof realSchedule): void {
    schedule = next;
  },
  /** Puts state in place for a component rendered without effects. */
  seed(patch: Partial<ClaudeExtState>): void {
    set(patch);
  },
  /** What `useClaudeExtRead(scope, name, …)` starts with, for the same reason. */
  seedRead(scope: ExtScope, name: string, read: Partial<ClaudeExtReadState<unknown>>): void {
    seeds.set(readKey(scope, name), { data: null, error: null, loading: false, ...read });
  },
  reset(): void {
    for (const w of watches.values()) {
      w.abort.abort();
      w.cancelRetry?.();
    }
    watches.clear();
    for (const job of [...followed.values()]) job.stop();
    readers.clear();
    seeds.clear();
    listeners.clear();
    ({ readLane, actionLane } = makeLanes());
    streamReady = false;
    hidden = false;
    questionAnswers.clear();
    heldAt.clear();
    api = realApi;
    schedule = realSchedule;
    state = initial();
  },
};
