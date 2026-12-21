/**
 * The manager's store: lanes, overviews, the tab's reader, jobs, and the hooks over them. There is no DOM here: a hook runs, with
 * its effects, on ink's renderer, as in `dictation/store-selector.test.ts`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExtJob, ExtScope, Overview, StackReplacement } from "../../shared/claude-ext.ts";
import { ApiError, ClaudeExtApiError, api as realApi } from "./api.ts";
import { ApiTransitError } from "./net-retry.ts";
import {
  __forTest,
  answerClaudeExtReplace,
  claudeExtHeldOf,
  claudeExtJobOf,
  closeClaudeExt,
  createClaudeExtReader,
  dismissClaudeExtJob,
  finishClaudeExtIntent,
  getClaudeExtState,
  isClaudeExtBusy,
  isClaudeExtDeclined,
  openClaudeExt,
  publishClaudeExtChanged,
  runClaudeExtAction,
  selectClaudeExtTab,
  setClaudeExtStreamReady,
  setClaudeExtVisible,
  subscribeClaudeExt,
  tickClaudeExtPoll,
  useClaudeExtOverview,
  useClaudeExtRead,
  watchClaudeExtOverview,
  type ClaudeExtReader,
} from "./claude-ext-store.ts";

const TASK: ExtScope = { task: "t1" };
const overview = (patch: Partial<Overview> = {}): Overview => ({
  session: "live", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null,
  strict: null, holdOff: false, violations: [], ...patch,
});

/** A request that the test answers. */
interface Call<T> {
  arg: string;
  signal?: AbortSignal;
  resolve(value: T): void;
  reject(e: unknown): void;
}
function calls<T>() {
  const made: Call<T>[] = [];
  const send = (arg: string, signal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      made.push({ arg, ...(signal ? { signal } : {}), resolve, reject });
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  return { made, send };
}

/** Lets every promise that can settle without an answer settle: a macrotask runs after all of them. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

let overviews = calls<Overview>();
let jobs = calls<ExtJob>();
interface Timer {
  fn: () => void;
  ms: number;
}
let timers: Timer[] = [];
/** The waits before something is asked again are all shorter than the shortest limit of a read that was sent. */
const SHORTEST_LIMIT_MS = 30_000;
const waits = (): Timer[] => timers.filter((t) => t.ms < SHORTEST_LIMIT_MS);
function run(due: Timer[]): number {
  expect(due).toHaveLength(1);
  timers = timers.filter((t) => t !== due[0]);
  due[0]!.fn();
  return due[0]!.ms;
}
/** Ends the one wait there is. */
const fire = (): number => run(waits());
/** Lets the limit of the one read that is under way pass. */
const giveUp = (): number => run(timers.filter((t) => t.ms >= SHORTEST_LIMIT_MS));

beforeEach(() => {
  __forTest.reset();
  overviews = calls();
  jobs = calls();
  timers = [];
  __forTest.setApi({
    getClaudeExtOverview: (taskId, opts) => overviews.send(taskId, opts?.signal),
    getClaudeExtJob: (_scope, id, opts) => jobs.send(id, opts?.signal),
  });
  __forTest.setSchedule((fn, ms) => {
    const t = { fn, ms };
    timers.push(t);
    return () => {
      timers = timers.filter((x) => x !== t);
    };
  });
});
/** A list that waits for the lane when a test ends would be sent during the next one. */
let stops: (() => void)[] = [];
function started<T>(r: ClaudeExtReader<T>): ClaudeExtReader<T> {
  stops.push(r.start());
  return r;
}
afterEach(async () => {
  for (const stop of stops) stop();
  stops = [];
  __forTest.reset();
  await settle();
});
afterAll(() => __forTest.reset());

describe("the window", () => {
  test("open takes a slash target as it is; close, and a close when closed, tell nobody twice", () => {
    let told = 0;
    subscribeClaudeExt(() => told++);
    openClaudeExt({ scope: TASK, tab: "servers", focus: "docs", intent: "reconnect" });
    expect(getClaudeExtState().open).toEqual({ scope: TASK, tab: "servers", intent: { kind: "reconnect", focus: "docs" } });
    closeClaudeExt();
    closeClaudeExt();
    expect(getClaudeExtState().open).toBeNull();
    expect(told).toBe(2);
  });

  test("no tab opens on the servers; a focus alone is an intent that only scrolls; neither is none", () => {
    openClaudeExt({ scope: { harness: "h1" } });
    expect(getClaudeExtState().open).toEqual({ scope: { harness: "h1" }, tab: "servers", intent: null });
    openClaudeExt({ scope: TASK, tab: "plugins", focus: "a@b" });
    expect(getClaudeExtState().open?.intent).toEqual({ kind: "focus", focus: "a@b" });
    openClaudeExt({ scope: TASK, tab: "plugins", intent: "install", argument: "a@b" });
    expect(getClaudeExtState().open?.intent).toEqual({ kind: "install", argument: "a@b" });
  });

  test("opening for another scope while open replaces everything, the intent too", () => {
    openClaudeExt({ scope: TASK, tab: "servers", focus: "docs", intent: "enable" });
    openClaudeExt({ scope: { harness: "h2" }, tab: "account" });
    expect(getClaudeExtState().open).toEqual({ scope: { harness: "h2" }, tab: "account", intent: null });
  });

  test("a finished intent is cleared, a newer equal one is not; another tab drops it", () => {
    openClaudeExt({ scope: TASK, focus: "docs", intent: "reconnect" });
    const first = getClaudeExtState().open!.intent!;
    openClaudeExt({ scope: TASK, focus: "docs", intent: "reconnect" });
    const second = getClaudeExtState().open!.intent!;
    expect(second).not.toBe(first);
    finishClaudeExtIntent(first);
    expect(getClaudeExtState().open?.intent).toBe(second);
    selectClaudeExtTab("servers");
    expect(getClaudeExtState().open?.intent).toBe(second);
    finishClaudeExtIntent(second);
    expect(getClaudeExtState().open).toEqual({ scope: TASK, tab: "servers", intent: null });

    openClaudeExt({ scope: TASK, focus: "docs", intent: "reconnect" });
    selectClaudeExtTab("hooks");
    expect(getClaudeExtState().open).toEqual({ scope: TASK, tab: "hooks", intent: null });
  });

  test("a throwing listener does not keep the others from hearing", () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      let told = 0;
      subscribeClaudeExt(() => { throw new Error("boom"); });
      subscribeClaudeExt(() => told++);
      openClaudeExt({ scope: TASK });
      expect(told).toBe(1);
    } finally {
      console.warn = warn;
    }
  });
});

describe("overviews", () => {
  const EVENT = { type: "claude_ext_changed", harnessId: "h1", taskId: "t1" } as const;

  async function watched(): Promise<() => void> {
    setClaudeExtStreamReady(true);
    const stop = watchClaudeExtOverview("t1");
    await settle();
    overviews.made[0]!.resolve(overview({ quiet: 1 }));
    await settle();
    expect(getClaudeExtState().overviews.get("t1")?.quiet).toBe(1);
    return stop;
  }

  test("two watchers share one read; the last to go takes the overview with it", async () => {
    const stop = await watched();
    const stopOther = watchClaudeExtOverview("t1");
    await settle();
    expect(overviews.made).toHaveLength(1);
    stop();
    stop();
    expect(getClaudeExtState().overviews.has("t1")).toBe(true);
    stopOther();
    expect(getClaudeExtState().overviews.size).toBe(0);
  });

  test("one event is one read; a run of them during a read is one more", async () => {
    await watched();
    publishClaudeExtChanged(EVENT);
    await settle();
    expect(overviews.made).toHaveLength(2);
    publishClaudeExtChanged(EVENT);
    publishClaudeExtChanged(EVENT);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    expect(overviews.made).toHaveLength(2);
    overviews.made[1]!.resolve(overview({ quiet: 2 }));
    await settle();
    expect(overviews.made).toHaveLength(3);
    overviews.made[2]!.resolve(overview({ quiet: 3 }));
    await settle();
    expect(overviews.made).toHaveLength(3);
    expect(getClaudeExtState().overviews.get("t1")?.quiet).toBe(3);
  });

  test("another task's event reads nothing; an account's reads every watched task", async () => {
    await watched();
    watchClaudeExtOverview("t2");
    await settle();
    overviews.made[1]!.resolve(overview());
    await settle();
    publishClaudeExtChanged({ ...EVENT, taskId: "elsewhere" });
    await settle();
    expect(overviews.made).toHaveLength(2);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    overviews.made[2]!.resolve(overview());
    await settle();
    expect(overviews.made.slice(2).map((c) => c.arg)).toEqual(["t1", "t2"]);
  });

  test("the first read does not wait for the stream, a refetch does, and its return reads again", async () => {
    watchClaudeExtOverview("t1");
    await settle();
    expect(overviews.made).toHaveLength(1);
    overviews.made[0]!.resolve(overview());
    await settle();
    publishClaudeExtChanged(EVENT);
    await settle();
    expect(overviews.made).toHaveLength(1);
    setClaudeExtStreamReady(true);
    await settle();
    expect(overviews.made).toHaveLength(2);
    overviews.made[1]!.resolve(overview());
    await settle();
    // Told twice that it is up: nothing was missed in between.
    setClaudeExtStreamReady(true);
    await settle();
    expect(overviews.made).toHaveLength(2);
    setClaudeExtStreamReady(false);
    setClaudeExtStreamReady(true);
    await settle();
    expect(overviews.made).toHaveLength(3);
  });

  test("an equal answer is the same object", async () => {
    await watched();
    const before = getClaudeExtState().overviews;
    publishClaudeExtChanged(EVENT);
    await settle();
    overviews.made[1]!.resolve(overview({ quiet: 1 }));
    await settle();
    expect(getClaudeExtState().overviews).toBe(before);
  });

  test("a failed read keeps the last answer and is tried again; a gone task loses it and is not", async () => {
    await watched();
    publishClaudeExtChanged(EVENT);
    await settle();
    overviews.made[1]!.reject(new ApiError("database restarting", 503, null));
    await settle();
    expect(getClaudeExtState().overviews.get("t1")?.quiet).toBe(1);
    fire();
    await settle();
    expect(overviews.made).toHaveLength(3);
    overviews.made[2]!.reject(new ApiError("no such task", 404, null));
    await settle();
    expect(getClaudeExtState().overviews.size).toBe(0);
    expect(timers).toHaveLength(0);
  });

  test("an event that came while a read failed, with the stream down at the retry, is not lost", async () => {
    await watched();
    publishClaudeExtChanged(EVENT);
    await settle();
    overviews.made[1]!.reject(new ApiTransitError("dropped"));
    await settle();
    setClaudeExtStreamReady(false);
    fire();
    await settle();
    expect(overviews.made).toHaveLength(2);
    setClaudeExtStreamReady(true);
    await settle();
    expect(overviews.made).toHaveLength(3);
    publishClaudeExtChanged(EVENT);
    overviews.made[2]!.resolve(overview({ quiet: 7 }));
    await settle();
    expect(overviews.made).toHaveLength(4);
  });

  test("an answer for a task nobody looks at any more is dropped, and its request given up", async () => {
    const stop = watchClaudeExtOverview("t1");
    await settle();
    stop();
    expect(overviews.made[0]!.signal!.aborted).toBe(true);
    await settle();
    expect(getClaudeExtState().overviews.size).toBe(0);
    // The lane is free again.
    watchClaudeExtOverview("t2");
    await settle();
    expect(overviews.made.map((c) => c.arg)).toEqual(["t1", "t2"]);
  });
});

describe("version", () => {
  test("goes up once per event and once when the stream comes", () => {
    setClaudeExtStreamReady(true);
    const v = getClaudeExtState().version;
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    expect(getClaudeExtState().version).toBe(v + 1);
    setClaudeExtStreamReady(false);
    expect(getClaudeExtState().version).toBe(v + 1);
    setClaudeExtStreamReady(true);
    expect(getClaudeExtState().version).toBe(v + 2);
  });

  test("goes up when a change made here ends, well or not, and not for a look", async () => {
    const v = getClaudeExtState().version;
    await runClaudeExtAction({ scope: TASK, key: "a", run: async () => ({ ok: true }) });
    expect(getClaudeExtState().version).toBe(v + 1);
    await runClaudeExtAction({ scope: TASK, key: "a", run: () => Promise.reject(new ApiTransitError("dropped")) }).catch(() => {});
    expect(getClaudeExtState().version).toBe(v + 2);
    await runClaudeExtAction({ scope: TASK, key: "a", readOnly: true, run: async () => 1 });
    expect(getClaudeExtState().version).toBe(v + 2);
  });
});

describe("the reader of a tab", () => {
  function reader() {
    const reads = calls<{ n: number }>();
    const r = createClaudeExtReader((signal) => reads.send("read", signal));
    const stop = r.start();
    stops.push(stop);
    return { reads, r, stop };
  }

  test("loading, data, then an error beside the last data, then well again", async () => {
    const { reads, r } = reader();
    expect(r.get()).toEqual({ data: null, error: null, loading: true });
    await settle();
    reads.made[0]!.resolve({ n: 1 });
    await settle();
    expect(r.get()).toEqual({ data: { n: 1 }, error: null, loading: false });
    const again = r.reload();
    await settle();
    const refused = new ClaudeExtApiError("no answer", 504, { error: "no answer", code: "ext-not-confirmed" });
    reads.made[1]!.reject(refused);
    await again;
    expect(r.get()).toEqual({ data: { n: 1 }, error: refused, loading: false });
    void r.reload();
    await settle();
    reads.made[2]!.resolve({ n: 1 });
    await settle();
    expect(r.get().error).toBeNull();
  });

  test("an equal answer tells nobody and keeps the object", async () => {
    const { reads, r } = reader();
    await settle();
    reads.made[0]!.resolve({ n: 1 });
    await settle();
    const before = r.get();
    let told = 0;
    r.subscribe(() => told++);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    reads.made[1]!.resolve({ n: 1 });
    await settle();
    expect(r.get()).toBe(before);
    expect(told).toBe(0);
  });

  test("events during a read let it finish and make one more", async () => {
    const { reads, r } = reader();
    await settle();
    for (let i = 0; i < 3; i++) publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    expect(reads.made).toHaveLength(1);
    expect(reads.made[0]!.signal!.aborted).toBe(false);
    reads.made[0]!.resolve({ n: 1 });
    await settle();
    expect(r.get().data).toEqual({ n: 1 });
    expect(reads.made).toHaveLength(2);
    reads.made[1]!.resolve({ n: 2 });
    await settle();
    expect(reads.made).toHaveLength(2);
  });

  test("a read under way when a change ends is dropped: it may show the state from before", async () => {
    const { reads, r } = reader();
    await settle();
    await runClaudeExtAction({ scope: TASK, key: "toggle", run: async () => ({ ok: true }) });
    await settle();
    expect(reads.made[0]!.signal!.aborted).toBe(true);
    reads.made[0]!.resolve({ n: 1 });
    await settle();
    expect(r.get().data).toBeNull();
    reads.made[1]!.resolve({ n: 2 });
    await settle();
    expect(r.get()).toEqual({ data: { n: 2 }, error: null, loading: false });
  });

  test("stopped: the request is given up, its answer shows nothing, and nothing reads again until it starts again", async () => {
    const { reads, r, stop } = reader();
    await settle();
    stop();
    expect(reads.made[0]!.signal!.aborted).toBe(true);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await r.reload();
    await settle();
    expect(reads.made).toHaveLength(1);
    expect(r.get().loading).toBe(true);
    started(r);
    await settle();
    expect(reads.made).toHaveLength(2);
  });
});

describe("lanes", () => {
  /** A reader of the open tab, its requests, and its first answer given. */
  async function openTab() {
    const reads = calls<number>();
    const r = started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(0);
    await settle();
    return { reads, r };
  }
  const EVENT = { type: "claude_ext_changed", harnessId: "h1", taskId: "t1" } as const;
  const install = () => void runClaudeExtAction({ scope: TASK, key: "install", run: async () => ({ pending: true, jobId: "j1" }) }).catch(() => {});

  test("one read at a time, a look at a job first, then the open list, then an overview", async () => {
    const { reads, r } = await openTab();
    install();
    await settle();
    void r.reload();
    await settle();
    watchClaudeExtOverview("t1");
    fire();
    // The list that is under way is let finish: no event asked for the look.
    await settle();
    expect([reads.made.length, jobs.made.length, overviews.made.length]).toEqual([2, 0, 0]);
    expect(reads.made[1]!.signal!.aborted).toBe(false);
    publishClaudeExtChanged({ ...EVENT, taskId: "elsewhere" });
    await settle();
    expect([reads.made.length, jobs.made.length, overviews.made.length]).toEqual([2, 1, 0]);
    jobs.made[0]!.resolve({ state: "running" });
    await settle();
    expect([reads.made.length, jobs.made.length, overviews.made.length]).toEqual([3, 1, 0]);
    reads.made[2]!.resolve(1);
    await settle();
    expect(overviews.made).toHaveLength(1);
  });

  test("an event's look puts a list back that was sent: it is sent again, and shows the second answer only", async () => {
    const { reads, r } = await openTab();
    install();
    await settle();
    const ended = r.reload();
    await settle();
    publishClaudeExtChanged(EVENT);
    expect(reads.made[1]!.signal!.aborted).toBe(true);
    await settle();
    expect(jobs.made).toHaveLength(1);
    jobs.made[0]!.resolve({ state: "running" });
    await settle();
    // Sent after the event, so the event asks for no read of its own.
    expect(reads.made).toHaveLength(3);
    reads.made[2]!.resolve(5);
    await ended;
    expect(r.get()).toEqual({ data: 5, error: null, loading: false });
    await settle();
    expect(reads.made).toHaveLength(3);
  });

  test("a list gives way three times and then runs to its end, whatever happens", async () => {
    const { reads, r } = await openTab();
    install();
    await settle();
    void r.reload();
    await settle();
    for (let i = 0; i < 3; i++) {
      publishClaudeExtChanged(EVENT);
      await settle();
      jobs.made[i]!.resolve({ state: "running" });
      await settle();
    }
    expect(reads.made.slice(1).map((c) => c.signal!.aborted)).toEqual([true, true, true, false]);
    publishClaudeExtChanged(EVENT);
    publishClaudeExtChanged(EVENT);
    await settle();
    expect(reads.made[4]!.signal!.aborted).toBe(false);
    expect(jobs.made).toHaveLength(3);
    reads.made[4]!.resolve(4);
    await settle();
    expect(r.get().data).toBe(4);
    expect(jobs.made).toHaveLength(4);
  });

  test("a poll's look does not wait behind a slow list for ever: it lets it run a while, then goes first, and leaves an event a turn", async () => {
    const { reads, r } = await openTab();
    install();
    await settle();
    void r.reload();
    await settle();
    for (let i = 0; i < 2; i++) {
      expect(fire()).toBe(2_000);
      await settle();
      // The list may be about to end.
      expect([reads.made[1 + i]!.signal!.aborted, jobs.made.length]).toEqual([false, i]);
      expect(fire()).toBe(10_000);
      await settle();
      expect([reads.made[1 + i]!.signal!.aborted, jobs.made.length]).toEqual([true, i + 1]);
      jobs.made[i]!.resolve({ state: "running" });
      await settle();
      expect(reads.made).toHaveLength(3 + i);
    }
    // A third poll takes no more of its turns, so the event that says the job ended still can.
    fire();
    await settle();
    fire();
    await settle();
    expect([reads.made[3]!.signal!.aborted, jobs.made.length]).toEqual([false, 2]);
    publishClaudeExtChanged(EVENT);
    await settle();
    expect([reads.made[3]!.signal!.aborted, jobs.made.length]).toEqual([true, 3]);
    jobs.made[2]!.resolve({ state: "running" });
    await settle();
    reads.made[4]!.resolve(9);
    await settle();
    expect(r.get().data).toBe(9);
  });

  test("looks use up none of a list's turns: with two jobs it gives way to three events, and every look goes before it", async () => {
    const { reads, r } = await openTab();
    install();
    void runClaudeExtAction({ scope: TASK, key: "update", run: async () => ({ pending: true, jobId: "j2" }) }).catch(() => {});
    await settle();
    void r.reload();
    await settle();
    for (let i = 0; i < 3; i++) {
      publishClaudeExtChanged(EVENT);
      await settle();
      for (const at of [2 * i, 2 * i + 1]) {
        jobs.made[at]!.resolve({ state: "running" });
        await settle();
      }
    }
    expect(jobs.made).toHaveLength(6);
    expect(reads.made.slice(1).map((c) => c.signal!.aborted)).toEqual([true, true, true, false]);
  });

  test("a reader that stops while its read waits sends nothing", async () => {
    const { reads } = await openTab();
    watchClaudeExtOverview("t1");
    await settle();
    const other = calls<number>();
    const reader = createClaudeExtReader((signal) => other.send("other", signal));
    install();
    await settle();
    publishClaudeExtChanged({ ...EVENT, taskId: "elsewhere" });
    await settle();
    // The look is under way, so this one waits.
    const stop = reader.start();
    await settle();
    expect([jobs.made.length, other.made.length]).toEqual([1, 0]);
    stop();
    jobs.made[0]!.resolve({ state: "running" });
    await settle();
    // Let the lane run empty: it never comes to the one that left.
    reads.made[1]!.resolve(1);
    await settle();
    overviews.made.at(-1)!.resolve(overview());
    await settle();
    expect(other.made).toEqual([]);
  });

  test("the first read of a tab puts an overview back; a poll's read waits for it", async () => {
    watchClaudeExtOverview("t1");
    await settle();
    expect(overviews.made).toHaveLength(1);
    const { reads } = await openTab();
    expect(overviews.made[0]!.signal!.aborted).toBe(true);
    expect(reads.made).toHaveLength(1);
    expect(overviews.made).toHaveLength(2);
    publishClaudeExtChanged({ ...EVENT, taskId: "elsewhere" });
    await settle();
    expect(overviews.made[1]!.signal!.aborted).toBe(false);
    expect(reads.made).toHaveLength(1);
    overviews.made[1]!.resolve(overview({ quiet: 2 }));
    await settle();
    expect(getClaudeExtState().overviews.get("t1")?.quiet).toBe(2);
    expect(reads.made).toHaveLength(2);
  });

  test("an overview that waits is next after three lists went first", async () => {
    const { reads, r } = await openTab();
    void r.reload();
    await settle();
    watchClaudeExtOverview("t1");
    for (let i = 1; i <= 4; i++) {
      expect(overviews.made).toHaveLength(0);
      // An event during each read asks for one more list.
      publishClaudeExtChanged({ ...EVENT, taskId: "elsewhere" });
      reads.made[i]!.resolve(i);
      await settle();
    }
    expect(overviews.made).toHaveLength(1);
    expect(reads.made).toHaveLength(5);
  });

  test("a read that hangs is given up after its limit: the user is told, and the next one goes", async () => {
    const { reads, r } = await openTab();
    void r.reload();
    await settle();
    watchClaudeExtOverview("t1");
    expect(giveUp()).toBe(300_000);
    expect(reads.made[1]!.signal!.aborted).toBe(true);
    await settle();
    expect(r.get().data).toBe(0);
    expect(r.get().error).toBeInstanceOf(ApiTransitError);
    expect(overviews.made).toHaveLength(1);

    expect(giveUp()).toBe(60_000);
    await settle();
    expect(fire()).toBe(5_000);
    await settle();
    expect(overviews.made).toHaveLength(2);
    overviews.made[1]!.resolve(overview());
    await settle();
    expect(timers).toHaveLength(0);

    install();
    await settle();
    fire();
    await settle();
    expect(giveUp()).toBe(30_000);
    await settle();
    expect(getClaudeExtState().jobs.get("j1")?.state).toBe("running");
    expect(fire()).toBe(4_000);
  });

  test("the lane goes on when a request that was given up never ends", async () => {
    const r = createClaudeExtReader(() => new Promise<number>(() => {}));
    const stop = r.start();
    await settle();
    stop();
    watchClaudeExtOverview("t1");
    await settle();
    expect(overviews.made).toHaveLength(1);
  });

  test("one action at a time, in order, beside a read; a refused one does not stop the next", async () => {
    watchClaudeExtOverview("t1");
    const sent = calls<number>();
    const act = (key: string) => runClaudeExtAction({ scope: TASK, key, run: () => sent.send(key) });
    const first = act("a").catch((e: unknown) => e);
    const second = act("b");
    await settle();
    expect(overviews.made).toHaveLength(1);
    expect(sent.made.map((c) => c.arg)).toEqual(["a"]);
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "b")).toBe(true);
    const refused = new ApiError("no", 409, null);
    sent.made[0]!.reject(refused);
    expect(await first).toBe(refused);
    await settle();
    expect(sent.made.map((c) => c.arg)).toEqual(["a", "b"]);
    sent.made[1]!.resolve(2);
    expect(await second).toBe(2);
    expect(getClaudeExtState().busy.size).toBe(0);
  });

  test("busy is per scope, and lasts until the last action with that key ended", async () => {
    const sent = calls<number>();
    const run = () => sent.send("x");
    const both = [runClaudeExtAction({ scope: TASK, key: "k", run }), runClaudeExtAction({ scope: TASK, key: "k", run })];
    expect(isClaudeExtBusy(getClaudeExtState(), { harness: "t1" }, "k")).toBe(false);
    await settle();
    sent.made[0]!.resolve(1);
    await both[0];
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "k")).toBe(true);
    await settle();
    sent.made[1]!.resolve(1);
    await both[1];
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "k")).toBe(false);
  });

  test("a tick reads the open tab, and is skipped when closed or while a read or an action is in flight", async () => {
    const reads = calls<number>();
    started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(1);
    await settle();
    expect(tickClaudeExtPoll()).toBe(false);
    openClaudeExt({ scope: TASK });
    expect(tickClaudeExtPoll()).toBe(true);
    expect(tickClaudeExtPoll()).toBe(false);
    await settle();
    expect(reads.made).toHaveLength(2);
    reads.made[1]!.resolve(1);
    await settle();
    const sent = calls<number>();
    const action = runClaudeExtAction({ scope: TASK, key: "a", readOnly: true, run: () => sent.send("a") });
    expect(tickClaudeExtPoll()).toBe(false);
    await settle();
    sent.made[0]!.resolve(1);
    await action;
    await settle();
    expect(tickClaudeExtPoll()).toBe(true);
  });
});

describe("jobs", () => {
  const start = (key = "install:a@b", id = "j1") => {
    const ended = runClaudeExtAction<{ id: string }>({ scope: TASK, key, run: async () => ({ pending: true, jobId: id }) });
    const outcome = ended.then((v) => ({ v }), (e: unknown) => ({ e }));
    return outcome;
  };

  test("a pending answer frees the action lane, is busy and listed until the job ends, and resolves with its result", async () => {
    const outcome = start();
    await settle();
    expect(getClaudeExtState().jobs.get("j1")).toMatchObject({ key: "install:a@b", scope: TASK, state: "running" });
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "install:a@b")).toBe(true);
    expect(await runClaudeExtAction({ scope: TASK, key: "other", run: async () => 5 })).toBe(5);

    expect(fire()).toBe(2_000);
    await settle();
    jobs.made[0]!.resolve({ state: "running" });
    await settle();
    expect(fire()).toBe(2_000);
    await settle();
    jobs.made[1]!.resolve({ state: "done", result: { id: "a@b" } });
    expect(await outcome).toEqual({ v: { id: "a@b" } });
    expect(getClaudeExtState().jobs.get("j1")).toMatchObject({ state: "done", result: { id: "a@b" } });
    expect(getClaudeExtState().busy.size).toBe(0);
    expect(timers).toHaveLength(0);
  });

  test("an event looks at once, and at most one look is under way", async () => {
    const outcome = start();
    await settle();
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    // This one comes before the look was sent, which will see it.
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    expect(jobs.made).toHaveLength(1);
    // The last event may be the one that says it ended.
    jobs.made[0]!.resolve({ state: "running" });
    await settle();
    expect(jobs.made).toHaveLength(2);
    jobs.made[1]!.resolve({ state: "done", result: null });
    expect(await outcome).toEqual({ v: null as never });
  });

  test("a failed job rejects with the error the route would have answered", async () => {
    const outcome = start();
    await settle();
    fire();
    await settle();
    jobs.made[0]!.resolve({ state: "failed", status: 409, error: { error: "Confirm it", code: "ext-confirm-command", command: "make", hash: "h" } });
    const { e } = (await outcome) as { e: ClaudeExtApiError };
    expect(e).toBeInstanceOf(ClaudeExtApiError);
    expect([e.message, e.status, e.code, e.extra("ext-confirm-command")?.hash]).toEqual(["Confirm it", 409, "ext-confirm-command", "h"]);
    expect(getClaudeExtState().jobs.get("j1")).toMatchObject({ state: "failed", error: e });
  });

  test("the same action made again forgets how it ended before, and nothing else", async () => {
    const failed = start();
    const other = start("install:c@d", "other");
    await settle();
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    jobs.made[0]!.resolve({ state: "failed", status: 502, error: { error: "no network", code: "ext-claude-failed" } });
    await settle();
    jobs.made[1]!.resolve({ state: "done", result: 1 });
    await Promise.all([failed, other]);
    expect(claudeExtJobOf(getClaudeExtState(), TASK, "install:a@b")?.state).toBe("failed");

    const sent = calls<{ ok: true }>();
    const retry = runClaudeExtAction({ scope: TASK, key: "install:a@b", run: () => sent.send("retry") });
    expect(claudeExtJobOf(getClaudeExtState(), TASK, "install:a@b")).toBeNull();
    expect(claudeExtJobOf(getClaudeExtState(), TASK, "install:c@d")?.state).toBe("done");
    await settle();
    sent.made[0]!.resolve({ ok: true });
    await retry;
    expect(claudeExtJobOf(getClaudeExtState(), TASK, "install:a@b")).toBeNull();
  });

  test("no answer keeps following, less often; a job the core does not know may have been done or not", async () => {
    const outcome = start();
    await settle();
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      waits.push(fire());
      await settle();
      jobs.made[i]!.reject(i === 1 ? new ApiError("restarting", 503, null) : new ApiTransitError("dropped"));
      await settle();
      expect(getClaudeExtState().jobs.get("j1")?.state).toBe("running");
    }
    expect(waits).toEqual([2_000, 4_000, 8_000, 10_000]);
    fire();
    await settle();
    jobs.made[4]!.reject(new ApiError("not found", 404, null));
    const { e } = (await outcome) as { e: ClaudeExtApiError };
    expect(e.code).toBe("ext-not-confirmed");
  });

  test("a finished job is dismissed, a running one is not; ended ones are capped in the order they ended", async () => {
    const first = start("long", "long");
    await settle();
    for (let i = 0; i < 21; i++) {
      void start("k", `j${i}`);
      await settle();
    }
    dismissClaudeExtJob("long");
    expect(getClaudeExtState().jobs.size).toBe(22);
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await settle();
    expect(jobs.made[0]!.arg).toBe("long");
    jobs.made[0]!.resolve({ state: "running" });
    for (let i = 1; i <= 21; i++) {
      await settle();
      jobs.made[i]!.resolve({ state: "done", result: i });
    }
    await settle();
    expect(getClaudeExtState().jobs.size).toBe(21);
    expect(getClaudeExtState().jobs.has("j0")).toBe(false);
    fire();
    await settle();
    jobs.made[22]!.resolve({ state: "done", result: "late" });
    expect(await first).toEqual({ v: "late" as never });
    expect(getClaudeExtState().jobs.has("long")).toBe(true);
    expect(claudeExtJobOf(getClaudeExtState(), TASK, "k")?.id).toBe("j20");
    expect(claudeExtJobOf(getClaudeExtState(), { harness: "t1" }, "k")).toBeNull();
    dismissClaudeExtJob("long");
    expect(getClaudeExtState().jobs.has("long")).toBe(false);
  });
});

test("the hooks read seeded state in a static render", () => {
  __forTest.seed({ overviews: new Map([["t1", overview({ quiet: 4 })]]) });
  __forTest.seedRead(TASK, "servers", { data: ["docs"] });
  function Probe() {
    const o = useClaudeExtOverview("t1");
    const none = useClaudeExtOverview(null);
    const list = useClaudeExtRead(TASK, "servers", async () => ["never"]);
    const other = useClaudeExtRead({ harness: "t1" }, "servers", async () => ["never"]);
    return createElement("p", null, `${o?.quiet} ${none} ${list.data?.join()} ${other.loading}`);
  }
  expect(renderToStaticMarkup(createElement(Probe))).toBe("<p>4 null docs true</p>");
});

describe("the hooks, mounted", () => {
  /** React runs effects and renders on its own clock: waits for what it must lead to. */
  async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(done()).toBe(true);
  }

  test("useClaudeExtOverview watches its task while mounted, and the new one after a switch", async () => {
    const Probe = ({ task }: { task: string | null }) => createElement(Text, null, `quiet:${useClaudeExtOverview(task)?.quiet ?? "none"}`);
    const app = render(createElement(Probe, { task: "t1" }));
    await until(() => overviews.made.length === 1);
    overviews.made[0]!.resolve(overview({ quiet: 4 }));
    await until(() => app.lastFrame() === "quiet:4");
    app.rerender(createElement(Probe, { task: "t2" }));
    await until(() => overviews.made.length === 2);
    expect(overviews.made.map((c) => c.arg)).toEqual(["t1", "t2"]);
    expect([...getClaudeExtState().overviews.keys()]).toEqual([]);
    overviews.made[1]!.resolve(overview({ quiet: 5 }));
    await until(() => app.lastFrame() === "quiet:5");
    app.rerender(createElement(Probe, { task: null }));
    await until(() => getClaudeExtState().overviews.size === 0);
    await until(() => app.lastFrame() === "quiet:none");
    app.unmount();
  });

  test("useClaudeExtRead reads on mount, again on an event, starts over for another scope, and gives up on unmount", async () => {
    const reads = calls<string>();
    const read = (scope: ExtScope, opts: { signal: AbortSignal }) => reads.send(JSON.stringify(scope), opts.signal);
    const Probe = ({ scope }: { scope: ExtScope }) => {
      const list = useClaudeExtRead(scope, "servers", read);
      return createElement(Text, null, `${list.loading ? "loading" : "shown"}:${list.data ?? ""}`);
    };
    const app = render(createElement(Probe, { scope: TASK }));
    await until(() => reads.made.length === 1);
    expect(app.lastFrame()).toBe("loading:");
    reads.made[0]!.resolve("a");
    await until(() => app.lastFrame() === "shown:a");
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1" });
    await until(() => reads.made.length === 2);
    // An equal scope in a new object is the same list.
    app.rerender(createElement(Probe, { scope: { task: "t1" } }));
    app.rerender(createElement(Probe, { scope: { harness: "h1" } }));
    await until(() => reads.made.length === 3);
    expect(reads.made.map((c) => c.arg)).toEqual(['{"task":"t1"}', '{"task":"t1"}', '{"harness":"h1"}']);
    expect(reads.made[1]!.signal!.aborted).toBe(true);
    expect(app.lastFrame()).toBe("loading:");
    expect(reads.made[2]!.signal!.aborted).toBe(false);
    app.unmount();
    await until(() => reads.made[2]!.signal!.aborted);
  });
});

describe("what a change on a stack would replace", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  /** The `/claude-ext` requests sent through the real `api`, answered in order by `answers`. */
  function core(answers: (() => Response)[]): { method: string; path: string; query: Record<string, string> }[] {
    const sent: { method: string; path: string; query: Record<string, string> }[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/health") return new Response("{}");
      sent.push({ method: init?.method ?? "GET", path: url.pathname, query: Object.fromEntries(url.searchParams) });
      return answers.shift()!();
    }) as unknown as typeof fetch;
    return sent;
  }
  const B: StackReplacement[] = [
    { harnessId: "h2", label: "Account B", kind: "rule", text: "Bash(rm:*)" },
    { harnessId: "h2", label: "Account B", kind: "hook", text: "Stop: notify" },
  ];
  const refusal = (replaces: StackReplacement[], accept: string) => () =>
    Response.json({ error: "This also changes the other accounts.", code: "ext-stack-replaces", replaces, accept }, { status: 409 });
  const DONE = { ok: true as const, errorCount: 0, waiting: 0, held: false };
  const ok = () => Response.json(DONE);
  const reload = () => runClaudeExtAction({ scope: TASK, key: "reload", run: () => realApi.reloadClaudeExt(TASK) });

  test("is asked once; Replace sends the same request again with the answer, and nothing else does", async () => {
    const sent = core([refusal(B, "A1"), ok]);
    const done = reload();
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.query.acceptReplace).toBeUndefined();
    const [question] = getClaudeExtState().replace;
    expect(question).toMatchObject({ scope: TASK, key: "reload", replaces: B });
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "reload")).toBe(true);
    answerClaudeExtReplace(question!.id, true);
    expect(await done).toEqual(DONE);
    expect(sent.map((r) => [r.method, r.path, r.query.acceptReplace])).toEqual([
      ["POST", "/claude-ext/reload", undefined],
      ["POST", "/claude-ext/reload", "A1"],
    ]);
    expect(getClaudeExtState().replace).toEqual([]);
    // An answer given twice does nothing.
    answerClaudeExtReplace(question!.id, true);
    await settle();
    expect(sent).toHaveLength(2);
  });

  test("a list that changed before the answer arrived is asked about again", async () => {
    const C = [...B, { harnessId: "h3", label: "Account C", kind: "setting", text: "model" } as const];
    const sent = core([refusal(B, "A1"), refusal(C, "A2"), ok]);
    const done = reload();
    await settle();
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, true);
    await settle();
    await settle();
    expect(getClaudeExtState().replace.map((q) => q.replaces)).toEqual([C]);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, true);
    expect(await done).toEqual(DONE);
    expect(sent.map((r) => r.query.acceptReplace)).toEqual([undefined, "A1", "A2"]);
  });

  test("Cancel sends nothing more and ends the action as declined; another refusal is not declined", async () => {
    const sent = core([refusal(B, "A1"), () => Response.json({ error: "no", code: "ext-busy" }, { status: 409 })]);
    const first = reload().catch((e: unknown) => e);
    await settle();
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    const declined = await first;
    expect(declined).toBeInstanceOf(ClaudeExtApiError);
    expect(isClaudeExtDeclined(declined)).toBe(true);
    expect(sent).toHaveLength(1);
    expect(getClaudeExtState().replace).toEqual([]);
    const other = await reload().catch((e: unknown) => e);
    expect((other as ClaudeExtApiError).code).toBe("ext-busy");
    expect(isClaudeExtDeclined(other)).toBe(false);
  });

  test("a job that ends with the question is asked about the same way, and the change is sent again", async () => {
    const sent = core([() => Response.json({ pending: true, jobId: "j1" }), ok]);
    const done = reload();
    await settle();
    expect(fire()).toBe(2_000);
    await settle();
    jobs.made[0]!.resolve({ state: "failed", status: 409, error: { error: "This also changes the other accounts.", code: "ext-stack-replaces", replaces: B, accept: "J1" } });
    await settle();
    expect(getClaudeExtState().replace.map((q) => q.replaces)).toEqual([B]);
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, true);
    expect(await done).toEqual(DONE);
    expect(sent.map((r) => r.query.acceptReplace)).toEqual([undefined, "J1"]);
  });
});

describe("while the app cannot be seen", () => {
  test("the poll reads nothing, and the open tab is read once, at once, when it can be seen again", async () => {
    const reads = calls<number>();
    started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(1);
    await settle();
    openClaudeExt({ scope: TASK });
    setClaudeExtVisible(false);
    expect(tickClaudeExtPoll()).toBe(false);
    await settle();
    expect(reads.made).toHaveLength(1);
    setClaudeExtVisible(true);
    setClaudeExtVisible(true);
    await settle();
    expect(reads.made).toHaveLength(2);
  });

  test("seen again with the window closed reads nothing", async () => {
    const reads = calls<number>();
    started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(1);
    setClaudeExtVisible(false);
    setClaudeExtVisible(true);
    await settle();
    expect(reads.made).toHaveLength(1);
  });
});

describe("a look beside a change", () => {
  test("does not wait for the change, and the change is still first come, first served", async () => {
    const changes = calls<number>();
    const change = runClaudeExtAction({ scope: TASK, key: "edit", run: () => changes.send("edit") });
    await settle();
    expect(changes.made).toHaveLength(1);
    let looked = null as number | null;
    void runClaudeExtAction({ scope: TASK, key: "details", readOnly: true, run: async () => 7 }).then((v) => { looked = v; });
    await settle();
    expect(looked).toBe(7);
    changes.made[0]!.resolve(1);
    expect(await change).toBe(1);
  });

  test("one nobody waits for any more is dropped before it is sent", async () => {
    const lists = calls<number>();
    started(createClaudeExtReader((signal) => lists.send("list", signal)));
    await settle();
    const gone = new AbortController();
    let sent = false;
    const look = runClaudeExtAction({ scope: TASK, key: "details", readOnly: true, signal: gone.signal, run: async () => { sent = true; return 1; } }).catch((e: unknown) => e);
    gone.abort();
    lists.made[0]!.resolve(0);
    await look;
    await settle();
    expect(sent).toBe(false);
  });
});

describe("a long look under way (a Git preview, a stack's Check)", () => {
  /** The open tab, read once; a look sent and left running; what each request was sent with. */
  async function lookRunning() {
    const reads = calls<number>();
    const r = started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(1);
    await settle();
    const looks = calls<number>();
    const look = runClaudeExtAction({ scope: TASK, key: "preview", readOnly: true, run: (signal) => looks.send("look", signal) }).catch((e: unknown) => e);
    await settle();
    expect(looks.made).toHaveLength(1);
    return { reads, r, looks, look };
  }

  test("a switched row is busy until the open list was read again, not until the look ends", async () => {
    const { reads, r, looks } = await lookRunning();
    await runClaudeExtAction({ scope: TASK, key: "switch", run: async () => ({ ok: true }) });
    await settle();
    // The list is read beside the look, on the action lane's connection, which the change has given back.
    expect(reads.made).toHaveLength(2);
    reads.made[1]!.resolve(2);
    await settle();
    expect(r.get().data).toBe(2);
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "switch")).toBe(false);
    expect(looks.made[0]!.signal!.aborted).toBe(false);
  });

  test("a job's end is seen at the next look at it, not when the look ends", async () => {
    const { looks } = await lookRunning();
    const ended = runClaudeExtAction<{ id: string }>({ scope: TASK, key: "install", run: async () => ({ pending: true, jobId: "j1" }) });
    await settle();
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1", taskId: "t1" });
    await settle();
    expect(jobs.made).toHaveLength(1);
    jobs.made[0]!.resolve({ state: "done", result: { id: "a@b" } });
    expect(await ended).toEqual({ id: "a@b" });
    expect(looks.made[0]!.signal!.aborted).toBe(false);
  });

  test("a change that comes while a read is beside the look takes its connection back: the read is sent again after it", async () => {
    const { reads, looks } = await lookRunning();
    void reads;
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1", taskId: "t1" });
    await settle();
    expect(reads.made).toHaveLength(2);
    const changes = calls<number>();
    const change = runClaudeExtAction({ scope: TASK, key: "edit", run: () => changes.send("edit") });
    // Never more than two requests at once: the look, and the change.
    expect(reads.made[1]!.signal!.aborted).toBe(true);
    await settle();
    expect(changes.made).toHaveLength(1);
    expect(reads.made).toHaveLength(2);
    changes.made[0]!.resolve(1);
    expect(await change).toBe(1);
    await settle();
    // The list put back, and the one the change asks for, are one read, beside the look again.
    expect(reads.made).toHaveLength(3);
    expect(looks.made[0]!.signal!.aborted).toBe(false);
  });

  test("a second look waits for the first: two looks are never under way", async () => {
    const { looks } = await lookRunning();
    const second = calls<number>();
    void runClaudeExtAction({ scope: TASK, key: "check", readOnly: true, run: (signal) => second.send("check", signal) }).catch(() => {});
    await settle();
    expect(second.made).toHaveLength(0);
    looks.made[0]!.resolve(1);
    await settle();
    expect(second.made).toHaveLength(1);
  });

  test("one given up at its limit has its request ended, not left open beside the next", async () => {
    const { looks, look } = await lookRunning();
    expect(giveUp()).toBe(300_000);
    expect(looks.made[0]!.signal?.aborted).toBe(true);
    expect(await look).toBeInstanceOf(ApiTransitError);
  });

  test("one sent that nobody waits for any more has its request ended", async () => {
    const gone = new AbortController();
    const looks = calls<number>();
    const looked = runClaudeExtAction({ scope: TASK, key: "details", readOnly: true, signal: gone.signal, run: (signal) => looks.send("details", signal) }).catch((e: unknown) => e);
    await settle();
    expect(looks.made).toHaveLength(1);
    gone.abort();
    expect(looks.made[0]!.signal?.aborted).toBe(true);
    await looked;
  });

  test("one waiting behind another that nobody waits for any more is never sent", async () => {
    await lookRunning();
    const gone = new AbortController();
    const mine = calls<number>();
    const looked = runClaudeExtAction({ scope: TASK, key: "details", readOnly: true, signal: gone.signal, run: (signal) => mine.send("details", signal) }).catch((e: unknown) => e);
    await settle();
    // Behind the first look.
    expect(mine.made).toHaveLength(0);
    gone.abort();
    await looked;
    await settle();
    expect(mine.made).toHaveLength(0);
  });
});

describe("after a change", () => {
  test("it stays busy until the open list was read again, and the read that was under way is not what shows", async () => {
    const reads = calls<number>();
    const r = started(createClaudeExtReader((signal) => reads.send("read", signal)));
    await settle();
    reads.made[0]!.resolve(1);
    await settle();
    await runClaudeExtAction({ scope: TASK, key: "switch", run: async () => ({ ok: true }) });
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "switch")).toBe(true);
    await settle();
    expect(reads.made).toHaveLength(2);
    reads.made[1]!.resolve(2);
    await settle();
    expect(r.get().data).toBe(2);
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "switch")).toBe(false);
  });

  test("with nothing open to read again it is not busy once it ended", async () => {
    await runClaudeExtAction({ scope: TASK, key: "switch", run: async () => ({ ok: true }) });
    expect(isClaudeExtBusy(getClaudeExtState(), TASK, "switch")).toBe(false);
  });

  test("a held change and its cost stay until an overview asked after it says nothing waits", async () => {
    setClaudeExtStreamReady(true);
    watchClaudeExtOverview("t1");
    await settle();
    overviews.made[0]!.resolve(overview({ waitingChanges: 0 }));
    await settle();
    const impact = { serversAdded: ["docs"], serversRemoved: [], lspToolChange: null };
    const held = await runClaudeExtAction({
      scope: TASK, key: "reload",
      run: () => Promise.reject(new ClaudeExtApiError("held", 409, { error: "held", code: "ext-held", cacheImpact: impact })),
    }).catch((e: unknown) => e);
    expect((held as ClaudeExtApiError).code).toBe("ext-held");
    expect(claudeExtHeldOf(getClaudeExtState(), TASK)).toEqual({ impact });
    expect(claudeExtHeldOf(getClaudeExtState(), { harness: "h1" })).toBeNull();
    await settle();
    // The overview the change asked for still counts it.
    overviews.made[1]!.resolve(overview({ waitingChanges: 1 }));
    await settle();
    expect(claudeExtHeldOf(getClaudeExtState(), TASK)).toEqual({ impact });
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1", taskId: "t1" });
    await settle();
    overviews.made[2]!.resolve(overview({ waitingChanges: 0 }));
    await settle();
    expect(claudeExtHeldOf(getClaudeExtState(), TASK)).toBeNull();
  });

  test("an overview asked before the change was held does not clear it", async () => {
    setClaudeExtStreamReady(true);
    watchClaudeExtOverview("t1");
    await settle();
    overviews.made[0]!.resolve(overview());
    await settle();
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h1", taskId: "t1" });
    await settle();
    expect(overviews.made).toHaveLength(2);
    await runClaudeExtAction({ scope: TASK, key: "reload", run: async () => ({ held: true }) });
    overviews.made[1]!.resolve(overview({ waitingChanges: 0 }));
    await settle();
    expect(claudeExtHeldOf(getClaudeExtState(), TASK)).toEqual({});
  });
});
