import { test, expect } from "bun:test";
import { createAdaptiveDeathWatch } from "./session-death-watch.ts";

// The createAdaptiveDeathWatch case of session-liveness.test.ts, unchanged but for wording ("control mode" is the
// backend's own liveness hint now). The createDeathProbe cases read a pane's process id and went with the terminal driver.

test("createAdaptiveDeathWatch backs off while the backend confirms alive and wakes immediately on a session-gone push", async () => {
  let controlAlive: boolean | null = true;
  const pushBox: { cb: (() => void) | null } = { cb: null };
  let ticks = 0;

  const watch = createAdaptiveDeathWatch({
    sessionName: "agent-host-push",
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
