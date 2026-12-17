import { describe, expect, test } from "bun:test";
import {
  createCoreBusyMonitor,
  DB_BACKLOG_TO_SHOW_MS,
  FAILED_PROBES_TO_SHOW,
  HEARTBEAT_CHECK_MS,
  HEARTBEAT_STALE_MS,
  SELF_STALL_MS,
  STALE_CHECKS_TO_SHOW,
  PENDING_THRESHOLD_MS,
  PROBE_TIMEOUT_MS,
  REPROBE_INTERVAL_MS,
  type CoreBusyDeps,
  type CoreBusyFetch,
} from "./core-busy.ts";

/** A virtual clock with manually-advanced timers, so the 3 s threshold and
 *  the 2 s re-probe cadence run in microseconds. */
function makeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: ((fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as CoreBusyDeps["setTimeout"],
    clearTimeout: ((h: ReturnType<typeof setTimeout>) => {
      timers.delete(h as unknown as number);
    }) as CoreBusyDeps["clearTimeout"],
    /** Advances virtual time, firing due timers in order, and lets the
     *  microtasks each one queues (the async probe) run before the next. */
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers) {
          if (entry[1].at <= target && (due === null || entry[1].at < due[1].at)) due = entry;
        }
        if (!due) break;
        timers.delete(due[0]);
        // A timer overdue after `jump` fires late, at the current time.
        now = Math.max(now, due[1].at);
        due[1].fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pendingTimers: () => timers.size,
    /** Moves time forward WITHOUT firing timers: the webview's own thread was
     *  frozen, so every due timer runs late on the next `advance`. */
    jump(ms: number) {
      now += ms;
    },
  };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

type ProbeMode = "ok" | "fail" | "hang";

function makeHealth(initial: ProbeMode) {
  let mode: ProbeMode = initial;
  const calls: string[] = [];
  const fetchImpl: CoreBusyFetch = (url, init) => {
    calls.push(url);
    if (mode === "ok") return Promise.resolve(new Response("ok"));
    if (mode === "fail") return Promise.reject(new TypeError("Load failed"));
    // "hang": never answers until the probe's own abort fires.
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  };
  return {
    fetchImpl,
    calls,
    set(next: ProbeMode) {
      mode = next;
    },
  };
}

function setup(mode: ProbeMode) {
  const clock = makeClock();
  const health = makeHealth(mode);
  const monitor = createCoreBusyMonitor({
    fetchImpl: health.fetchImpl,
    base: "http://core",
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, health, monitor };
}

/** A tracked request the test settles by hand. */
function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("core-busy monitor", () => {
  test("no probe while every request is younger than the threshold", async () => {
    const { clock, health, monitor } = setup("fail");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS - 1);
    expect(health.calls).toEqual([]);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
    await flush();
    await clock.advance(10_000);
    expect(health.calls).toEqual([]);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("two failed probes in a row flip busy, a later success clears it", async () => {
    expect(FAILED_PROBES_TO_SHOW).toBe(2);
    const { clock, health, monitor } = setup("fail");
    let notified = 0;
    monitor.subscribe(() => notified++);
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS);
    expect(health.calls).toEqual(["http://core/health"]);
    expect(monitor.getBusy()).toBe(false);
    expect(notified).toBe(0);

    await clock.advance(REPROBE_INTERVAL_MS);
    expect(health.calls.length).toBe(2);
    expect(monitor.getBusy()).toBe(true);
    expect(notified).toBe(1);

    health.set("ok");
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(health.calls.length).toBe(3);
    expect(monitor.getBusy()).toBe(false);
    expect(notified).toBe(2);
    req.resolve("done");
    await flush();
  });

  test("a single missed probe followed by an answer never shows the banner", async () => {
    const { clock, health, monitor } = setup("fail");
    let notified = 0;
    monitor.subscribe(() => notified++);
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS);
    health.set("ok");
    await clock.advance(REPROBE_INTERVAL_MS);
    // A miss after an answer starts the count over.
    health.set("fail");
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(health.calls.length).toBe(3);
    expect(monitor.getBusy()).toBe(false);
    expect(notified).toBe(0);
    req.resolve("done");
    await flush();
  });

  test("a hung probe counts as no answer once its abort fires", async () => {
    const { clock, monitor } = setup("hang");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + PROBE_TIMEOUT_MS);
    expect(monitor.getBusy()).toBe(false);
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(monitor.getBusy()).toBe(false);
    await clock.advance(PROBE_TIMEOUT_MS);
    expect(monitor.getBusy()).toBe(true);
    req.resolve("done");
    await flush();
  });

  test("in-flight requests draining clears busy and stops probing", async () => {
    const { clock, health, monitor } = setup("fail");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + REPROBE_INTERVAL_MS);
    expect(monitor.getBusy()).toBe(true);
    req.resolve("done");
    await flush();
    expect(monitor.getBusy()).toBe(false);
    const calls = health.calls.length;
    await clock.advance(30_000);
    expect(health.calls.length).toBe(calls);
    expect(clock.pendingTimers()).toBe(0);
  });

  test("suspended → no probe and no banner; resuming starts clean", async () => {
    const { clock, health, monitor } = setup("fail");
    const release = monitor.suspend();
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS * 3);
    expect(health.calls).toEqual([]);
    expect(monitor.getBusy()).toBe(false);
    release();
    release(); // idempotent
    // The request is already past the threshold, so resuming probes now.
    await flush();
    expect(health.calls.length).toBe(1);
    expect(monitor.getBusy()).toBe(false);
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(health.calls.length).toBe(2);
    expect(monitor.getBusy()).toBe(true);
    req.resolve("done");
    await flush();
  });

  test("a suspension hides an already-visible banner until it ends", async () => {
    const { clock, monitor } = setup("fail");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + REPROBE_INTERVAL_MS);
    expect(monitor.getBusy()).toBe(true);
    const release = monitor.suspend();
    expect(monitor.getBusy()).toBe(false);
    release();
    await flush();
    // Resuming starts from a clean slate: it takes two fresh misses again.
    expect(monitor.getBusy()).toBe(false);
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(monitor.getBusy()).toBe(true);
    req.resolve("done");
    await flush();
  });

  test("tracking never changes the request's outcome", async () => {
    const { clock, monitor } = setup("fail");
    const ok = deferred();
    const bad = deferred();
    const okTracked = monitor.trackRequest(ok.promise);
    const badTracked = monitor.trackRequest(bad.promise);
    await clock.advance(PENDING_THRESHOLD_MS * 2);
    ok.resolve("value");
    const err = new Error("boom");
    bad.reject(err);
    expect(await okTracked).toBe("value");
    await expect(badTracked).rejects.toBe(err);
  });

  test("the probe never aborts the tracked request", async () => {
    const { clock, monitor } = setup("hang");
    let aborted = false;
    const controller = new AbortController();
    controller.signal.addEventListener("abort", () => {
      aborted = true;
    });
    const req = deferred();
    const tracked = monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + PROBE_TIMEOUT_MS + REPROBE_INTERVAL_MS * 3);
    expect(aborted).toBe(false);
    req.resolve("late");
    expect(await tracked).toBe("late");
  });
});

describe("core-busy monitor: heartbeat on the global event stream", () => {
  /** Heartbeats every second through the virtual clock, with a settable db
   *  backlog; `stop()` freezes the core. */
  function beats(clock: ReturnType<typeof makeClock>, monitor: ReturnType<typeof createCoreBusyMonitor>) {
    let running = true;
    let dbOldestMs = 0;
    const tick = () => {
      if (!running) return;
      monitor.noteHeartbeat({ dbOldestMs });
      clock.setTimeout(tick, 1000);
    };
    return {
      start() {
        running = true;
        tick();
      },
      stop() {
        running = false;
      },
      setDb(ms: number) {
        dbOldestMs = ms;
      },
    };
  }

  function setupBeating(mode: ProbeMode) {
    const s = setup(mode);
    s.monitor.setHeartbeatConnected(true);
    const b = beats(s.clock, s.monitor);
    b.start();
    return { ...s, beats: b };
  }

  test("a live heartbeat replaces the probe: a long request on a healthy core never shows the banner", async () => {
    // The probe would hang (every connection taken), but it is never sent.
    const { clock, health, monitor } = setupBeating("hang");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + 20_000);
    expect(health.calls).toEqual([]);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
    await clock.advance(0);
    expect(monitor.getBusy()).toBe(false);
  });

  test("a silent heartbeat shows the core banner after the stale checks, and the next heartbeat clears it", async () => {
    const { clock, health, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(500);
    b.stop(); // the core's main thread stops here
    // Threshold at 3 s; the stream has been silent for 3 s from 0.5 s on, so
    // the first stale check lands at 3.5 s or later, the second a second after.
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_STALE_MS + (STALE_CHECKS_TO_SHOW + 1) * HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(true);
    expect(monitor.getReason()).toBe("core");
    expect(health.calls).toEqual([]);
    b.start(); // the core runs again
    await clock.advance(HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("one stale check alone never shows the banner", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.stop();
    await clock.advance(HEARTBEAT_STALE_MS); // first check at 3 s finds 3 s of silence
    expect(monitor.getBusy()).toBe(false);
    b.start();
    await clock.advance(10 * HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("a check that runs late because the webview itself froze judges nothing", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.stop();
    await clock.advance(PENDING_THRESHOLD_MS); // one honest stale check: 3 s of silence
    expect(monitor.getBusy()).toBe(false);
    // Then the webview's own thread is held for 10 s: no timer runs and the
    // heartbeats the core sent meanwhile sit unread. The overdue check runs
    // first, before those frames are read, and must not count the silence.
    expect(SELF_STALL_MS).toBeLessThan(10_000);
    clock.jump(10_000);
    await clock.advance(0);
    expect(monitor.getBusy()).toBe(false);
    b.start(); // the queued frames are read
    await clock.advance(5 * HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("a heartbeat reporting a database backlog shows the database banner, and clears when it drains", async () => {
    const { clock, health, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.setDb(DB_BACKLOG_TO_SHOW_MS + 1000);
    await clock.advance(PENDING_THRESHOLD_MS + 2 * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBe("database");
    expect(monitor.getBusy()).toBe(true);
    b.setDb(0);
    await clock.advance(2 * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBeNull();
    expect(health.calls).toEqual([]);
    req.resolve("done");
  });

  /** The app at work: a 2.5 s request every 2 s, so one is always waiting and
   *  none ever crosses the 3 s threshold. */
  function overlappingRequests(clock: ReturnType<typeof makeClock>, monitor: ReturnType<typeof createCoreBusyMonitor>) {
    const issue = () => {
      const req = deferred();
      void monitor.trackRequest(req.promise);
      clock.setTimeout(() => req.resolve("done"), 2500);
      clock.setTimeout(issue, 2000);
    };
    issue();
  }

  test("short requests that keep overlapping never hold a stale core banner up", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const stuck = deferred();
    void monitor.trackRequest(stuck.promise);
    b.stop();
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_STALE_MS + STALE_CHECKS_TO_SHOW * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBe("core");
    overlappingRequests(clock, monitor);
    b.start(); // the core runs again and answers the stuck request
    stuck.resolve("done");
    await flush(); // only young requests wait from here on
    await clock.advance(HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBeNull();
    // Nor do the young requests bring it back.
    await clock.advance(30_000);
    expect(monitor.getReason()).toBeNull();
  });

  test("short requests that keep overlapping never hold a stale database banner up", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const stuck = deferred();
    void monitor.trackRequest(stuck.promise);
    b.setDb(DB_BACKLOG_TO_SHOW_MS + 1000);
    await clock.advance(PENDING_THRESHOLD_MS + 2 * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBe("database");
    overlappingRequests(clock, monitor);
    b.setDb(0); // the next heartbeat, at most 1 s away, reports the drained queue
    stuck.resolve("done");
    await flush(); // only young requests wait from here on
    await clock.advance(2 * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBeNull();
  });

  test("while the core stays silent, a banner stays up over young requests too", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const stuck = deferred();
    void monitor.trackRequest(stuck.promise);
    b.stop();
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_STALE_MS + STALE_CHECKS_TO_SHOW * HEARTBEAT_CHECK_MS);
    overlappingRequests(clock, monitor);
    stuck.resolve("done");
    await flush(); // only young requests wait from here on
    await clock.advance(10_000);
    expect(monitor.getReason()).toBe("core");
  });

  test("without a heartbeat, an answering probe clears the banner over young requests too", async () => {
    const { clock, health, monitor } = setup("fail");
    const stuck = deferred();
    void monitor.trackRequest(stuck.promise);
    await clock.advance(PENDING_THRESHOLD_MS + REPROBE_INTERVAL_MS);
    expect(monitor.getReason()).toBe("core");
    overlappingRequests(clock, monitor);
    health.set("ok");
    stuck.resolve("done");
    await flush(); // only young requests wait from here on
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(monitor.getReason()).toBeNull();
  });

  test("a banner raised by the heartbeat survives the stream dropping, until a probe answers", async () => {
    const { clock, health, monitor, beats: b } = setupBeating("fail");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.stop();
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_STALE_MS + STALE_CHECKS_TO_SHOW * HEARTBEAT_CHECK_MS);
    expect(monitor.getReason()).toBe("core");
    const shown: Array<string | null> = [];
    monitor.subscribe(() => shown.push(monitor.getReason()));
    monitor.setHeartbeatConnected(false);
    await clock.advance(3 * REPROBE_INTERVAL_MS);
    expect(health.calls.length).toBeGreaterThanOrEqual(FAILED_PROBES_TO_SHOW);
    expect(shown).toEqual([]); // one miss never blinks it off
    health.set("ok");
    await clock.advance(REPROBE_INTERVAL_MS);
    expect(shown).toEqual([null]);
    req.resolve("done");
  });

  test("a probe still in flight when heartbeats come back never shows the core banner", async () => {
    const { clock, health, monitor } = setup("hang");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    // First probe times out (one miss), the second one is in flight.
    await clock.advance(PENDING_THRESHOLD_MS + PROBE_TIMEOUT_MS + REPROBE_INTERVAL_MS + 10);
    expect(health.calls.length).toBe(FAILED_PROBES_TO_SHOW);
    const shown: Array<string | null> = [];
    monitor.subscribe(() => shown.push(monitor.getReason()));
    monitor.setHeartbeatConnected(true);
    beats(clock, monitor).start();
    await clock.advance(PROBE_TIMEOUT_MS + 3 * HEARTBEAT_CHECK_MS);
    expect(shown).not.toContain("core");
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("a small database backlog shows nothing", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.setDb(DB_BACKLOG_TO_SHOW_MS - 2000);
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("a connected stream with no heartbeat yet (an older core) falls back to the /health probe", async () => {
    const { clock, health, monitor } = setup("fail");
    monitor.setHeartbeatConnected(true);
    monitor.noteCoreFrame(); // an ordinary event, not a heartbeat
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + PROBE_TIMEOUT_MS + REPROBE_INTERVAL_MS + 10);
    expect(health.calls.length).toBeGreaterThanOrEqual(FAILED_PROBES_TO_SHOW);
    expect(monitor.getReason()).toBe("core");
    req.resolve("done");
  });

  test("a dropped stream goes back to probing; a heartbeat counts only on the connection it came on", async () => {
    const { clock, health, monitor, beats: b } = setupBeating("ok");
    b.stop();
    monitor.setHeartbeatConnected(false);
    monitor.setHeartbeatConnected(true); // reconnected, no heartbeat on it yet
    const req = deferred();
    void monitor.trackRequest(req.promise);
    await clock.advance(PENDING_THRESHOLD_MS + 10);
    expect(health.calls.length).toBe(1);
    expect(monitor.getBusy()).toBe(false);
    req.resolve("done");
  });

  test("a suspension hides a heartbeat verdict too", async () => {
    const { clock, monitor, beats: b } = setupBeating("ok");
    const req = deferred();
    void monitor.trackRequest(req.promise);
    b.stop();
    await clock.advance(PENDING_THRESHOLD_MS + HEARTBEAT_STALE_MS + 3 * HEARTBEAT_CHECK_MS);
    expect(monitor.getBusy()).toBe(true);
    const release = monitor.suspend();
    expect(monitor.getBusy()).toBe(false);
    expect(monitor.getReason()).toBeNull();
    release();
    req.resolve("done");
  });
});
