import { test, expect } from "bun:test";
import {
  createAdaptiveDeathWatch,
  createDeathProbe,
  pidAlive,
  AUTHORITATIVE_EVERY_MS,
} from "./session-liveness.ts";
import type { SessionLiveness } from "./claude-tmux.ts";

/** Scripted collaborators + call counters, so each test can assert exactly
 *  how many forks (`authoritative` / `resolvePid` calls) a tick sequence costs. */
function harness(opts: {
  liveness?: SessionLiveness | (() => SessionLiveness);
  pid?: number | null | (() => number | null);
  alive?: (pid: number) => boolean;
  every?: number;
}) {
  let t = 1_000_000;
  const calls = { authoritative: 0, resolve: 0, alive: 0 };
  const probe = createDeathProbe({
    sessionName: "agetor-test",
    authoritative: () => { calls.authoritative++; return typeof opts.liveness === "function" ? opts.liveness() : (opts.liveness ?? "alive"); },
    resolvePid: () => { calls.resolve++; return typeof opts.pid === "function" ? opts.pid() : (opts.pid === undefined ? 4242 : opts.pid); },
    pidAlive: (pid) => { calls.alive++; return opts.alive ? opts.alive(pid) : true; },
    authoritativeEveryMs: opts.every ?? AUTHORITATIVE_EVERY_MS,
    now: () => t,
  });
  return { probe, calls, advance: (ms: number) => { t += ms; } };
}

test("first tick is authoritative and learns the pid; steady-state ticks fork nothing", async () => {
  const h = harness({});
  expect(await h.probe.probe()).toBe("alive");
  expect(h.calls).toEqual({ authoritative: 1, resolve: 1, alive: 0 });
  expect(h.probe.pid()).toBe(4242);
  // 20 more ticks at 400ms — inside the 10s window — cost zero forks.
  for (let i = 0; i < 20; i++) { h.advance(400); expect(await h.probe.probe()).toBe("alive"); }
  expect(h.calls.authoritative).toBe(1);
  expect(h.calls.resolve).toBe(1);
  expect(h.calls.alive).toBe(20);
});

test("re-validates with the real probe once per window even while the pid answers", async () => {
  const h = harness({ every: 10_000 });
  await h.probe.probe();
  h.advance(9_999); await h.probe.probe();
  expect(h.calls.authoritative).toBe(1);
  h.advance(1); await h.probe.probe();
  expect(h.calls.authoritative).toBe(2);
  // Pid still alive → no re-resolve on a scheduled re-validation.
  expect(h.calls.resolve).toBe(1);
});

test("a vanished pid is confirmed by tmux before being reported gone — never invented", async () => {
  let alive = true;
  let live: SessionLiveness = "alive";
  const h = harness({ alive: () => alive, liveness: () => live });
  await h.probe.probe();
  // Pid dies but tmux (still reachable) says the session is up — e.g. the
  // agent re-exec'd into a new pid. Reported alive; pid re-resolution is
  // throttled to the window so this can't double the fork rate.
  alive = false;
  h.advance(400);
  expect(await h.probe.probe()).toBe("alive");
  expect(h.calls.authoritative).toBe(2);
  expect(h.calls.resolve).toBe(1); // throttled — still inside the window
  // Now tmux agrees it's gone: `gone` is passed through and the pid dropped.
  live = "gone";
  h.advance(400);
  expect(await h.probe.probe()).toBe("gone");
  expect(h.probe.pid()).toBeNull();
  // Every subsequent tick is authoritative (no pid to fast-path on), so the
  // watch's consecutive-miss counter can reach its threshold.
  h.advance(400); expect(await h.probe.probe()).toBe("gone");
  h.advance(400); expect(await h.probe.probe()).toBe("gone");
  expect(h.calls.authoritative).toBe(5);
});

test("pid reuse: a scheduled re-validation reporting gone drops the recycled pid", async () => {
  let live: SessionLiveness = "alive";
  const h = harness({ liveness: () => live, every: 10_000 });
  await h.probe.probe();
  // The session dies but its pid is recycled by an unrelated process, so
  // `kill(pid, 0)` keeps succeeding. Inside the window we (wrongly but
  // boundedly) report alive without forking…
  live = "gone";
  h.advance(5_000);
  expect(await h.probe.probe()).toBe("alive");
  expect(h.calls.authoritative).toBe(1);
  // …until the window elapses: the real probe says gone, the pid is dropped,
  // and from here on every tick is authoritative.
  h.advance(5_000);
  expect(await h.probe.probe()).toBe("gone");
  expect(h.probe.pid()).toBeNull();
  h.advance(400);
  expect(await h.probe.probe()).toBe("gone");
  expect(h.calls.authoritative).toBe(3);
});

test("unreachable keeps the pid: the next tick vouches for the pane without the server", async () => {
  let live: SessionLiveness = "alive";
  const h = harness({ liveness: () => live, every: 10_000 });
  await h.probe.probe();
  live = "unreachable";
  h.advance(10_000);
  expect(await h.probe.probe()).toBe("unreachable");
  expect(h.probe.pid()).toBe(4242);
  h.advance(400);
  expect(await h.probe.probe()).toBe("alive"); // fast path, no fork
  expect(h.calls.authoritative).toBe(2);
});

test("an unresolvable pid degrades to the old one-fork-per-tick behaviour, plus one resolve per window", async () => {
  const h = harness({ pid: null, every: 10_000 });
  for (let i = 0; i < 26; i++) { h.advance(400); expect(await h.probe.probe()).toBe("alive"); }
  expect(h.calls.authoritative).toBe(26);
  // First resolve on the first tick (t=400ms); the throttle allows the next
  // one 10s later, i.e. on tick 26 (t=10,400ms) — exactly two in 26 ticks.
  expect(h.calls.resolve).toBe(2);
  expect(h.calls.alive).toBe(0);
  expect(h.probe.pid()).toBeNull();
});

test("pidAlive: our own pid is alive; an impossible pid is not", () => {
  expect(pidAlive(process.pid)).toBe(true);
  expect(pidAlive(2 ** 22 - 1)).toBe(false);
});

test("controlKnownAlive=true fast-paths inside window, validates periodically on backstop ticks, and never trusts stale positive cache on refresh failure", async () => {
  let controlHint: boolean | null = true;
  let live: SessionLiveness = "alive";
  let t = 1_000_000;
  const calls = { authoritative: 0, resolve: 0, alive: 0 };
  const probe = createDeathProbe({
    sessionName: "agetor-ctl-test",
    authoritative: () => { calls.authoritative++; return live; },
    resolvePid: () => { calls.resolve++; return 4242; },
    controlKnownAlive: () => controlHint,
    pidAlive: () => { calls.alive++; return true; },
    authoritativeEveryMs: 10_000,
    now: () => t,
  });

  // First tick validates authoritatively (no resolvePid needed while controlHint=true).
  expect(await probe.probe()).toBe("alive");
  expect(calls).toEqual({ authoritative: 1, resolve: 0, alive: 0 });

  // Inside the 10s window, controlHint=true fast-paths with zero authoritative/resolvePid/pidAlive calls.
  for (let i = 0; i < 5; i++) {
    t += 1_000;
    expect(await probe.probe()).toBe("alive");
  }
  expect(calls).toEqual({ authoritative: 1, resolve: 0, alive: 0 });

  // Once the 10s validation window elapses (backstop tick), validate authoritatively.
  t += 5_000;
  expect(await probe.probe()).toBe("alive");
  expect(calls).toEqual({ authoritative: 2, resolve: 0, alive: 0 });

  // If a backstop refresh reports gone (missed push) or unreachable, never return stale "alive".
  t += 10_000;
  live = "unreachable";
  expect(await probe.probe()).toBe("unreachable");
  live = "gone";
  expect(await probe.probe()).toBe("gone");

  // Control mode drops out -> learns pid via normal path.
  controlHint = null;
  live = "alive";
  t += 400;
  expect(await probe.probe()).toBe("alive");
  expect(calls.resolve).toBe(1);

  // Control mode explicitly reports session absent (false): bypasses cached
  // pid even inside the 10s window so death confirms immediately.
  controlHint = false;
  live = "gone";
  t += 400;
  expect(await probe.probe()).toBe("gone");
  expect(probe.pid()).toBeNull();
});

test("createAdaptiveDeathWatch backs off while control mode confirms alive and wakes immediately on session gone push", async () => {
  let controlAlive: boolean | null = true;
  const pushBox: { cb: (() => void) | null } = { cb: null };
  let ticks = 0;

  const watch = createAdaptiveDeathWatch({
    sessionName: "agetor-push",
    pollMs: 25,
    controlBackstopMs: 5_000,
    controlKnownAlive: () => controlAlive,
    subscribeSessionGone: (_name, cb) => {
      pushBox.cb = cb;
      return () => { pushBox.cb = null; };
    },
    onTick: async () => {
      ticks++;
      return controlAlive ? "ok" : "stop";
    },
  });

  // First tick runs after pollMs (25ms), then backs off to 5000ms.
  await Bun.sleep(90);
  expect(ticks).toBe(1);

  // Simulate `%sessions-changed` push -> wakes immediately without waiting 5s.
  controlAlive = false;
  pushBox.cb?.();
  await Bun.sleep(25);
  expect(ticks).toBe(2);
  expect(pushBox.cb).toBeNull(); // stopped cleanly on "stop"
  watch.stop();
});
