// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SUPERVISOR_STALE_MS,
  SUPERVISOR_STOP_MAX_AGE_MS,
  liveSupervisor,
  readLoginDaemonState,
  requestSupervisorStop,
  takeHandbackMarker,
  takeSupervisorStop,
  writeHandbackMarker,
  writeLoginDaemonState,
  type LoginDaemonState,
} from "./login-daemon-state.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const root = mkdtempSync(path.join(tmpdir(), "agetor-login-state-"));
let n = 0;
/** A fresh data dir per test so files never leak between cases. */
function freshDir(): string {
  const d = path.join(root, `d${n++}`);
  mkdirSync(d, { recursive: true });
  return d;
}

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  rmTestDataDir(root);
});

const mode = (f: string) => statSync(f).mode & 0o777;

function sample(over: Partial<LoginDaemonState> = {}): LoginDaemonState {
  return {
    pid: process.pid,
    state: "running",
    corePid: 4242,
    bundlePath: "/Applications/Agetor.app",
    version: "1.2.3",
    label: "sh.alamops.agetor.daemon",
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...over,
  };
}

/** A pid that is certain to be dead: a child that already exited. */
let deadPid = 0;
if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  const r = Bun.spawnSync(["/usr/bin/true"]);
  deadPid = r.pid;
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("state file", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("round-trips, with and without lastExit", () => {
    const dir = freshDir();
    const a = sample({ lastExit: "bundle-changed" });
    writeLoginDaemonState(a, dir);
    expect(readLoginDaemonState(dir)).toEqual(a);

    const b = sample({ state: "parked", corePid: null });
    writeLoginDaemonState(b, dir);
    const back = readLoginDaemonState(dir);
    expect(back).toEqual(b);
    expect(back && "lastExit" in back).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("accepts every state and lastExit value", () => {
    const dir = freshDir();
    for (const state of ["parked", "waiting", "running", "stopped"] as const) {
      for (const lastExit of ["stop", "sigterm", "bundle-changed", "crash"] as const) {
        writeLoginDaemonState(sample({ state, lastExit }), dir);
        expect(readLoginDaemonState(dir)?.state).toBe(state);
        expect(readLoginDaemonState(dir)?.lastExit).toBe(lastExit);
      }
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("is written at mode 0600, even over an existing looser file", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon.json");
    writeLoginDaemonState(sample(), dir);
    expect(mode(file)).toBe(0o600);
    chmodSync(file, 0o644);
    writeLoginDaemonState(sample({ updatedAt: 1_700_000_002_000 }), dir);
    expect(mode(file)).toBe(0o600);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("is atomic: no tmp sibling is left behind after writes", () => {
    const dir = freshDir();
    for (let i = 0; i < 5; i++) writeLoginDaemonState(sample({ updatedAt: i + 1 }), dir);
    requestSupervisorStop(dir);
    writeHandbackMarker("update", dir);
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual([
      "login-daemon-control.json",
      "login-daemon-handback.json",
      "login-daemon.json",
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a failed write cleans up its tmp file and leaves the old file untouched", () => {
    const dir = freshDir();
    // Make the target a directory so the final rename fails.
    mkdirSync(path.join(dir, "login-daemon.json"));
    expect(() => writeLoginDaemonState(sample(), dir)).toThrow();
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("creates a missing data dir", () => {
    const dir = path.join(freshDir(), "nested", "deeper");
    writeLoginDaemonState(sample(), dir);
    expect(readLoginDaemonState(dir)?.pid).toBe(process.pid);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing file reads as null", () => {
    expect(readLoginDaemonState(freshDir())).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("corrupt and mis-shaped files read as null, never throw", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon.json");
    const bad: unknown[] = [
      "not json {",
      "",
      "null",
      "[]",
      "42",
      { ...sample(), pid: "12" },
      { ...sample(), pid: 0 },
      { ...sample(), pid: 1.5 },
      { ...sample(), state: "exploded" },
      { ...sample(), corePid: 0 },
      { ...sample(), corePid: "7" },
      { ...sample(), bundlePath: 5 },
      { ...sample(), version: null },
      { ...sample(), label: undefined },
      { ...sample(), startedAt: "now" },
      { ...sample(), updatedAt: NaN },
      { ...sample(), lastExit: "vanished" },
      { ...sample(), lastExit: 3 },
    ];
    for (const v of bad) {
      writeFileSync(file, typeof v === "string" ? v : JSON.stringify(v));
      expect(readLoginDaemonState(dir)).toBeNull();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("defaults to AGETOR_DATA_DIR at call time", () => {
    const dir = freshDir();
    const prev = process.env.AGETOR_DATA_DIR;
    try {
      process.env.AGETOR_DATA_DIR = dir;
      writeLoginDaemonState(sample({ version: "9.9.9" }));
      expect(readLoginDaemonState()?.version).toBe("9.9.9");
      expect(readLoginDaemonState(dir)?.version).toBe("9.9.9");
    } finally {
      if (prev === undefined) delete process.env.AGETOR_DATA_DIR;
      else process.env.AGETOR_DATA_DIR = prev;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("supervisor identity in the state file", () => {
  test("the start time and command line the supervisor read of itself round-trip", () => {
    const dir = freshDir();
    const s = sample({ procStart: "2026-01-02T03:04:05Z", procCmd: "bun login-daemon.js" });
    writeLoginDaemonState(s, dir);
    expect(readLoginDaemonState(dir)).toEqual(s);
  });

  test("a file from an earlier build has no identity; half an identity is no identity", () => {
    const dir = freshDir();
    writeLoginDaemonState(sample(), dir);
    expect(readLoginDaemonState(dir)?.procStart).toBeUndefined();
    const file = path.join(dir, "login-daemon.json");
    writeFileSync(file, JSON.stringify({ ...sample(), procStart: "2026-01-02T03:04:05Z" }));
    const half = readLoginDaemonState(dir);
    expect(half).not.toBeNull();
    expect(half?.procStart).toBeUndefined();
    expect(half?.procCmd).toBeUndefined();
    writeFileSync(file, JSON.stringify({ ...sample(), procStart: 5, procCmd: "x" }));
    expect(readLoginDaemonState(dir)?.procStart).toBeUndefined();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("liveSupervisor", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a record whose pid is alive is the live supervisor", () => {
    const dir = freshDir();
    const s = sample({ state: "parked", corePid: null });
    writeLoginDaemonState(s, dir);
    expect(liveSupervisor(dir)).toEqual(s);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stale pid (process gone) reads as null", () => {
    const dir = freshDir();
    writeLoginDaemonState(sample({ pid: deadPid }), dir);
    expect(readLoginDaemonState(dir)?.pid).toBe(deadPid); // the record itself is still readable
    expect(liveSupervisor(dir)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a recorded clean stop reads as null even with a live pid", () => {
    const dir = freshDir();
    writeLoginDaemonState(sample({ state: "stopped", corePid: null, lastExit: "stop" }), dir);
    expect(liveSupervisor(dir)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("missing or corrupt file reads as null", () => {
    const dir = freshDir();
    expect(liveSupervisor(dir)).toBeNull();
    writeFileSync(path.join(dir, "login-daemon.json"), "garbage");
    expect(liveSupervisor(dir)).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("stop request (control file)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("is written 0600, consumed once, and the file is removed", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-control.json");
    requestSupervisorStop(dir);
    expect(mode(file)).toBe(0o600);
    expect(takeSupervisorStop(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(takeSupervisorStop(dir)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a request is stamped with requestedAt", () => {
    const dir = freshDir();
    requestSupervisorStop(dir, 1234);
    const raw = JSON.parse(readFileSync(path.join(dir, "login-daemon-control.json"), "utf8"));
    expect(raw).toEqual({ action: "stop", requestedAt: 1234 });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stale request (no supervisor was running to read it) is ignored and removed", () => {
    const dir = freshDir();
    const now = 10_000_000;
    requestSupervisorStop(dir, now - SUPERVISOR_STOP_MAX_AGE_MS - 1);
    expect(takeSupervisorStop(dir, { now })).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    // Exactly at the limit is still honoured.
    requestSupervisorStop(dir, now - SUPERVISOR_STOP_MAX_AGE_MS);
    expect(takeSupervisorStop(dir, { now })).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a request written before the supervisor started cannot stop it", () => {
    const dir = freshDir();
    const now = 10_000_000;
    requestSupervisorStop(dir, now - 5_000);
    expect(takeSupervisorStop(dir, { now, supervisorStartedAt: now - 1_000 })).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    // Written while the supervisor was already running: honoured.
    requestSupervisorStop(dir, now - 500);
    expect(takeSupervisorStop(dir, { now, supervisorStartedAt: now - 1_000 })).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a legacy request without requestedAt is stale and removed", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-control.json");
    writeFileSync(file, JSON.stringify({ action: "stop", at: Date.now() }));
    expect(takeSupervisorStop(dir)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    writeFileSync(file, JSON.stringify({ action: "stop", requestedAt: "now" }));
    expect(takeSupervisorStop(dir)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("no request reads false", () => {
    expect(takeSupervisorStop(freshDir())).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a malformed or foreign request is not a stop, but is still removed", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-control.json");
    for (const body of ["not json", "null", JSON.stringify({ action: "start" }), JSON.stringify({}), "[]", "\"stop\""]) {
      writeFileSync(file, body);
      expect(takeSupervisorStop(dir)).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("handback marker", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("round-trips, 0600, consumed on read", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-handback.json");
    const before = Date.now();
    writeHandbackMarker("update", dir);
    expect(mode(file)).toBe(0o600);
    const m = takeHandbackMarker(120_000, dir);
    expect(m?.reason).toBe("update");
    expect(m!.at).toBeGreaterThanOrEqual(before);
    expect(m!.at).toBeLessThanOrEqual(Date.now());
    expect(readdirSync(dir)).toEqual([]);
    expect(takeHandbackMarker(120_000, dir)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a marker older than the age limit is ignored, and still removed", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-handback.json");
    writeFileSync(file, JSON.stringify({ reason: "update", at: Date.now() - 200_000 }));
    expect(takeHandbackMarker(120_000, dir)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);

    // The same marker is honoured under a longer limit.
    writeFileSync(file, JSON.stringify({ reason: "update", at: Date.now() - 200_000 }));
    expect(takeHandbackMarker(300_000, dir)?.reason).toBe("update");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("malformed markers read null and are removed", () => {
    const dir = freshDir();
    const file = path.join(dir, "login-daemon-handback.json");
    for (const body of [
      "not json",
      "null",
      JSON.stringify({ reason: "crash", at: Date.now() }),
      JSON.stringify({ reason: "update" }),
      JSON.stringify({ reason: "update", at: "now" }),
    ]) {
      writeFileSync(file, body);
      expect(takeHandbackMarker(120_000, dir)).toBeNull();
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("missing marker reads null", () => {
    expect(takeHandbackMarker(120_000, freshDir())).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("liveSupervisor pid-reuse guard", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a fresh heartbeat on a live pid is a live supervisor", () => {
    const dir = freshDir();
    const now = 5_000_000;
    writeLoginDaemonState(sample({ pid: process.pid, heartbeatAt: now - 1_000 }), dir);
    expect(liveSupervisor(dir, now)?.pid).toBe(process.pid);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a live pid whose heartbeat went stale is a recycled pid, not the supervisor", () => {
    const dir = freshDir();
    const now = 5_000_000;
    writeLoginDaemonState(sample({ pid: process.pid, heartbeatAt: now - SUPERVISOR_STALE_MS - 1 }), dir);
    expect(liveSupervisor(dir, now)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a state file without a heartbeat is trusted on pid liveness alone", () => {
    const dir = freshDir();
    writeLoginDaemonState(sample({ pid: process.pid, updatedAt: 2 }), dir);
    expect(liveSupervisor(dir)?.pid).toBe(process.pid);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("heartbeatAt round-trips and a non-numeric one reads as a corrupt file", () => {
    const dir = freshDir();
    writeLoginDaemonState(sample({ heartbeatAt: 99 }), dir);
    expect(readLoginDaemonState(dir)?.heartbeatAt).toBe(99);
    writeFileSync(path.join(dir, "login-daemon.json"), JSON.stringify({ ...sample(), heartbeatAt: "x" }));
    expect(readLoginDaemonState(dir)).toBeNull();
  });
});
