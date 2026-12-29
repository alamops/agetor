import { describe, expect, test } from "bun:test";
import { prepareBackgroundForUpdate, resumeBackgroundAfterUpdate, type UpdateBackgroundDeps } from "./update-background.ts";
import type { LoginDaemonState } from "./login-daemon-state.ts";

// An update never asks and never stops tasks; on Windows (P6, F20/F21) the supervisor must be gone before the installer
// waits for every bun.exe, and comes back with the new app. Every effect is a fake.

const SUP: LoginDaemonState = { pid: 4000, state: "running", corePid: 4001, bundlePath: "C:\\a", version: "1", label: "x", startedAt: 1, updatedAt: 1 };

function harness(over: Partial<UpdateBackgroundDeps> = {}, opts: { supervisor?: LoginDaemonState | null; leaves?: boolean } = {}) {
  const calls: string[] = [];
  let sup: LoginDaemonState | null = opts.supervisor === undefined ? SUP : opts.supervisor;
  let clock = 0;
  const deps: UpdateBackgroundDeps = {
    usesStartupEntry: true,
    dataDir: "/d",
    liveSupervisor: () => sup,
    requestSupervisorStop: () => {
      calls.push("stopRequest");
      if (opts.leaves !== false) sup = null; // it leaves on the request
    },
    writeHandbackMarker: () => calls.push("marker"),
    takeHandbackMarker: () => null,
    isPidAlive: (pid) => (sup !== null && (pid === SUP.pid || pid === SUP.corePid)),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    startSupervisor: () => {
      calls.push("startSupervisor");
      return true;
    },
    startupEntryExists: () => true,
    log: (m) => calls.push(`log:${m}`),
    ...over,
  };
  return { deps, calls };
}

describe("prepareBackgroundForUpdate", () => {
  test("not Windows: only the handback marker is written; no supervisor is touched", async () => {
    const h = harness({ usesStartupEntry: false });
    expect(await prepareBackgroundForUpdate(h.deps)).toEqual({ kind: "handed-back" });
    expect(h.calls).toEqual(["marker"]);
  });

  test("Windows, no supervisor: nothing to stop", async () => {
    const h = harness({}, { supervisor: null });
    expect(await prepareBackgroundForUpdate(h.deps)).toEqual({ kind: "none" });
    expect(h.calls).toEqual([]);
  });

  test("Windows, a supervisor: it is asked to stop, the marker is left, and the update goes on once it and its core are gone", async () => {
    const h = harness();
    expect(await prepareBackgroundForUpdate(h.deps)).toEqual({ kind: "stopped" });
    expect(h.calls).toEqual(["stopRequest", "marker"]);
  });

  test("Windows, one that does not leave: the wait is bounded, nothing is signalled by pid, and the marker is left", async () => {
    const h = harness({}, { leaves: false });
    const res = await prepareBackgroundForUpdate(h.deps, 1_000);
    expect(res).toEqual({ kind: "stuck", supervisorPid: 4000, corePid: 4001 });
    expect(h.calls.filter((c) => !c.startsWith("log:"))).toEqual(["stopRequest", "marker"]);
  });

  test("a failing marker write is logged and does not stop the update", async () => {
    const h = harness({
      writeHandbackMarker: () => {
        throw new Error("disk");
      },
    });
    expect(await prepareBackgroundForUpdate(h.deps)).toEqual({ kind: "stopped" });
    expect(h.calls.some((c) => c.startsWith("log:"))).toBe(true);
  });
});

describe("resumeBackgroundAfterUpdate", () => {
  const marker = { reason: "update" as const, at: 1 };

  test("Windows, the marker, the Startup entry and no supervisor: it is started again", () => {
    const h = harness({ takeHandbackMarker: () => marker }, { supervisor: null });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(true);
    expect(h.calls).toEqual(["startSupervisor"]);
  });

  test("no marker: nothing is started (an ordinary launch)", () => {
    const h = harness({}, { supervisor: null });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("the background option was turned off meanwhile (no Startup entry): nothing is started", () => {
    const h = harness({ takeHandbackMarker: () => marker, startupEntryExists: () => false }, { supervisor: null });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("a supervisor is already running: it is not started twice", () => {
    const h = harness({ takeHandbackMarker: () => marker });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("not Windows: the marker is the supervisor's, it is left alone", () => {
    let taken = 0;
    const h = harness({ usesStartupEntry: false, takeHandbackMarker: () => (taken++, marker) }, { supervisor: null });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(false);
    expect(taken).toBe(0);
  });

  test("a throwing step never throws out", () => {
    const h = harness({ takeHandbackMarker: () => marker, startSupervisor: () => { throw new Error("spawn"); } }, { supervisor: null });
    expect(resumeBackgroundAfterUpdate(h.deps)).toBe(false);
    expect(h.calls.some((c) => c.startsWith("log:"))).toBe(true);
  });
});
