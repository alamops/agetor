// plan §3.2 (classify), §3.5 (end leftovers), §7.1 (only endVerified signals a pid from a file).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import {
  classifyProcess,
  descendantsOf,
  endOwnChild,
  endVerified,
  isZombie,
  lstartToIso,
  parseCimOutput,
  parsePsOutput,
  ownGroupExists,
  readProcId,
  readProcIdRetry,
  systemProcessTable,
  treeOf,
  windowsProcessTable,
  type ProcInfo,
  type ProcessTable,
  type RunCapture,
} from "./process-tree.ts";
import type { ProcId } from "./protocol.ts";

const id = (pid: number, start = "2026-12-08T09:00:00Z", cmd = "agent --x"): ProcId => ({ pid, start, cmd });

// Kept here rather than imported from host-test-util.ts: this file starts no host, and scripts/test-ci.ts would count an import of
// that module as one that does (S40).
/** A process that only waits, started the same way on every platform (the running bun, no `/bin/sleep`). */
const sleeperArgv = (seconds: number): string[] => [process.execPath, "-e", `setTimeout(() => {}, ${Math.trunc(seconds * 1000)})`];

/** On a Windows run, read `process.platform` as a POSIX one in every test of the enclosing `describe`: those tests check the POSIX
 *  signal path of `endVerified` through a fake table, a path chosen from `process.platform`. The Windows path has its own tests (S32),
 *  which pin "win32" the same way. Nothing real is signalled either way. */
function pinPosixPlatformOnWindows(): void {
  let real: PropertyDescriptor | undefined;
  beforeEach(() => {
    if (process.platform !== "win32") return;
    real = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  });
  afterEach(() => {
    if (!real) return;
    Object.defineProperty(process, "platform", real);
    real = undefined;
  });
}

describe.skipIf(process.platform === "win32")("review N38: a zombie is told by its state, not by what its command line says", () => {
  test("a running process whose last argument is <defunct> is still running", async () => {
    const child = coreSpawn(["sh", "-c", "sleep 30; :", "<defunct>"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    try {
      let got = await readProcId(child.pid);
      for (let i = 0; i < 100 && (got === null || got === "lookup-failed" || !got.cmd.endsWith("<defunct>")); i += 1) {
        await Bun.sleep(20);
        got = await readProcId(child.pid);
      }
      if (got === null || got === "lookup-failed") throw new Error("cannot read the child");
      expect(classifyProcess(got, got)).toBe("match");
    } finally {
      child.kill(9); // only what this test started, by handle
      await child.exited;
    }
  });
});

describe("classifyProcess (§3.2 and §3.5 rows)", () => {
  const exp = id(10);
  test("every row", () => {
    expect(classifyProcess(exp, id(10))).toBe("match");
    expect(classifyProcess(exp, null)).toBe("gone");
    expect(classifyProcess(exp, id(10, "2026-12-08T09:00:01Z"))).toBe("reused"); // another start time
    expect(classifyProcess(exp, id(11))).toBe("reused"); // another pid
    expect(classifyProcess(exp, id(10, exp.start, "other"))).toBe("cmd-differs");
    expect(classifyProcess(exp, "lookup-failed")).toBe("lookup-failed");
  });
});

describe("parsing", () => {
  test("ps output: pid, ppid, start time as UTC, command with spaces, and a command with a newline", () => {
    const text = [
      "    1     0 Thu Oct 29 17:01:52 2026     /sbin/launchd",
      "  206     1 Tue Dec  8 09:28:16 2026     /usr/bin/bash -c echo   spaced",
      "  207   206 Tue Dec  8 09:28:17 2026     sh -c line1",
      "line2 continues",
      "",
    ].join("\n");
    const procs = parsePsOutput(text);
    expect(procs.map((p) => [p.pid, p.ppid])).toEqual([[1, 0], [206, 1], [207, 206]]);
    expect(procs[1]!.cmd).toBe("/usr/bin/bash -c echo   spaced");
    expect(procs[2]!.cmd).toBe("sh -c line1\nline2 continues");
    expect(procs[0]!.start).toBe("2026-10-29T17:01:52Z"); // ps is asked for UTC, so the text is the time
    expect(lstartToIso("garbage")).toBeNull();
    expect(lstartToIso("Tue Foo  8 09:28:16 2026")).toBeNull();
  });

  test("ps output with the process group column: pgid is read, and a line without the column still parses", () => {
    const text = ["  206     1   206 Tue Dec  8 09:28:16 2026     /usr/bin/bash -c echo", "  207   206   206 Tue Dec  8 09:28:17 2026     sleep 300", "  300     1 Tue Dec  8 09:28:18 2026     old format"].join("\n");
    const procs = parsePsOutput(text);
    expect(procs.map((x) => [x.pid, x.ppid, x.pgid])).toEqual([[206, 1, 206], [207, 206, 206], [300, 1, undefined]]);
    expect(procs[0]!.cmd).toBe("/usr/bin/bash -c echo");
    expect(procs[2]!.cmd).toBe("old format");
  });

  test("N48, N49: the state column is read, whatever its case: a stopped-by-tracer `t` row is a process, a `Z` row is a zombie", () => {
    const text = [
      "  400     1   400 S    Tue Dec  8 09:28:16 2026     /usr/bin/node server.js",
      "  401   400   400 Ss+  Tue Dec  8 09:28:17 2026     sleep 300",
      "  402   400   400 t    Tue Dec  8 09:28:18 2026     claude --print",
      "  403   400   400 Z    Tue Dec  8 09:28:19 2026     [claude] <defunct>",
      "  404   400   400 Z+   Tue Dec  8 09:28:20 2026     ",
    ].join("\n");
    const procs = parsePsOutput(text);
    // The `t` row (a process under `strace -p` or `gdb` on Linux) is its own row, not the tail of the row before it.
    expect(procs.map((x) => [x.pid, x.state])).toEqual([[400, "S"], [401, "Ss+"], [402, "t"], [403, "Z"], [404, "Z+"]]);
    expect(procs[1]!.cmd).toBe("sleep 300");
    expect(procs[2]!.cmd).toBe("claude --print");
    expect(procs.map((x) => isZombie(x))).toEqual([false, false, false, true, true]);
    // The state decides, not the command line: a zombie whose command line `ps` still prints is a zombie.
    expect(isZombie({ cmd: "claude --print", state: "Z" })).toBe(true);
    expect(isZombie({ cmd: "claude --print", state: "t" })).toBe(false);
  });

  test("treeOf: descendants, plus the members of the group the root leads (a background command handed to pid 1 is still in it)", () => {
    const p = (pid: number, ppid: number, pgid: number): ProcInfo => ({ pid, ppid, pgid, start: "s", cmd: "c" });
    // 100 leads group 100; 101 is its child; 150 was started by 101, whose exit handed 150 to pid 1; 151 is 150's child; 300 is someone else's
    const all = [p(1, 0, 1), p(100, 1, 100), p(101, 100, 100), p(150, 1, 100), p(151, 150, 100), p(300, 1, 300), p(301, 300, 300)];
    expect(descendantsOf(100, all).map((x) => x.pid)).toEqual([101]); // the ppid links alone lose 150
    expect(treeOf(100, all).map((x) => x.pid).sort()).toEqual([101, 150, 151]);
    // a root that does not lead its group: its group is not its own to end
    const notLeader = [p(1, 0, 1), p(100, 1, 7), p(101, 100, 7), p(150, 1, 7)];
    expect(treeOf(100, notLeader).map((x) => x.pid)).toEqual([101]);
    // no group column at all: the ppid tree
    expect(treeOf(10, [{ pid: 10, ppid: 1, start: "s", cmd: "c" }, { pid: 11, ppid: 10, start: "s", cmd: "c" }]).map((x) => x.pid)).toEqual([11]);
  });

  test("Windows query output, one object or many", () => {
    const one = '{"ProcessId":4,"ParentProcessId":0,"Start":"2026-12-08T09:00:00Z","CommandLine":"C:\\\\a.exe"}';
    expect(parseCimOutput(one)).toEqual([{ pid: 4, ppid: 0, start: "2026-12-08T09:00:00Z", cmd: "C:\\a.exe" }]);
    expect(parseCimOutput(`[${one},{"ProcessId":5,"ParentProcessId":4,"Start":"s","CommandLine":null}]`)).toHaveLength(2);
    expect(parseCimOutput("")).toEqual([]);
    expect(parseCimOutput('[{"ProcessId":"x"}]')).toEqual([]);
  });

  test("descendants: children, grandchildren, nearest first, never the root or a cycle", () => {
    const p = (pid: number, ppid: number): ProcInfo => ({ pid, ppid, start: "s", cmd: "c" });
    const all = [p(1, 0), p(10, 1), p(11, 10), p(12, 10), p(13, 11), p(20, 1), p(10, 13)];
    expect(descendantsOf(10, all).map((x) => x.pid)).toEqual([11, 12, 13]);
    expect(descendantsOf(99, all)).toEqual([]);
  });
});

describe("review M24: a parent id that outlived its process", () => {
  // Windows never re-parents and reuses pids, so a process can name as its parent a pid that now belongs to someone else.
  const at = (pid: number, ppid: number, start: string): ProcInfo => ({ pid, ppid, start, cmd: `c${pid}` });
  test("an older process is not a child, nor is anything below it", () => {
    const all = [at(100, 1, "2026-12-08T09:00:00Z"), at(101, 100, "2026-12-08T09:00:01Z"), at(300, 100, "2026-12-08T08:00:00Z"), at(301, 300, "2026-12-08T09:30:00Z")];
    expect(descendantsOf(100, all).map((p) => p.pid)).toEqual([101]);
    expect(treeOf(100, all).map((p) => p.pid)).toEqual([101]);
  });
  test("this process and the system pids are never part of a tree", () => {
    const all = [at(100, 1, "a"), at(process.pid, 100, "b"), at(9100, process.pid, "c"), at(4, 100, "b"), at(9101, 100, "b")];
    expect(descendantsOf(100, all).map((p) => p.pid)).toEqual([9101]);
  });
  test("a member of a process group is a member whatever its start time (macOS and Linux re-parent)", () => {
    const all = [{ ...at(100, 1, "b"), pgid: 100 }, { ...at(101, 100, "a"), pgid: 100 }];
    expect(descendantsOf(100, all).map((p) => p.pid)).toEqual([101]);
  });
});

type FakeProc = ProcInfo & { ignoresTerm?: boolean; unkillable?: boolean };

/** A table of fake processes and a fake clock that `sleep` advances. `onTick` runs after each sleep. */
function fake(
  procs: FakeProc[],
  onTick?: (clock: number, table: Map<number, FakeProc>) => void,
  extra: {
    syncList?: boolean;
    syncHook?: (table: Map<number, FakeProc>) => void;
    afterRead?: (pid: number, table: Map<number, FakeProc>) => void;
  } = {},
) {
  const { syncList = true, syncHook, afterRead } = extra;
  const table = new Map(procs.map((p) => [p.pid, { ...p }]));
  const signals: Array<[number, string]> = [];
  const killedTrees: number[] = [];
  let clock = 0;
  let failReads = false;
  const view = (p: FakeProc): ProcInfo => ({ pid: p.pid, ppid: p.ppid, ...(p.pgid !== undefined ? { pgid: p.pgid } : {}), start: p.start, cmd: p.cmd });
  const t: ProcessTable = {
    async read(pid) {
      if (failReads) return "lookup-failed";
      const p = table.get(pid);
      const answer = p ? view(p) : null;
      afterRead?.(pid, table);
      return answer;
    },
    async list() {
      if (failReads) return "lookup-failed";
      const snap = [...table.values()].map(view);
      syncHook?.(table);
      return snap;
    },
    ...(syncList
      ? {
          listSync() {
            if (failReads) return "lookup-failed" as const;
            const snap = [...table.values()].map(view);
            syncHook?.(table);
            return snap;
          },
        }
      : {}),
    signal(pid, sig) {
      signals.push([pid, sig]);
      const p = table.get(pid);
      if (p && !p.unkillable && (sig === "SIGKILL" || !p.ignoresTerm)) table.delete(pid);
    },
    async killTree(pid) {
      killedTrees.push(pid);
      for (const d of [pid, ...descendantsOf(pid, [...table.values()]).map((x) => x.pid)]) table.delete(d);
    },
  };
  const opts = {
    table: t,
    sleep: async (ms: number) => {
      clock += ms;
      onTick?.(clock, table);
    },
    now: () => clock,
    pollMs: 100,
  };
  return { table, signals, killedTrees, opts, setFail: (v: boolean) => (failReads = v), clock: () => clock };
}
const P = (pid: number, ppid: number, extra: Partial<FakeProc> = {}): FakeProc => ({
  pid,
  ppid,
  start: "2026-12-08T09:00:00Z",
  cmd: `cmd-${pid}`,
  ...extra,
});
const AGENT = id(100, "2026-12-08T09:00:00Z", "cmd-100");

describe("endVerified (§3.5)", () => {
  pinPosixPlatformOnWindows(); // the POSIX signal path, through the fake table (the Windows path: S32 below)
  test("gone: nothing to do and nothing signalled", async () => {
    const f = fake([]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "gone" });
    expect(f.signals).toEqual([]);
  });

  test("the pid now belongs to a different process (other start time): not ours, never signalled", async () => {
    const f = fake([P(100, 1, { start: "2026-12-09T00:00:00Z" })]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "gone" });
    expect(f.signals).toEqual([]);
    expect(f.table.has(100)).toBe(true);
  });

  test("all three match: SIGTERM to the agent and every descendant, no SIGKILL when they leave", async () => {
    const f = fake([P(100, 1), P(101, 100), P(102, 101), P(200, 1)]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 2, killed: 0 });
    expect(f.signals.every(([, s]) => s === "SIGTERM")).toBe(true);
    expect(f.signals.map(([p]) => p).sort()).toEqual([100, 101, 102]);
    expect(f.table.has(200)).toBe(true); // an unrelated process is never touched
  });

  test("a process of the agent's group that was handed to pid 1 is ended with the agent; another group's is not", async () => {
    const f = fake([P(100, 1, { pgid: 100 }), P(101, 100, { pgid: 100 }), P(150, 1, { pgid: 100 }), P(300, 1, { pgid: 300 })]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 2, killed: 0 });
    expect(f.signals.map(([p]) => p).sort()).toEqual([100, 101, 150]);
    expect(f.table.has(300)).toBe(true);
  });

  test("what ignores SIGTERM is SIGKILLed after 5 seconds, and only that", async () => {
    const f = fake([P(100, 1, { ignoresTerm: true }), P(101, 100), P(102, 100, { ignoresTerm: true })]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 2, killed: 2 });
    expect(f.signals.filter(([, s]) => s === "SIGKILL").map(([p]) => p).sort()).toEqual([100, 102]);
    expect(f.clock()).toBeGreaterThanOrEqual(5000);
  });

  test("review S68: what survives SIGKILL is reported as still there, never as ended", async () => {
    const f = fake([P(100, 1, { ignoresTerm: true }), P(101, 100, { unkillable: true, ignoresTerm: true })]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "still-there", reason: "survived" });
  });

  test("review S68: a forced end with no wait still gives SIGKILL time to work before it answers", async () => {
    let killedAt: number | null = null;
    const f = fake([P(100, 1, { ignoresTerm: true, unkillable: true })], (clock, table) => {
      if (killedAt === null) killedAt = clock;
      else if (clock - killedAt >= 500) table.delete(100); // the kernel took half a second
    });
    expect(await endVerified(AGENT, { ...f.opts, termWaitMs: 0 })).toEqual({ kind: "ended", descendants: 0, killed: 1 });
  });

  test("review S68: a zombie is gone (it runs nothing and cannot be killed)", async () => {
    const f = fake([P(100, 1, { ignoresTerm: true }), P(101, 100, { unkillable: true, ignoresTerm: true })], (_clock, table) => {
      const child = table.get(101);
      if (child && !table.has(100)) child.cmd = "<defunct>";
    });
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 1, killed: 2 });
  });

  // Two forced ends at once (a Stop and a delete): the second finds the first one's work, a process not yet collected.
  test("a recorded process that is a zombie by now is gone, not one that cannot be verified", async () => {
    const f = fake([P(100, 1, { cmd: "<defunct>" })]);
    expect(await endVerified(AGENT, { ...f.opts, unverifiedWaitMs: 0 })).toEqual({ kind: "gone" });
    expect(classifyProcess(AGENT, { pid: AGENT.pid, start: AGENT.start, cmd: "<defunct>" })).toBe("gone");
  });

  test("SIGKILL goes only to what still has its own pid AND start time: a pid reused meanwhile is spared", async () => {
    // after 1 second the stubborn child 101 is replaced by an unrelated process with the same pid
    const f = fake([P(100, 1, { ignoresTerm: true }), P(101, 100, { ignoresTerm: true })], (clock, table) => {
      if (clock >= 1000 && table.get(101)?.cmd !== "innocent") {
        table.set(101, P(101, 1, { start: "2026-12-08T09:10:00Z", cmd: "innocent", ignoresTerm: true }));
      }
    });
    await endVerified(AGENT, f.opts);
    expect(f.signals).toContainEqual([100, "SIGKILL"]);
    expect(f.signals).not.toContainEqual([101, "SIGKILL"]);
    expect(f.table.get(101)?.cmd).toBe("innocent");
  });

  test("same pid and start time but another command line: can't be sure it is ours, so nothing is signalled; it waits and sees it go", async () => {
    const f = fake([P(100, 1, { cmd: "something-else" })], (clock, table) => {
      if (clock >= 30_000) table.delete(100);
    });
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "went-by-itself" });
    expect(f.signals).toEqual([]);
    expect(f.clock()).toBeGreaterThanOrEqual(30_000);
    expect(f.clock()).toBeLessThan(31_000);
  });

  test("a check that can't be read: waits up to 90 seconds, signals nothing, and reports it is still there", async () => {
    const f = fake([P(100, 1)]);
    f.setFail(true);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "still-there", reason: "lookup-failed" });
    expect(f.signals).toEqual([]);
    expect(f.killedTrees).toEqual([]);
    expect(f.clock()).toBeGreaterThanOrEqual(90_000);
    expect(f.clock()).toBeLessThan(91_000);
  });

  test("a lookup that fails and then works with the process gone ends as went-by-itself", async () => {
    const f = fake([]);
    f.setFail(true);
    const g = fake([], (clock) => {
      if (clock >= 1000) g.setFail(false);
    });
    g.setFail(true);
    expect(await endVerified(AGENT, g.opts)).toEqual({ kind: "went-by-itself" });
    expect(g.signals).toEqual([]);
  });

  // T80a finding 4: right after a process is created, macOS's `ps` prints only its name in parentheses (`(sh)`): a pid recorded with that text
  // never matched its real command line again, so the agent of a killed host was waited on for 90 seconds and then left running.
  test("a process identity read while its command line is only the name in parentheses is read again until it is the real one", async () => {
    let reads = 0;
    const table = {
      async read(pid: number) {
        reads += 1;
        return { pid, ppid: 1, start: "2026-01-01T00:00:00Z", cmd: reads < 3 ? "(sh)" : "/bin/sh /bin/agent --flag" };
      },
    } as unknown as ProcessTable;
    expect(await readProcIdRetry(100, table, 8, 1)).toEqual({ pid: 100, start: "2026-01-01T00:00:00Z", cmd: "/bin/sh /bin/agent --flag" });
    expect(reads).toBe(3);
    // a real command line that happens to be parenthesised with spaces, or a name that never settles, is returned as read
    reads = -100;
    expect(((await readProcIdRetry(100, table, 2, 1)) as { cmd: string }).cmd).toBe("(sh)");
  });

  // T80a finding 4: a lookup that failed for a moment (a loaded machine, a `ps` that timed out) and then reads the very process that was
  // recorded is that process: it is ended. It used to be waited on for the whole 90 seconds and then reported still-there, the agent
  // left running for good (a Gemini agent was found 41 minutes after its host was killed) and a booting core held the run in `running`.
  test("a lookup that fails and then works with the process still there and matching: the tree is ended, not waited on", async () => {
    const g = fake([P(100, 1), P(101, 100)], (clock) => {
      if (clock >= 1000) g.setFail(false);
    });
    g.setFail(true);
    expect(await endVerified(AGENT, g.opts)).toEqual({ kind: "ended", descendants: 1, killed: 0 });
    expect(g.signals.map(([pid, sig]) => `${pid}:${sig}`)).toEqual(["101:SIGTERM", "100:SIGTERM"]);
    expect(g.clock()).toBeLessThan(5_000);
  });

  test("a pid reused after the first read and before the snapshot is never signalled", async () => {
    let reused = false;
    const f = fake([P(100, 1), P(101, 100)], undefined, {
      afterRead: (pid, table) => {
        if (pid === 100 && !reused) {
          reused = true;
          table.set(100, P(100, 1, { start: "2026-12-08T10:00:00Z", cmd: "innocent" }));
        }
      },
    });
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "gone" });
    expect(f.signals).toEqual([]);
  });

  test("the SIGTERMs follow the snapshot with no await between: a reuse that lands right after it is not an issue and nothing is signalled late", async () => {
    let reusedNow = false;
    const f = fake([P(100, 1), P(101, 100)], undefined, {
      syncHook: (table) => {
        // runs inside listSync: a microtask queued here runs at the first await after it
        queueMicrotask(() => {
          reusedNow = true;
          table.set(100, P(100, 1, { start: "2026-12-08T10:00:00Z", cmd: "innocent", ignoresTerm: true }));
          table.set(101, P(101, 1, { start: "2026-12-08T10:00:00Z", cmd: "innocent2", ignoresTerm: true }));
        });
      },
    });
    const late: Array<[number, string]> = [];
    const realSignal = f.opts.table.signal;
    f.opts.table.signal = (pid, sig) => {
      if (reusedNow && sig === "SIGTERM") late.push([pid, sig]);
      realSignal(pid, sig);
    };
    await endVerified(AGENT, f.opts);
    expect(f.signals.filter(([, s]) => s === "SIGTERM").map(([p]) => p).sort()).toEqual([100, 101]); // sent from the snapshot
    expect(late).toEqual([]); // and every one of them before the reuse could happen
  });

  test("a table with no synchronous listing (Windows) still ends the tree from one listing", async () => {
    const f = fake([P(100, 1), P(101, 100)], undefined, { syncList: false });
    expect(f.opts.table.listSync).toBeUndefined();
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 1, killed: 0 });
  });

  test("a pid that is not above 1, not an integer, or is this process is refused and never signalled", async () => {
    const f = fake([P(0, 0), P(1, 0), P(process.pid, 1)]);
    for (const pid of [0, 1, -4, 1.5, Number.NaN, process.pid]) {
      expect(await endVerified(id(pid, "2026-12-08T09:00:00Z", `cmd-${pid}`), f.opts)).toEqual({ kind: "refused", reason: "unsafe-pid" });
    }
    expect(f.signals).toEqual([]);
  });

  test("a wrong command line that never goes: still-there after 90 seconds, nothing signalled", async () => {
    const f = fake([P(100, 1, { cmd: "other" })]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "still-there", reason: "cmd-differs" });
    expect(f.signals).toEqual([]);
  });
});

describe("endVerified alone (M13) and the Windows kill (S32)", () => {
  pinPosixPlatformOnWindows(); // M13 checks the POSIX signals; the S32 tests pin "win32" themselves (`onWindows`)
  test("alone: only the recorded pid is signalled, none of its descendants or group members", async () => {
    const f = fake([P(100, 1, { pgid: 100 }), P(101, 100, { pgid: 100 }), P(102, 101, { pgid: 102 }), P(103, 1, { pgid: 100 })]);
    expect(await endVerified(AGENT, { ...f.opts, alone: true })).toEqual({ kind: "ended", descendants: 0, killed: 0 });
    expect(f.signals).toEqual([[100, "SIGTERM"]]);
    expect([...f.table.keys()].sort()).toEqual([101, 102, 103]);
  });

  test("alone: the SIGKILL step leaves the descendants alone too", async () => {
    const f = fake([P(100, 1, { ignoresTerm: true }), P(101, 100)]);
    expect(await endVerified(AGENT, { ...f.opts, alone: true })).toEqual({ kind: "ended", descendants: 0, killed: 1 });
    expect(f.signals).toEqual([[100, "SIGTERM"], [100, "SIGKILL"]]);
    expect(f.table.has(101)).toBe(true);
  });

  test("without alone the same tree is ended whole (hosts keep their behaviour)", async () => {
    const f = fake([P(100, 1), P(101, 100)]);
    expect(await endVerified(AGENT, f.opts)).toEqual({ kind: "ended", descendants: 1, killed: 0 });
    expect(f.signals.map(([p]) => p).sort()).toEqual([100, 101]);
  });

  async function onWindows<T>(fn: () => Promise<T>): Promise<T> {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      return await fn();
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  }

  test("Windows: each verified pid is ended on its own with its start time, never as a tree", async () => {
    const f = fake([P(100, 1), P(101, 100), P(102, 101), P(200, 1)], undefined, { syncList: false });
    const calls: Array<[number, string | undefined]> = [];
    const table: ProcessTable = {
      ...f.opts.table,
      async killTree(pid, o) {
        calls.push([pid, o?.expectStart]);
        f.table.delete(pid); // a single pid only: what `taskkill /F /PID` does
      },
    };
    await onWindows(() => endVerified(AGENT, { ...f.opts, table }));
    expect(calls).toEqual([[100, "2026-12-08T09:00:00Z"], [101, "2026-12-08T09:00:00Z"], [102, "2026-12-08T09:00:00Z"]]);
    expect(f.table.has(200)).toBe(true);
  });

  test("Windows, alone: only the supervisor pid is killed", async () => {
    const f = fake([P(100, 1), P(101, 100), P(102, 101)], undefined, { syncList: false });
    const calls: number[] = [];
    const table: ProcessTable = {
      ...f.opts.table,
      async killTree(pid) {
        calls.push(pid);
        f.table.delete(pid);
      },
    };
    await onWindows(() => endVerified(AGENT, { ...f.opts, table, alone: true }));
    expect(calls).toEqual([100]);
    expect(f.table.has(101) && f.table.has(102)).toBe(true);
  });

  /**
   * A fake `powershell.exe` and `taskkill.exe` over a table of processes, for the real Windows table. It does what each
   * command says: a stop by id ends that pid only, `taskkill /T` also ends everything whose parent links lead to it (the
   * behaviour the kill must never use). A start time is formatted with the script's culture: `timeSeparator` unless the
   * script asks for the invariant one.
   */
  function fakeWindows(procs: ProcInfo[], opts: { timeSeparator?: string; onKill?: (pid: number, table: Map<number, ProcInfo>) => void } = {}) {
    const table = new Map(procs.map((p) => [p.pid, { ...p }]));
    const listings: string[] = [];
    const kills: string[] = [];
    const killed: number[] = [];
    const startIn = (script: string, start: string): string =>
      /InvariantCulture/.test(script) ? start : start.replaceAll(":", opts.timeSeparator ?? ":");
    const end = (pid: number) => {
      if (!table.delete(pid)) return;
      killed.push(pid);
      opts.onKill?.(pid, table);
    };
    const run: RunCapture = async (argv) => {
      if (argv[0]!.startsWith("taskkill")) {
        kills.push(argv.join(" "));
        const pid = Number(argv[argv.indexOf("/PID") + 1]);
        const under = argv.includes("/T") ? descendantsOf(pid, [...table.values()]).map((p) => p.pid) : [];
        for (const p of [...under, pid]) end(p);
        return { code: 0, out: "" };
      }
      const script = argv.at(-1)!;
      if (script.includes("ConvertTo-Json")) {
        listings.push(script);
        const only = /ProcessId=(\d+)/.exec(script);
        const self = /ProcessId=' \+ \$PID/.test(script) ? [{ pid: 999_999, ppid: 0, start: "2026-12-08T09:00:00Z", cmd: "powershell.exe" }] : [];
        const rows = [...table.values(), ...self]
          .filter((p) => !only || p.pid === Number(only[1]) || self.includes(p))
          .map((p) => ({ ProcessId: p.pid, ParentProcessId: p.ppid, Start: startIn(script, p.start), CommandLine: p.cmd }));
        return { code: 0, out: rows.length ? JSON.stringify(rows) : "" };
      }
      // A checked stop: one `<function> <pid> '<start>'` per process, or the single-process form.
      kills.push(script);
      const pairs = [...script.matchAll(/(?:;|\})\s*Stop-IfSame (\d+) '([^']*)'/g)].map((m) => [Number(m[1]), m[2]!] as const);
      const single = /ProcessId=(\d+)'.*-eq '([^']*)'\) \{ Stop-Process -Id/s.exec(script);
      if (single) pairs.push([Number(single[1]), single[2]!]);
      for (const [pid, start] of pairs) {
        const p = table.get(pid);
        if (p && startIn(script, p.start) === start) end(pid);
      }
      return { code: 0, out: "" };
    };
    return { table, listings, kills, killed, run };
  }

  const W = (pid: number, ppid: number): ProcInfo => ({ pid, ppid, start: "2026-12-08T09:00:00Z", cmd: `cmd-${pid}` });
  let clock = 0;
  const windowsOpts = (table: ProcessTable) => ({ table, now: () => clock, sleep: async (ms: number) => void (clock += ms), pollMs: 100 });

  test("Windows: a process started under the agent after the listing is not ended (no tree kill)", async () => {
    const w = fakeWindows([W(100, 1), W(101, 100)], {
      // started while the kills run: under the agent, and not in the snapshot that was verified
      onKill: (pid, table) => {
        if (pid === 101) table.set(150, W(150, 100));
      },
    });
    await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(w.run))));
    expect(w.killed.sort()).toEqual([100, 101]);
    expect(w.table.has(150)).toBe(true);
  });

  test("Windows: the whole verified tree is checked and ended by one PowerShell command, the root first (S58, N25)", async () => {
    // 300 is older than 100: its parent id is a leftover of a process that had the pid before (M24).
    const w = fakeWindows([W(100, 1), W(101, 100), W(102, 101), W(103, 100), W(200, 1), { ...W(300, 100), start: "2026-12-08T08:00:00Z" }]);
    const result = await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(w.run))));
    expect(result).toEqual({ kind: "ended", descendants: 3, killed: 0 });
    expect(w.kills).toHaveLength(1);
    expect(w.killed).toEqual([100, 101, 103, 102]);
    expect(w.table.has(200) && w.table.has(300)).toBe(true);
    // N25: no WMI query per pid, so a big tree is not cut off by the command's time limit (S74 took the one listing out too).
    expect(w.kills[0]).not.toContain("Get-CimInstance");
    // Each pid keeps its own start-time check inside the command.
    expect(w.kills[0]).toContain("StartTime");
    for (const pid of [100, 101, 102, 103]) expect(w.kills[0]).toContain(`${pid} '2026-12-08T09:00:00Z'`);
  });

  test("Windows: a pid is checked and ended through one handle on the process, not against a listing made before (S74)", async () => {
    const w = fakeWindows([W(100, 1), W(101, 100)]);
    await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(w.run))));
    const script = w.kills[0]!;
    // Taking the handle first holds the pid: it cannot pass to another process between the check and the kill.
    expect(script).toMatch(/Get-Process -Id \$id[^}]*\$p\.Handle[^}]*\$p\.StartTime[^}]*\$p\.Kill\(\)/);
    expect(script).not.toContain("Get-CimInstance");
    expect(script).not.toContain("Stop-Process");
  });

  test("Windows: the number of PowerShell starts doesn't grow with the tree, the check that it went included (S58)", async () => {
    const spawns = async (children: number): Promise<number> => {
      const w = fakeWindows([W(100, 1), ...Array.from({ length: children }, (_, i) => W(101 + i, 100))]);
      await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(w.run))));
      expect(w.killed).toHaveLength(children + 1);
      return w.kills.length + w.listings.length;
    };
    expect(await spawns(12)).toBe(await spawns(1));
  });

  test("Windows: a listing of no process at all is a failed lookup, not an empty machine", async () => {
    // PowerShell can exit 0 and print nothing when the query itself was refused.
    const table = windowsProcessTable(async () => ({ code: 0, out: "" }));
    expect(await table.list()).toBe("lookup-failed");
    // S67: one pid's query is no different. It asks for this PowerShell too, so no row at all means the query was not made.
    expect(await table.read(100)).toBe("lookup-failed");
    const w = fakeWindows([W(100, 1)]);
    expect(await windowsProcessTable(w.run).read(7777)).toBeNull();
    expect(((await windowsProcessTable(w.run).read(100)) as ProcInfo).pid).toBe(100);
    expect(w.listings.every((script) => script.includes("-ErrorAction Stop"))).toBe(true);
  });

  test("Windows: a listing that fails after the kill is not read as everything gone", async () => {
    const w = fakeWindows([W(100, 1), W(101, 100)]);
    let stopped = false;
    const run: RunCapture = async (argv) => {
      // Every listing after the stop command fails.
      if (stopped && argv.at(-1)!.includes("ConvertTo-Json")) return "lookup-failed";
      if (!argv.at(-1)!.includes("ConvertTo-Json")) stopped = true;
      return w.run(argv);
    };
    expect(await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(run))))).toEqual({ kind: "still-there", reason: "lookup-failed" });
  });

  test("Windows: in the one command, a pid that now has another start time is left alone and the rest are ended", async () => {
    const w = fakeWindows([W(100, 1), { ...W(101, 100), start: "2026-12-08T11:11:11Z" }]);
    await windowsProcessTable(w.run).killMany!([
      { pid: 101, start: "2026-12-08T09:00:00Z" },
      { pid: 100, start: "2026-12-08T09:00:00Z" },
    ]);
    expect(w.killed).toEqual([100]);
    expect(w.table.has(101)).toBe(true);
  });

  test("Windows: a culture that writes times with '.' still gets ':' start times and never an unchecked kill (S57)", async () => {
    const w = fakeWindows([W(100, 1), W(101, 100)], { timeSeparator: "." });
    const table = windowsProcessTable(w.run);
    const list = (await table.list()) as ProcInfo[];
    expect(list.map((p) => p.start)).toEqual(["2026-12-08T09:00:00Z", "2026-12-08T09:00:00Z"]);
    expect(((await table.read(100)) as ProcInfo).start).toBe("2026-12-08T09:00:00Z");
    // What an earlier formatting would have recorded: not a start time the kill can check, so nothing is killed.
    await table.killTree(100, { expectStart: "2026-12-08T09.00.00Z" });
    expect(w.kills).toEqual([]);
    expect(w.table.has(100)).toBe(true);
    await onWindows(() => endVerified(AGENT, windowsOpts(table)));
    expect(w.killed).toEqual([100, 101]);
    expect(w.kills.some((k) => k.startsWith("taskkill"))).toBe(false);
  });

  test("Windows: a kill with no expected start time signals nothing (S57)", async () => {
    const w = fakeWindows([W(100, 1)]);
    const table = windowsProcessTable(w.run);
    await table.killTree(100);
    await table.killTree(100, {});
    await table.killTree(100, { expectStart: "" });
    await table.killTree(100, { expectStart: "'; Stop-Process -Id 4 #" });
    expect(w.kills).toEqual([]);
    expect(w.table.has(100)).toBe(true);
  });

  test("Windows: more processes than one command line holds are split, each still checked, the root first (N25)", async () => {
    // The walk never ends the test runner itself (`process.pid`), and on Windows it can fall inside 1000-1249.
    const kids: number[] = [];
    for (let pid = 1000; kids.length < 250; pid++) if (pid !== process.pid) kids.push(pid);
    const many = [W(100, 1), ...kids.map((pid) => W(pid, 100))];
    const w = fakeWindows(many);
    await onWindows(() => endVerified(AGENT, windowsOpts(windowsProcessTable(w.run))));
    expect(w.kills.length).toBeGreaterThan(1);
    expect(w.kills.length).toBeLessThan(5);
    for (const k of w.kills) expect(k.length).toBeLessThan(30_000);
    expect(w.killed).toHaveLength(251);
    expect(w.killed[0]).toBe(100);
  });
});

describe("endOwnChild (S6)", () => {
  pinPosixPlatformOnWindows();
  function child(ignoresTerm = false) {
    const signals: string[] = [];
    let resolveExited!: () => void;
    const exited = new Promise<void>((r) => (resolveExited = r));
    return {
      signals,
      exited,
      kill(sig?: number | NodeJS.Signals) {
        signals.push(String(sig));
        if (sig === "SIGKILL" || !ignoresTerm) resolveExited();
      },
    };
  }

  test("a process list that cannot be read: the child is ended by its handle and the call returns (it used to wait and then hang)", async () => {
    const f = fake([P(100, 1)]);
    f.setFail(true);
    const c = child();
    const res = await endOwnChild(c, AGENT, f.opts);
    expect(res).toEqual({ kind: "still-there", reason: "lookup-failed" });
    expect(c.signals).toEqual(["SIGTERM"]);
    expect(f.signals).toEqual([]); // nothing was signalled by pid
    await c.exited;
  });

  test("a child that ignores SIGTERM is killed after the term wait", async () => {
    const f = fake([P(100, 1)]);
    f.setFail(true);
    const c = child(true);
    await endOwnChild(c, AGENT, f.opts);
    expect(c.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("when the list can be read it is the verified path: the tree is ended and the handle is not touched", async () => {
    const f = fake([P(100, 1), P(101, 100)]);
    const c = child();
    expect(await endOwnChild(c, AGENT, f.opts)).toEqual({ kind: "ended", descendants: 1, killed: 0 });
    expect(c.signals).toEqual([]);
    expect(f.signals.map(([p]) => p).sort()).toEqual([100, 101]);
  });
});

describe("the real table", () => {
  test("this process reads back with its own pid, a UTC start and its command line", async () => {
    const me = await readProcId(process.pid);
    expect(me).not.toBeNull();
    expect(me).not.toBe("lookup-failed");
    const mine = me as ProcId;
    expect(mine.pid).toBe(process.pid);
    expect(mine.start).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(mine.cmd.length).toBeGreaterThan(0);
    expect(Math.abs(Date.parse(mine.start) - (Date.now() - process.uptime() * 1000))).toBeLessThan(5000);
    expect(classifyProcess(mine, await readProcId(process.pid))).toBe("match");
  });

  test("a pid that does not exist reads as null, not as a failed lookup", async () => {
    if (process.platform === "win32") return;
    expect(await readProcId(2 ** 22 - 3)).toBeNull();
  });

  test("the process list holds this process, and a child shows below it", async () => {
    const child = coreSpawn(sleeperArgv(30), { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    try {
      const all = await systemProcessTable().list();
      expect(all).not.toBe("lookup-failed");
      expect(descendantsOf(process.pid, all as ProcInfo[]).some((p) => p.pid === child.pid)).toBe(true);
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test.skipIf(process.platform === "win32")("endVerified ends a real tree: the agent, its children and a grandchild", async () => {
    const agent = coreSpawn(["/bin/bash", "-c", "sleep 300 & (sleep 300 & wait) & echo ready; wait"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: childEnv(),
    });
    const reader = (agent.stdout as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await new Promise((r) => setTimeout(r, 300));
    const expected = (await readProcId(agent.pid)) as ProcId;
    const before = descendantsOf(agent.pid, (await systemProcessTable().list()) as ProcInfo[]);
    expect(before.length).toBeGreaterThanOrEqual(3);
    const r = await endVerified(expected, { termWaitMs: 2000 });
    expect(r.kind).toBe("ended");
    await agent.exited;
    await new Promise((r2) => setTimeout(r2, 200));
    for (const p of before) {
      const now = await readProcId(p.pid);
      expect(now === null || (now !== "lookup-failed" && now.start !== p.start)).toBe(true);
    }
  });

  test.skipIf(process.platform === "win32")("endVerified ends a background command the agent's tree lost: handed to pid 1, it is still in the agent's process group", async () => {
    // A group leader (`detached`) that starts a command from a subshell: the subshell exits at once, so `sleep` has no parent link to the agent.
    const agent = coreSpawn(["/bin/bash", "-c", "(sleep 300 & echo $!) ; sleep 300"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: childEnv(),
      detached: true,
    });
    let orphan = 0;
    try {
      const reader = (agent.stdout as ReadableStream<Uint8Array>).getReader();
      const first = await reader.read();
      orphan = Number(new TextDecoder().decode(first.value).trim());
      expect(orphan).toBeGreaterThan(1);
      await new Promise((r) => setTimeout(r, 200));
      const table = (await systemProcessTable().list()) as ProcInfo[];
      expect(table.find((x) => x.pid === orphan)?.ppid).not.toBe(agent.pid); // the ppid link to the agent is gone
      expect(table.find((x) => x.pid === orphan)?.pgid).toBe(agent.pid); // the group still names it
      const expected = (await readProcId(agent.pid)) as ProcId;
      const r = await endVerified(expected, { termWaitMs: 2000 });
      expect(r.kind).toBe("ended");
      await agent.exited;
      await new Promise((r2) => setTimeout(r2, 200));
      expect(await readProcId(orphan)).toBeNull();
    } finally {
      if (orphan > 1) {
        try {
          process.kill(orphan, "SIGKILL"); // a pid this test started (never reached when the fix holds)
        } catch {
          /* gone */
        }
      }
      agent.kill();
    }
  });

  test.skipIf(process.platform === "win32")("ownGroupExists: a group with a member exists, a group with none does not, and nothing is signalled", async () => {
    const leader = coreSpawn(["/bin/sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv(), detached: true });
    try {
      expect(ownGroupExists(leader.pid)).toBe(true);
      expect(leader.exitCode).toBeNull(); // signal 0 sends nothing
    } finally {
      leader.kill();
      await leader.exited;
    }
    expect(ownGroupExists(leader.pid)).toBe(false);
    expect(ownGroupExists(0)).toBe(false);
    expect(ownGroupExists(process.pid)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("endVerified does not touch a real process whose recorded command line or start time doesn't match", async () => {
    const bystander = coreSpawn(["/bin/sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    try {
      const real = (await readProcId(bystander.pid)) as ProcId;
      expect(await endVerified({ ...real, cmd: "not what it is" }, { unverifiedWaitMs: 400, pollMs: 50 })).toEqual({
        kind: "still-there",
        reason: "cmd-differs",
      });
      expect(bystander.exitCode).toBeNull();
      expect(await endVerified({ ...real, start: "2000-01-01T00:00:00Z" })).toEqual({ kind: "gone" });
      expect(bystander.exitCode).toBeNull();
    } finally {
      bystander.kill();
      await bystander.exited;
    }
  });
});
