// S26: `agetor daemon stop --stop-tasks` on a headless core. Stop all runs BEFORE the OpenCode driver is detached, so a server
// run it stops can still settle (a detached run cannot, and Stop all would burn its whole window); a plain stop detaches at once
// and keeps the agents. Driven through `endAgentsOnShutdown` with the order of its calls recorded.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, afterAll } from "bun:test";
import { snapshotTestEnv } from "./test-data-dir.ts";

// db.ts captures the data folder at its first import: set it before the dynamic import below.
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_ARGS"]);
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-headless-shutdown-"));
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_ARGS = "";
afterAll(restoreEnv);

function recorder(applyTasks: (order: string[]) => Promise<void>) {
  const order: string[] = [];
  return {
    order,
    deps: {
      applyTasks: async (choice: "stop" | "keep") => {
        order.push(`apply-start:${choice}`);
        await applyTasks(order);
        order.push(`apply-end:${choice}`);
      },
      detachOpencode: () => void order.push("detach"),
      disposeSessions: () => void order.push("dispose"),
      log: (m: string) => void order.push(`log:${m}`),
    },
  };
}

test("--stop-tasks: Stop all finishes before the OpenCode driver is detached, and the sessions close last", async () => {
  const { endAgentsOnShutdown } = await import("./headless.ts");
  const r = recorder(async (order) => {
    await Bun.sleep(30);
    // The driver is still attached while Stop all works.
    expect(order).not.toContain("detach");
  });
  await endAgentsOnShutdown(true, r.deps);
  expect(r.order).toEqual(["apply-start:stop", "apply-end:stop", "detach", "dispose"]);
});

test("--stop-tasks: a Stop all that fails is logged, and the driver is still detached and the sessions closed", async () => {
  const { endAgentsOnShutdown } = await import("./headless.ts");
  const r = recorder(async () => {
    throw new Error("boom");
  });
  await endAgentsOnShutdown(true, r.deps);
  expect(r.order.filter((x) => !x.startsWith("log:"))).toEqual(["apply-start:stop", "detach", "dispose"]);
  expect(r.order.some((x) => x.startsWith("log:applying the choice about the tasks failed"))).toBe(true);
});

test("a plain stop: the driver detaches at once, the agents are kept, the sessions close last", async () => {
  const { endAgentsOnShutdown } = await import("./headless.ts");
  const r = recorder(async () => Bun.sleep(10));
  await endAgentsOnShutdown(false, r.deps);
  expect(r.order).toEqual(["detach", "apply-start:keep", "apply-end:keep", "dispose"]);
});

test("a detach that throws does not stop the shutdown", async () => {
  const { endAgentsOnShutdown } = await import("./headless.ts");
  const r = recorder(async () => undefined);
  r.deps.detachOpencode = () => {
    throw new Error("hub");
  };
  await endAgentsOnShutdown(false, r.deps);
  expect(r.order.some((x) => x.startsWith("log:detaching the OpenCode driver failed"))).toBe(true);
  expect(r.order.at(-1)).toBe("dispose");
});

// S46: `shutdown()` keeps a later `--stop-tasks` in `upgradeToStopTasks` and ends in `drainAfterLateStop`. One that arrives
// while the core drains used to be awaited by nobody, so `process.exit` cut it off.
for (const during of ["flush", "close"] as const) {
  test(`a --stop-tasks that arrives during the drain's ${during} is finished before the core exits`, async () => {
    const { drainAfterLateStop } = await import("./headless.ts");
    const order: string[] = [];
    let upgrade: Promise<void> | null = null;
    const arrives = (step: string) => async () => {
      if (step === during) upgrade ??= Bun.sleep(30).then(() => void order.push("stop-done"));
      order.push(step);
    };
    await drainAfterLateStop(() => upgrade, 1_000, { flush: arrives("flush"), close: arrives("close") });
    // Chosen while the log flushed: stopped before the database closes. Chosen while it closed: still waited for.
    expect(order).toEqual(during === "flush" ? ["flush", "stop-done", "close"] : ["flush", "close", "stop-done"]);
  });
}
