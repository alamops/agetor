/**
 * `launchWhenFree` (launch-wait.ts, docs/plans/agent-host-claude-sdk.md section 3.2 and 7.8): waiting for the host of an
 * earlier turn is never a failure and has no clock of its own. It is shared by Claude and the one-shot kinds, so it is
 * tested here without either.
 */
import { describe, expect, test } from "bun:test";
import { HostLaunchRefusedError } from "./host/launcher.ts";
import { LAUNCH_FREE_SLOW_STEP_MS, LAUNCH_FREE_STEP_MS, LAUNCH_FREE_WAIT_MS, LaunchCancelledError, launchWhenFree } from "./launch-wait.ts";
import { rejectionMessage, rejectionOf } from "./rejection-test-util.ts";

const refused = (reason: "host-alive" | "host-unverified" = "host-unverified") => new HostLaunchRefusedError(reason, null);

describe("launchWhenFree", () => {
  test("a refusal of any kind (the host is alive, or not verified dead) is waited out, never failed, however many times", async () => {
    let calls = 0;
    let clock = 0;
    const pauses: number[] = [];
    const out = await launchWhenFree(
      async () => {
        calls += 1;
        if (calls <= 100) throw refused(calls % 2 === 0 ? "host-alive" : "host-unverified");
        return "launched";
      },
      { sleep: async (ms) => { pauses.push(ms); clock += ms; }, now: () => clock },
    );
    expect(out).toBe("launched");
    expect(calls).toBe(101);
    // 250 ms steps for the first 15 s, then 2 s steps: it keeps asking.
    expect(pauses[0]).toBe(LAUNCH_FREE_STEP_MS);
    expect(pauses.at(-1)).toBe(LAUNCH_FREE_SLOW_STEP_MS);
    const slowFrom = pauses.findIndex((p) => p === LAUNCH_FREE_SLOW_STEP_MS);
    expect(pauses.slice(0, slowFrom).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(LAUNCH_FREE_WAIT_MS);
  });

  test("the waiting line is shown once, on the first refusal, and not at all when the first try launches", async () => {
    let waiting = 0;
    await launchWhenFree(async () => "ok", { onWaiting: () => { waiting += 1; } });
    expect(waiting).toBe(0);
    let calls = 0;
    await launchWhenFree(
      async () => { if (++calls < 4) throw refused(); return "ok"; },
      { sleep: async () => {}, onWaiting: () => { waiting += 1; } },
    );
    expect(waiting).toBe(1);
  });

  test("cancelled ends the wait between two tries with LaunchCancelledError, and starts nothing more", async () => {
    let calls = 0;
    let stop = false;
    expect(await rejectionOf(launchWhenFree(
      async () => { calls += 1; if (calls === 2) stop = true; throw refused(); },
      // A wait that is never cancelled would spin on microtasks forever (no timer could fire): the seam gives up first.
      { sleep: async () => { if (calls > 50) throw new Error("the wait was not cancelled"); }, cancelled: () => stop },
    ))).toBeInstanceOf(LaunchCancelledError);
    expect(calls).toBe(2);
  });

  test("a Stop made during a pause launches nothing, even when the host in the way has gone by then", async () => {
    let calls = 0;
    let stop = false;
    const out = launchWhenFree(
      async () => { calls += 1; if (calls === 1) throw refused(); return "launched"; },
      { sleep: async () => { stop = true; }, cancelled: () => stop },
    ).then(() => "launched", (e: unknown) => (e instanceof LaunchCancelledError ? "cancelled" : "other"));
    expect(await out).toBe("cancelled");
    expect(calls).toBe(1);
  });

  test("any other failure goes up at once, and only a test's maxMs bounds the wait", async () => {
    let calls = 0;
    expect(await rejectionMessage(launchWhenFree(async () => { calls += 1; throw new Error("spawn failed"); }, { sleep: async () => {} }))).toContain("spawn failed");
    expect(calls).toBe(1);
    let clock = 0;
    expect(await rejectionOf(launchWhenFree(async () => { throw refused(); }, { maxMs: 1_000, sleep: async (ms) => { clock += ms; }, now: () => clock }))).toBeInstanceOf(HostLaunchRefusedError);
  });
});
