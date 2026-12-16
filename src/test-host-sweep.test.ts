// T31 (docs/plans/agent-host-claude-sdk.md): a host a test leaves running is found, ended and reported, and the run FAILS.
//
// The first half works on a made-up process table (what is matched, what is never touched: another data folder, a reused
// pid, a command line that merely mentions the folder). The second half leaks REAL hosts (a detached host process holding a
// sleeping fake agent) and proves the whole chain: `assertNoLeakedHosts` throws and the processes are gone afterwards, the
// run-root sweep ends a killed run's host, and `removeRunTmpdir` marks the run as failed. Every real process was started by
// this file and is ended by pid in `afterAll` whatever happens.

const WINDOWS_SKIP = process.platform === "win32"; // POSIX only: the sweep reads `ps`; Windows has no host tests to leak from

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./bun/test-data-dir.ts";

// The pins below are put back in afterAll: `bun test` shares one process, and a leaked HOME or CLAUDE_CONFIG_DIR
// would make the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "ths-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { assertNoLeakedHosts, describeLeaks, parsePs, sweepHostsUnder } = await import("./test-host-sweep.ts");
const { createRunTmpdir, removeRunTmpdir, sweepStaleRunTmpdirs } = await import("./test-run-tmpdir.ts");
const { hostPaths } = await import("./bun/host/paths.ts");
const { fakeAgentArgv, makeLaunch, newId, pidAlive, readState, startHostProcess, waitUntil, writeLaunchFile } = await import("./bun/host/host-test-util.ts");
type ProcRow = import("./test-host-sweep.ts").ProcRow;

const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const started: number[] = [];
afterAll(() => {
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

const T0 = "2026-01-01T00:00:00Z";
const sweepFast = { graceMs: 0, termWaitMs: 200, killWaitMs: 200 };

function row(pid: number, ppid: number, cmd: string, start = T0): ProcRow {
  return { pid, ppid, start, cmd };
}

/** A process table whose `signal` removes the signalled process, the way a real SIGTERM does. */
function fakeSystem(initial: ProcRow[], opts: { ignoreTerm?: number[] } = {}) {
  let rows = [...initial];
  const sent: Array<[number, string]> = [];
  return {
    table: () => rows.map((r) => ({ ...r })),
    signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => {
      sent.push([pid, sig]);
      if (sig === "SIGTERM" && opts.ignoreTerm?.includes(pid)) return;
      rows = rows.filter((r) => r.pid !== pid);
    },
    sent,
  };
}

function plantHost(dataDir: string, id: string, agent: { pid: number; start: string; cmd: string } | null): void {
  const dir = path.join(dataDir, "hosts");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ v: 1, id, host: { pid: 1, start: T0, cmd: "host" }, agent }));
}

describe("parsePs", () => {
  test("reads pid, parent, start time and the whole command line, and joins a continued line", () => {
    const rows = parsePs("  101     1 Tue Dec  8 09:28:16 2026 /bin/sh -c echo a\n  102   101 Tue Dec  8 09:28:17 2026 bun x.ts --data-dir /tmp/d\nsecond line of 102\n");
    expect(rows).toEqual([
      { pid: 101, ppid: 1, start: "2026-12-08T09:28:16Z", cmd: "/bin/sh -c echo a" },
      { pid: 102, ppid: 101, start: "2026-12-08T09:28:17Z", cmd: "bun x.ts --data-dir /tmp/d\nsecond line of 102" },
    ]);
  });
});

describe("a platform with no process table", () => {
  // These run on every platform: the platform is a seam, so the Windows rule is proved on POSIX too.
  test("win32 has nothing to check: no failed lookup, no leak, nothing signalled, and assertNoLeakedHosts passes", () => {
    const r = sweepHostsUnder(path.join(ROOT, "no-such-root"), { platform: "win32" });
    expect(r).toEqual({ leaked: [], stillAlive: [], lookupFailed: false });
    expect(() => assertNoLeakedHosts(path.join(ROOT, "no-such-root"), { platform: "win32" })).not.toThrow();
  });

  test("on a POSIX platform an unreadable process table is still a failed lookup, never a silent pass", () => {
    const r = sweepHostsUnder(ROOT, { platform: "linux", table: () => null });
    expect(r.lookupFailed).toBe(true);
    expect(() => assertNoLeakedHosts(ROOT, { platform: "linux", table: () => null })).toThrow("could not read the process table");
  });

  test("a table that is handed in is used even when the platform says win32", () => {
    const hostCmd = `bun /x/host/main.ts --data-dir ${ROOT}/wdata --id 0123456789ab`;
    const sys = fakeSystem([row(500, 1, hostCmd)]);
    const r = sweepHostsUnder(ROOT, { ...sweepFast, platform: "win32", table: sys.table, signal: sys.signal });
    expect(r.leaked.map((l) => l.pid)).toEqual([500]);
  });
});

describe("what the sweep matches and what it never touches", () => {
  const root = path.join(ROOT, "sweep-root");
  const id = "0123456789ab";
  const hostCmd = `bun /x/host/main.ts --data-dir ${root}/data --id ${id}`;

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("a host of the root and its agent (from the state file) are ended with SIGTERM, hosts first", () => {
    plantHost(path.join(root, "data"), id, { pid: 501, start: T0, cmd: "claude --print" });
    const sys = fakeSystem([row(500, 1, hostCmd), row(501, 500, "claude --print"), row(502, 501, "claude child")]);
    const r = sweepHostsUnder(root, { ...sweepFast, table: sys.table, signal: sys.signal });
    expect(r.leaked.map((l) => [l.pid, l.role]).sort()).toEqual([[500, "host"], [501, "agent"], [502, "agent"]]);
    expect(r.stillAlive).toEqual([]);
    expect(sys.sent[0]).toEqual([500, "SIGTERM"]); // the host first: it ends its own agent on SIGTERM
    expect(sys.sent.every(([, sig]) => sig === "SIGTERM")).toBe(true); // nothing needed the SIGKILL
  });

  test("a process that ignores SIGTERM gets SIGKILL, and one that survives that is reported as still alive", () => {
    plantHost(path.join(root, "data"), id, null);
    const stubborn = fakeSystem([row(500, 1, hostCmd)], { ignoreTerm: [500] });
    const killed = sweepHostsUnder(root, { ...sweepFast, table: stubborn.table, signal: stubborn.signal });
    expect(stubborn.sent).toEqual([[500, "SIGTERM"], [500, "SIGKILL"]]);
    expect(killed.stillAlive).toEqual([]);

    const unkillable = { rows: [row(500, 1, hostCmd)], sent: [] as Array<[number, string]> };
    const r = sweepHostsUnder(root, { ...sweepFast, table: () => unkillable.rows, signal: (pid, sig) => unkillable.sent.push([pid, sig]) });
    expect(r.stillAlive.map((l) => l.pid)).toEqual([500]);
    expect(describeLeaks(root, r)).toContain("STILL RUNNING");
  });

  test("nothing outside the root is signalled: another data folder, a prefix lookalike, a command that only mentions the folder", () => {
    plantHost(path.join(root, "data"), id, { pid: 601, start: T0, cmd: "claude" });
    const sys = fakeSystem([
      row(700, 1, `bun main.ts --data-dir ${root}-other/data --id 111111111111`), // a sibling whose name starts with ours
      row(701, 1, `bun main.ts --data-dir ${path.join(ROOT, "elsewhere")} --id 222222222222`),
      row(702, 1, `tail -f ${root}/data/daemon.log`), // mentions the folder, is not a host
      row(703, 1, `agetor core --data-dir ${root}/data`), // a core's own flag: no host id
      row(601, 1, "claude", "2026-02-02T00:00:00Z"), // the recorded agent's pid, reused by another process (other start time)
    ]);
    const r = sweepHostsUnder(root, { ...sweepFast, table: sys.table, signal: sys.signal });
    expect(r.leaked).toEqual([]);
    expect(sys.sent).toEqual([]);
  });

  test("a recorded agent whose command line differs is not signalled either", () => {
    plantHost(path.join(root, "data"), id, { pid: 601, start: T0, cmd: "claude" });
    const sys = fakeSystem([row(601, 1, "something else entirely")]);
    expect(sweepHostsUnder(root, { ...sweepFast, table: sys.table, signal: sys.signal }).leaked).toEqual([]);
    expect(sys.sent).toEqual([]);
  });

  test("a process that leaves inside the grace period is not a leak", () => {
    let calls = 0;
    const r = sweepHostsUnder(root, {
      graceMs: 2_000,
      termWaitMs: 100,
      killWaitMs: 100,
      table: () => (++calls <= 2 ? [row(500, 1, hostCmd)] : [row(1, 0, "launchd")]),
      signal: () => {
        throw new Error("must not signal a process that is already leaving");
      },
    });
    expect(r.leaked).toEqual([]);
  });

  test("an unreadable process table is reported, not treated as clean", () => {
    const r = sweepHostsUnder(root, { ...sweepFast, table: () => null });
    expect(r.lookupFailed).toBe(true);
    expect(() => assertNoLeakedHosts(root, { ...sweepFast, table: () => null })).toThrow("could not read the process table");
  });
});

// -- real hosts ---------------------------------------------------------------------------------------------------------

interface RealHost {
  dataDir: string;
  id: string;
  hostPid: number;
  agentPid: number;
}

/** Start a real detached host holding a sleeping fake agent in a data folder under `parent`. */
async function leakRealHost(parent: string): Promise<RealHost> {
  const dataDir = path.join(parent, "data");
  mkdirSync(path.join(dataDir, "hosts"), { recursive: true, mode: 0o700 });
  const id = newId();
  writeLaunchFile(dataDir, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
  const host = startHostProcess(dataDir, id, FAST_ENV);
  started.push(host.pid);
  const state = await waitUntil(() => {
    try {
      const s = readState(dataDir, id);
      return s.agent ? s : null;
    } catch {
      return null;
    }
  }, 30_000, "the host's state file with its agent");
  started.push(state.agent!.pid);
  expect(existsSync(hostPaths(dataDir, id).state)).toBe(true);
  return { dataDir, id, hostPid: state.host.pid, agentPid: state.agent!.pid };
}

describe.skipIf(WINDOWS_SKIP)("a real leaked host fails the check and is cleaned up", () => {
  test("assertNoLeakedHosts throws naming the host and its agent, and both are gone afterwards", async () => {
    const parent = mkdtempSync(path.join(ROOT, "leak-"));
    const h = await leakRealHost(parent);
    expect(pidAlive(h.hostPid)).toBe(true);
    expect(pidAlive(h.agentPid)).toBe(true);

    let message = "";
    try {
      assertNoLeakedHosts(parent, { graceMs: 0 });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(`host pid ${h.hostPid}`);
    expect(message).toContain(`agent pid ${h.agentPid}`);
    expect(message).toContain("must stop every host it starts");
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 10_000, "the leaked host and agent to be ended");
    // what is left is clean: the same check passes
    expect(() => assertNoLeakedHosts(parent, { graceMs: 0 })).not.toThrow();
  }, 60_000);

  test("a host that exits on its own inside the grace period is not a leak", async () => {
    const parent = mkdtempSync(path.join(ROOT, "leak-"));
    const h = await leakRealHost(parent);
    // The check blocks this thread while it waits, so the host is told to end by another process, 300 ms in.
    Bun.spawn(["/bin/sh", "-c", `sleep 0.3; kill -TERM ${h.hostPid}`], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(() => assertNoLeakedHosts(parent, { graceMs: 8_000 })).not.toThrow();
    // (this process is the host's parent and was blocked, so the zombie is reaped a tick later)
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 5_000, "the host and agent to be gone");
  }, 60_000);

  test("a host of ANOTHER data folder is never touched", async () => {
    const mine = mkdtempSync(path.join(ROOT, "leak-"));
    const theirs = mkdtempSync(path.join(ROOT, "leak-"));
    const other = await leakRealHost(theirs);
    try {
      expect(() => assertNoLeakedHosts(mine, { graceMs: 0 })).not.toThrow();
      expect(pidAlive(other.hostPid)).toBe(true);
      expect(pidAlive(other.agentPid)).toBe(true);
    } finally {
      try {
        assertNoLeakedHosts(theirs, { graceMs: 0 });
      } catch {
        /* ended by the check itself */
      }
    }
    await waitUntil(() => !pidAlive(other.hostPid) && !pidAlive(other.agentPid), 10_000, "the second folder's host to be ended");
  }, 60_000);

  test("the sweep of a dead run's root ends the host it left, says so, and removes the root", async () => {
    const base = mkdtempSync(path.join(ROOT, "base-"));
    const deadRoot = path.join(base, "agt-run-999999-aaaaaa"); // no such pid
    mkdirSync(deadRoot);
    const h = await leakRealHost(deadRoot);
    const reports: string[] = [];
    const removed = sweepStaleRunTmpdirs(base, "agt-run-", undefined, (dir, result) => reports.push(describeLeaks(dir, result)));
    expect(removed).toEqual([deadRoot]);
    expect(existsSync(deadRoot)).toBe(false);
    expect(reports.length).toBe(1);
    expect(reports[0]).toContain(`host pid ${h.hostPid}`);
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 10_000, "the dead run's host to be ended");
  }, 60_000);

  test("a dead run's host that cannot be ended keeps its root, and createRunTmpdir warns loudly and still starts", () => {
    const base = mkdtempSync(path.join(ROOT, "base-"));
    const deadRoot = path.join(base, "agt-run-999998-bbbbbb");
    mkdirSync(deadRoot);
    const stuck = { pid: 9, role: "host" as const, hostId: "0123456789ab", cmd: "bun x --data-dir y --id 0123456789ab" };
    const stuckSweep = () => ({ leaked: [stuck], stillAlive: [stuck], lookupFailed: false });
    const realError = console.error;
    const printed: string[] = [];
    console.error = (...args: unknown[]) => void printed.push(args.join(" "));
    const exitBefore = process.exitCode;
    let root = "";
    try {
      expect(sweepStaleRunTmpdirs(base, "agt-run-", undefined, () => undefined, stuckSweep)).toEqual([]); // not removed
      expect(existsSync(deadRoot)).toBe(true); // its files stay: they are what ends the host
      root = createRunTmpdir(base, "agt-run-", stuckSweep); // does not throw: setup is not bricked by an old leak
    } finally {
      console.error = realError;
    }
    expect(printed.join("\n")).toContain("STILL RUNNING");
    expect(printed.join("\n")).toContain(`Its folder ${deadRoot} is kept`);
    expect(process.exitCode).toBe(exitBefore); // the run that leaked failed; this one is not marked
    expect(existsSync(root)).toBe(true);
    expect(existsSync(deadRoot)).toBe(true); // skipped, not deleted
    removeRunTmpdir(root);
    // once the host is gone the next run clears the stale root
    const next = createRunTmpdir(base, "agt-run-", () => ({ leaked: [], stillAlive: [], lookupFailed: false }));
    expect(existsSync(deadRoot)).toBe(false);
    removeRunTmpdir(next);
  });

  test("removeRunTmpdir ends a host left under the root and marks the run as failed", async () => {
    const root = mkdtempSync(path.join(ROOT, "agt-run-"));
    const h = await leakRealHost(root);
    const before = process.exitCode;
    const logged: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      const result = removeRunTmpdir(root);
      expect(result?.leaked.map((l) => l.pid)).toContain(h.hostPid);
      expect(process.exitCode).toBe(1); // the run fails
    } finally {
      console.error = realError;
      // Bun 1.3.10 ignores `process.exitCode = undefined`: only a number takes the 1 back.
      process.exitCode = before ?? 0; // this file's own run is not the failure
    }
    expect(logged.join("\n")).toContain(`host pid ${h.hostPid}`);
    expect(existsSync(root)).toBe(false);
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 10_000, "the host to be ended");
  }, 60_000);

  test("removeRunTmpdir on a clean root leaves the exit code alone", () => {
    const root = mkdtempSync(path.join(ROOT, "agt-run-"));
    const before = process.exitCode;
    expect(removeRunTmpdir(root)?.leaked).toEqual([]);
    expect(process.exitCode).toBe(before);
    expect(existsSync(root)).toBe(false);
  });
});
