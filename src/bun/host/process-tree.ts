// Process identity and ending a process tree safely (docs/plans/agent-host-claude-sdk.md
// §3.5, §7.1). A process id read from a file is only ever signalled after its pid, start
// time and command line all match what was recorded; `endVerified` is the one place that
// does it. Everything platform-specific sits behind `ProcessTable`, so tests inject a fake
// table of processes.
//
//   macOS, Linux   `ps -axww -o pid=,ppid=,pgid=,state=,lstart=,command=`, signals through process.kill
//   Windows        PowerShell `Get-CimInstance Win32_Process`; verified pids ended by one command that checks each (never `taskkill`)
//
// `start` is the start time as UTC `YYYY-MM-DDTHH:MM:SSZ` (ps runs with TZ=UTC), so a
// daylight-saving change can't make a running process look like a different one.

import { childEnv, coreSpawn, coreSpawnSync } from "../core-spawn.ts";
import type { ProcId } from "./protocol.ts";

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** The process group id (macOS, Linux); absent where the table can't say (Windows, a table that predates it). */
  pgid?: number;
  start: string;
  cmd: string;
  /** `ps`'s process state ("S", "R+", "Z"); absent where the table can't say (Windows, a table that predates it). */
  state?: string;
}

export interface ProcessTable {
  /** One process: its facts, null when there is none with that pid, or "lookup-failed". */
  read(pid: number): Promise<ProcInfo | null | "lookup-failed">;
  /** Every process, or "lookup-failed". */
  list(): Promise<ProcInfo[] | "lookup-failed">;
  /** `list` with no await, where the platform can: the snapshot `endVerified` checks and signals
   *  from, so a pid can't be reused between the check and the signal. Absent on Windows. */
  listSync?(): ProcInfo[] | "lookup-failed";
  /** Send `signal` to the process with this pid. The caller has checked it. */
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  /** Windows: end this one pid, never the tree under it (that would follow the parent links of whatever hangs off the pid at kill
   *  time, which is not the set `endVerified` checked). `expectStart` is the start time the caller verified: the kill runs only if the
   *  pid still has it, decided in the same PowerShell command that kills, so a pid reused after the listing is not touched. Without
   *  one that can be checked, nothing is killed. Other platforms: not used. */
  killTree(pid: number, opts?: { expectStart?: string }): Promise<void>;
  /** Windows: `killTree` for several pids in one command, in the order given, each checked against its own start time. A table
   *  without it is asked one pid at a time. */
  killMany?(targets: ReadonlyArray<{ pid: number; start: string }>): Promise<void>;
}

/** What a recorded `ProcId` is, compared with what the table says now (plan §3.2, §3.5). */
export type ProcClass =
  | "match" // pid, start time and command line all agree
  | "gone" // no such process
  | "reused" // the pid is there, with another start time: a different process
  | "cmd-differs" // same pid and start time, another command line: can't be sure it is ours
  | "lookup-failed"; // the lookup itself failed

/** Pure: compare an expected `ProcId` with what was read. */
export function classifyProcess(expected: ProcId, actual: (ProcId & { state?: string }) | null | "lookup-failed"): ProcClass {
  if (actual === "lookup-failed") return "lookup-failed";
  if (actual === null) return "gone";
  if (actual.pid !== expected.pid || actual.start !== expected.start) return "reused";
  // A zombie has lost its command line: it is the same process, and it runs nothing.
  if (isZombie(actual)) return "gone";
  return actual.cmd === expected.cmd ? "match" : "cmd-differs";
}

/**
 * Pure: everything that belongs to the process `root` in a process list: its descendants, and, when it leads its own
 * process group (`pgid` equals its pid), every member of that group with their descendants. A background command the
 * agent started and that was handed to pid 1 when its parent exited is still in the group, so a tree of ppid links alone
 * would lose it.
 */
export function treeOf(root: number, procs: readonly ProcInfo[]): ProcInfo[] {
  const out = descendantsOf(root, procs);
  const leader = procs.find((p) => p.pid === root);
  if (!leader || leader.pgid !== root) return out;
  const seen = new Set<number>([root, ...out.map((p) => p.pid)]);
  for (const p of procs) {
    if (p.pgid !== root || seen.has(p.pid)) continue;
    seen.add(p.pid);
    out.push(p);
    for (const d of descendantsOf(p.pid, procs)) {
      if (seen.has(d.pid)) continue;
      seen.add(d.pid);
      out.push(d);
    }
  }
  return out;
}

/** Windows' own processes (Idle, System and friends): never a member of anything this code ends. */
const LAST_SYSTEM_PID = 4;

/**
 * Pure: the descendants of `root` (children, their children, ...), nearest first, from a process list.
 *
 * Without a process group column (Windows) a parent id proves little: the system never re-parents and reuses pids, so a
 * process can name a long-dead parent whose pid now belongs to someone else. A link is followed only to a process that did
 * not start before the one it names (a start time has whole seconds, so an equal one stands). This process is never a
 * descendant, so neither is anything only it leads to.
 */
export function descendantsOf(root: number, procs: readonly ProcInfo[]): ProcInfo[] {
  const byParent = new Map<number, ProcInfo[]>();
  for (const p of procs) {
    const list = byParent.get(p.ppid);
    if (list) list.push(p);
    else byParent.set(p.ppid, [p]);
  }
  const started = new Map<number, string>(procs.map((p) => [p.pid, p.start]));
  const out: ProcInfo[] = [];
  const seen = new Set<number>([root]);
  let frontier = [root];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const child of byParent.get(parent) ?? []) {
        if (seen.has(child.pid) || child.pid === process.pid) continue;
        if (child.pgid === undefined && (child.pid <= LAST_SYSTEM_PID || child.start < (started.get(parent) ?? ""))) continue;
        seen.add(child.pid);
        out.push(child);
        next.push(child.pid);
      }
    }
    frontier = next;
  }
  return out;
}

// -- parsing ----------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/** `Tue Dec  8 09:28:16 2026` (ps `lstart` with TZ=UTC, C locale) to UTC ISO seconds; null if it isn't that. */
export function lstartToIso(lstart: string): string | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(lstart.trim());
  if (!m) return null;
  const month = MONTHS[m[1]!];
  if (month === undefined) return null;
  const d = new Date(Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])));
  if (Number.isNaN(d.getTime())) return null;
  return `${d.toISOString().slice(0, 19)}Z`;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(?:([A-Za-z?][A-Za-z<>+]{0,7})\s+)?(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s?(.*)$/;
const PS_COLUMNS = "pid=,ppid=,pgid=,state=,lstart=,command=";

/**
 * Parse the output of `ps -axww -o pid=,ppid=,pgid=,state=,lstart=,command=` (the pgid and state columns may be absent). A line that doesn't start a
 * process is the continuation of the previous command line (a command may hold a newline).
 */
export function parsePsOutput(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const raw of text.split("\n")) {
    const m = PS_LINE.exec(raw);
    const start = m ? lstartToIso(m[5]!) : null;
    if (m && start) {
      out.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        ...(m[3] !== undefined ? { pgid: Number(m[3]) } : {}),
        start,
        cmd: m[6]!.trimStart().trimEnd(),
        ...(m[4] !== undefined ? { state: m[4] } : {}),
      });
    } else if (out.length > 0 && raw !== "") {
      out[out.length - 1]!.cmd += `\n${raw}`;
    }
  }
  return out;
}

/** Parse the JSON of the PowerShell query (`ProcessId, ParentProcessId, Start, CommandLine`). */
export function parseCimOutput(text: string): ProcInfo[] {
  const trimmed = text.trim();
  if (trimmed === "") return [];
  const parsed: unknown = JSON.parse(trimmed);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const out: ProcInfo[] = [];
  for (const r of rows) {
    if (typeof r !== "object" || r === null) continue;
    const row = r as Record<string, unknown>;
    if (typeof row.ProcessId !== "number" || typeof row.ParentProcessId !== "number" || typeof row.Start !== "string") continue;
    out.push({
      pid: row.ProcessId,
      ppid: row.ParentProcessId,
      start: row.Start,
      cmd: typeof row.CommandLine === "string" ? row.CommandLine : "",
    });
  }
  return out;
}

// -- the real tables ----------------------------------------------------------------

const PS_BIN = "/bin/ps";
/** A process listing that takes longer than this is a failed lookup, not an answer. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** Run a program and read its output; a failed or timed-out start is "lookup-failed". */
export type RunCapture = (argv: string[]) => Promise<{ code: number | null; out: string } | "lookup-failed">;

async function runCapture(argv: string[]): Promise<{ code: number | null; out: string } | "lookup-failed"> {
  try {
    const proc = coreSpawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: childEnv({ LC_ALL: "C", LANG: "C", TZ: "UTC" }), // ps prints the start time in this zone: no DST or zone surprises
    });
    const timer = setTimeout(() => proc.kill(), LOOKUP_TIMEOUT_MS);
    try {
      const out = await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
      const code = await proc.exited;
      return { code, out };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return "lookup-failed";
  }
}

function posixTable(): ProcessTable {
  return {
    async read(pid) {
      const r = await runCapture([PS_BIN, "-ww", "-p", String(pid), "-o", PS_COLUMNS]);
      if (r === "lookup-failed") return "lookup-failed";
      const procs = parsePsOutput(r.out);
      const hit = procs.find((p) => p.pid === pid);
      if (hit) return hit;
      // ps exits 1 with no output when the pid does not exist; anything else is a failure.
      return r.code === 1 && r.out.trim() === "" ? null : "lookup-failed";
    },
    async list() {
      const r = await runCapture([PS_BIN, "-axww", "-o", PS_COLUMNS]);
      if (r === "lookup-failed" || r.code !== 0) return "lookup-failed";
      const procs = parsePsOutput(r.out);
      return procs.length > 0 ? procs : "lookup-failed";
    },
    // The one blocking call this module makes on the core's thread, kept on purpose: an `await` between the check and the
    // signals would let a pid be reused in the gap, and a wrong signal is worse than a brief block. It runs only in
    // `endVerified` (a forced stop, a leftover end or a boot cleanup, each answering the user's own action or a dead host),
    // once per phase, and `LOOKUP_TIMEOUT_MS` bounds it. docs/architecture/agent-host.md says so.
    listSync() {
      try {
        const r = coreSpawnSync(PS_BIN, ["-axww", "-o", PS_COLUMNS], {
          env: childEnv({ LC_ALL: "C", LANG: "C", TZ: "UTC" }),
          timeout: LOOKUP_TIMEOUT_MS,
          encoding: "utf8",
          maxBuffer: 256 * 1024 * 1024,
        });
        if (r.error || r.status !== 0) return "lookup-failed";
        const procs = parsePsOutput(String(r.stdout));
        return procs.length > 0 ? procs : "lookup-failed";
      } catch {
        return "lookup-failed";
      }
    },
    signal(pid, signal) {
      try {
        process.kill(pid, signal);
      } catch {
        /* gone already */
      }
    },
    async killTree() {
      /* not used off Windows */
    },
  };
}

/** A creation date as `ProcInfo.start` holds it. The culture is pinned: in a format string `:` stands for the culture's time
 *  separator (`.` in Finnish) and the year for its calendar's, and a start time written either way could never be checked. */
const CIM_START = "ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ', [cultureinfo]::InvariantCulture)";
/** The only form of a start time that is put into a kill command. */
const CHECKABLE_START = /^[0-9T:Z-]+$/;
/** How many pids one kill command checks and ends: bounded so its command line stays far below Windows' 32767 characters. */
const KILL_BATCH = 100;

// `-ErrorAction Stop`: a refused query ends the script with a failure instead of printing nothing.
const CIM_SCRIPT =
  "Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ ProcessId = [int]$_.ProcessId; " +
  "ParentProcessId = [int]$_.ParentProcessId; " +
  `Start = $_.CreationDate.${CIM_START}; CommandLine = $_.CommandLine } } ` +
  "| ConvertTo-Json -Compress";

/**
 * PowerShell: end a pid only if the process that has it now started when the caller verified. Taking `Handle` first holds
 * that one process: the start time is read through the same handle and the kill goes to it, so a pid freed and taken again
 * meanwhile is never touched (S74). No WMI query per pid, which on a big tree can outlast the command's time limit (N25).
 * A process that cannot be opened or read is left alone.
 */
const CIM_STOP_IF_SAME =
  "function Stop-IfSame($id, $start) { try { $p = Get-Process -Id $id -ErrorAction Stop; $null = $p.Handle; " +
  `if ($p.StartTime.${CIM_START} -eq $start) { $p.Kill() } } catch {} }`;

/** The Windows table. `run` is the test seam: it stands in for PowerShell. */
export function windowsProcessTable(run: RunCapture = runCapture): ProcessTable {
  const query = async (filter: string): Promise<ProcInfo[] | "lookup-failed"> => {
    const script = filter ? CIM_SCRIPT.replace("Get-CimInstance Win32_Process", `Get-CimInstance Win32_Process -Filter ${filter}`) : CIM_SCRIPT;
    const r = await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
    if (r === "lookup-failed" || r.code !== 0) return "lookup-failed";
    try {
      return parseCimOutput(r.out);
    } catch {
      return "lookup-failed";
    }
  };
  // One command checks and ends every target: each check and its kill go through one process handle (`CIM_STOP_IF_SAME`), with no
  // await in the core between them, and a whole tree costs one PowerShell start. A target with no start time that can be checked is not killed at all.
  const killMany = async (targets: ReadonlyArray<{ pid: number; start?: string }>): Promise<void> => {
    const calls = targets.flatMap(({ pid, start }) => {
      const n = Math.trunc(pid);
      return start !== undefined && CHECKABLE_START.test(start) && Number.isSafeInteger(n) ? [`Stop-IfSame ${n} '${start}'`] : [];
    });
    for (let i = 0; i < calls.length; i += KILL_BATCH) {
      const script = [CIM_STOP_IF_SAME, ...calls.slice(i, i + KILL_BATCH)].join("; ");
      await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
    }
  };
  return {
    async read(pid) {
      // The query asks for this PowerShell too: an answer with no row at all is a query that was not made, not a pid that
      // is gone (as `list` treats it).
      const procs = await query(`('ProcessId=${Math.trunc(pid)} or ProcessId=' + $PID)`);
      if (procs === "lookup-failed" || procs.length === 0) return "lookup-failed";
      return procs.find((p) => p.pid === pid) ?? null;
    },
    async list() {
      const procs = await query("");
      // No process at all is not an answer (this PowerShell is one): as with `ps`, it means the listing could not be made.
      return procs !== "lookup-failed" && procs.length === 0 ? "lookup-failed" : procs;
    },
    signal(pid, signal) {
      try {
        process.kill(pid, signal);
      } catch {
        /* gone already */
      }
    },
    killMany,
    killTree: (pid, opts) => killMany([{ pid, start: opts?.expectStart }]),
  };
}

let defaultTable: ProcessTable | null = null;

/** The process table of this platform. */
export function systemProcessTable(): ProcessTable {
  defaultTable ??= process.platform === "win32" ? windowsProcessTable() : posixTable();
  return defaultTable;
}

/** End a child this process started and still holds the handle of (never a pid from a file): used
 *  when the child's identity could not be read, so `endVerified` has nothing to check it against. */
export function killOwnChild(child: { kill(signal?: number | NodeJS.Signals): void }): void {
  try {
    child.kill("SIGKILL");
  } catch {
    /* already gone */
  }
}

/** Send `signal` to a child this process started and still holds the handle of (never a pid from a file): the agent's own process, and nothing it started. */
export function signalOwnChild(child: { kill(signal?: number | NodeJS.Signals): void }, signal: NodeJS.Signals): void {
  try {
    child.kill(signal);
  } catch {
    /* already gone */
  }
}

/**
 * Signal the process group of a child this process started as a group leader (`detached`) and still holds
 * the handle of. The caller checks, with no await in between, that the child has not exited: a group id is
 * never reused while any member lives, and the leader's pid is ours until it is reaped. Never a pid from a
 * file; those go through `endVerified`. Returns false when there was no such group.
 */
export function signalOwnGroup(leaderPid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(leaderPid) || leaderPid <= 1 || leaderPid === process.pid) return false;
  try {
    process.kill(-leaderPid, signal);
    return true;
  } catch {
    return false; // the group is gone
  }
}

/** Whether the process group `leaderPid` leads still has a member (`kill(-pgid, 0)`, which sends nothing). */
export function ownGroupExists(leaderPid: number): boolean {
  if (!Number.isInteger(leaderPid) || leaderPid <= 1 || leaderPid === process.pid) return false;
  try {
    process.kill(-leaderPid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // a member we may not signal is still a member
  }
}

// -- reading and ending -------------------------------------------------------------

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Read the identity of a pid; null when it isn't there, "lookup-failed" when the table couldn't say. */
export async function readProcId(
  pid: number,
  table: ProcessTable = systemProcessTable(),
): Promise<ProcId | null | "lookup-failed"> {
  const p = await table.read(pid);
  if (p === null || p === "lookup-failed") return p;
  return { pid: p.pid, start: p.start, cmd: p.cmd };
}

/**
 * A command line that is not the process's own yet: empty, or just the process name in parentheses (`(sh)`), which is what macOS's `ps`
 * prints for a process that has been created but whose arguments cannot be read yet. A pid recorded with that text never matches again:
 * the agent of a killed host was then waited on for 90 seconds and left running (T80a: a codex and an opencode agent, a gemini agent
 * found 41 minutes later).
 */
function cmdNotSettled(cmd: string): boolean {
  return cmd === "" || /^\([^()\s]+\)$/.test(cmd);
}

/** `readProcId`, trying again while the lookup fails or the process has no command line of its own yet. */
export async function readProcIdRetry(
  pid: number,
  table: ProcessTable = systemProcessTable(),
  tries = 5,
  delayMs = 40,
): Promise<ProcId | null | "lookup-failed"> {
  let last: ProcId | null | "lookup-failed" = "lookup-failed";
  for (let i = 0; i < tries; i += 1) {
    last = await readProcId(pid, table);
    if (last !== "lookup-failed" && !(last !== null && cmdNotSettled(last.cmd))) return last;
    if (i < tries - 1) await sleepMs(delayMs);
  }
  return last;
}

export interface EndVerifiedOptions {
  table?: ProcessTable;
  /** After SIGTERM, how long to wait before SIGKILL. Default 5 s. */
  termWaitMs?: number;
  /** When a check fails or can't be read, how long to wait for the pid to go. Default 90 s. */
  unverifiedWaitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * End this pid and nothing else: no descendants, no process group. For a recorded process whose children are not ours to end
   * (the login-item supervisor, whose core and agent hosts must outlive it). The three checks are the same. Hosts do not use it.
   */
  alone?: boolean;
}

export type EndVerifiedResult =
  /** It was not there (or the pid is now another process): nothing to do. */
  | { kind: "gone" }
  /** All three checks matched and the tree was ended; `killed` is how many needed SIGKILL. */
  | { kind: "ended"; descendants: number; killed: number }
  /** A check failed or couldn't be read, nothing was signalled, and the process went by itself. */
  | { kind: "went-by-itself" }
  /** A check failed or couldn't be read, nothing was signalled, and it was still there after the wait. */
  | { kind: "still-there"; reason: "cmd-differs" | "lookup-failed" | "survived" }
  /** The pid can never be signalled: not a real process id, pid 1 or this process itself. */
  | { kind: "refused"; reason: "unsafe-pid" };

export const TERM_WAIT_MS = 5_000;
export const UNVERIFIED_WAIT_MS = 90_000;
const END_POLL_MS = 100;
/** The least time SIGKILL is given to work before what is left is reported, whatever wait the caller asked for. */
const KILL_SETTLE_MS = 2_000;
/**
 * A process that ended and was not yet collected by its parent: it runs nothing, and nothing can kill it. Told by its
 * state; a command line is the process's own to write (N38), so it is asked only where a table has no state, and then only
 * in the shape `ps` itself writes for one.
 */
export const isZombie = (p: { cmd: string; state?: string }): boolean =>
  p.state !== undefined ? p.state.startsWith("Z") : /^(\[[^\]]*\] )?<defunct>$/.test(p.cmd);

function classifyIn(expected: ProcId, snap: readonly ProcInfo[]): ProcClass {
  const p = snap.find((x) => x.pid === expected.pid);
  return classifyProcess(expected, p ?? null);
}

/**
 * End a recorded process and everything under it (plan §3.5):
 *
 *  - gone: nothing to do.
 *  - pid, start time and command line all match: list its descendants with their start times,
 *    send SIGTERM, wait up to 5 seconds, then SIGKILL whatever still matches its own pid and
 *    start time. On Windows the verified pids are ended, the root first, by one command that re-checks each
 *    start time (never a tree kill), and what is left is read from one listing. What is still there
 *    after SIGKILL is reported as `still-there`, never as ended.
 *  - `alone`: only the pid, none of its descendants or group.
 *  - any check fails or can't be read: signal nothing; wait up to 90 seconds for the pid to go.
 *
 * The check and the signals use one snapshot of the process table and no await sits between them
 * (where the platform has `listSync`), so a pid that was reused after an earlier read is never
 * signalled. A pid that is not above 1 or is this process is refused.
 *
 * This is the only place a process id taken from a file is signalled.
 */
export async function endVerified(expected: ProcId, opts: EndVerifiedOptions = {}): Promise<EndVerifiedResult> {
  if (!Number.isInteger(expected.pid) || expected.pid <= 1 || expected.pid === process.pid) {
    return { kind: "refused", reason: "unsafe-pid" };
  }
  const table = opts.table ?? systemProcessTable();
  const termWait = opts.termWaitMs ?? TERM_WAIT_MS;
  const unverifiedWait = opts.unverifiedWaitMs ?? UNVERIFIED_WAIT_MS;
  const poll = opts.pollMs ?? END_POLL_MS;
  const sleep = opts.sleep ?? sleepMs;
  const now = opts.now ?? Date.now;

  const check = async (): Promise<ProcClass> => classifyProcess(expected, await table.read(expected.pid));

  /** Windows: end these verified pids in this order, each only while it still has its start time. */
  const endChecked = async (list: ReadonlyArray<ProcInfo>): Promise<void> => {
    if (table.killMany) return table.killMany(list.map((p) => ({ pid: p.pid, start: p.start })));
    for (const p of list) await table.killTree(p.pid, { expectStart: p.start });
  };

  // One deadline for the whole call: a check that goes unverified again after a match (the snapshot disagreeing with the read) does not
  // start the 90 seconds over.
  let unverifiedDeadline: number | null = null;
  /** A check failed or couldn't be read: signal nothing, wait for the pid to go. */
  const waitUnverified = async (from: ProcClass): Promise<EndVerifiedResult> => {
    unverifiedDeadline ??= now() + unverifiedWait;
    const deadline = unverifiedDeadline;
    let last = from;
    for (;;) {
      if (last === "gone" || last === "reused") return { kind: "went-by-itself" };
      // A read that failed (a loaded machine, a `ps` that timed out) and now matches all three checks is the process we were
      // asked to end: it is ended, not waited on for the rest of the 90 seconds and then left running for good.
      if (last === "match") return endMatched();
      if (now() >= deadline) return { kind: "still-there", reason: last === "lookup-failed" ? "lookup-failed" : "cmd-differs" };
      await sleep(poll);
      last = await check();
    }
  };

  const first = await check();
  if (first === "gone" || first === "reused") return { kind: "gone" };
  if (first !== "match") return waitUnverified(first);

  /** All three checks matched: decide from one snapshot, end the tree, verify it went. */
  async function endMatched(): Promise<EndVerifiedResult> {
    // The checks above were reads; what is signalled is decided from this one snapshot, and the
    // SIGTERMs follow it with no await in between.
    // (`listSync` is called inline: an async helper would put microtask turns between check and signal.)
    const snap = table.listSync ? table.listSync() : await table.list();
    if (snap === "lookup-failed") return waitUnverified("lookup-failed");
    const verdict = classifyIn(expected, snap);
    if (verdict === "gone" || verdict === "reused") return { kind: "gone" };
    if (verdict !== "match") return waitUnverified(verdict);
    const tree = opts.alone ? [] : treeOf(expected.pid, snap);
    if (process.platform === "win32") {
      // The root first, so a command cut short has ended what matters most, and never a tree kill: that would end whatever
      // hangs off a pid at kill time, not the processes the snapshot above verified. Each pid's start time is re-checked by
      // the command that kills it.
      await endChecked([{ pid: expected.pid, ppid: 0, start: expected.start, cmd: expected.cmd }, ...tree]);
    } else {
      for (const p of [...tree].reverse()) table.signal(p.pid, "SIGTERM"); // leaves first
      table.signal(expected.pid, "SIGTERM");
    }

    const alive = async (p: ProcInfo): Promise<boolean> => {
      const cur = await table.read(p.pid);
      // A read that failed says nothing: the process is still waited on.
      return cur === "lookup-failed" || (cur !== null && cur.start === p.start && !isZombie(cur));
    };
    /** Which of `list` is still the process it was. */
    const stillAlive = async (list: ProcInfo[]): Promise<ProcInfo[]> => {
      // Windows answers from one listing: a read per pid starts a PowerShell each. A listing that fails says nothing about
      // any of them, so all of them are still waited on.
      if (!table.listSync) {
        const cur = await table.list();
        if (cur === "lookup-failed") return list;
        return list.filter((p) => cur.some((x) => x.pid === p.pid && x.start === p.start && !isZombie(x)));
      }
      const next: ProcInfo[] = [];
      for (const p of list) if (await alive(p)) next.push(p);
      return next;
    };
    const rootInfo: ProcInfo = { pid: expected.pid, ppid: 0, start: expected.start, cmd: expected.cmd };
    let survivors: ProcInfo[] = [rootInfo, ...tree];
    const deadline = now() + termWait;
    while (survivors.length > 0 && now() < deadline) {
      await sleep(Math.min(poll, 50));
      survivors = await stillAlive(survivors);
    }
    let killed = 0;
    if (survivors.length > 0) {
      // SIGKILL: from a fresh snapshot, only what still has its own pid and start time, plus anything
      // that started under it meanwhile; signalled with no await after the check.
      const snap2 = table.listSync ? table.listSync() : await table.list();
      if (snap2 === "lookup-failed") return { kind: "still-there", reason: "lookup-failed" };
      const targets = new Map<number, ProcInfo>();
      for (const s of survivors) {
        const cur = snap2.find((x) => x.pid === s.pid);
        if (!cur || cur.start !== s.start) continue;
        targets.set(cur.pid, cur);
        if (!opts.alone) for (const d of treeOf(cur.pid, snap2)) targets.set(d.pid, d);
      }
      if (process.platform === "win32") {
        await endChecked([...targets.values()]);
      } else {
        for (const p of [...targets.values()].reverse()) table.signal(p.pid, "SIGKILL");
      }
      killed = targets.size;
      survivors = [...targets.values()];
      const killDeadline = now() + Math.max(termWait, KILL_SETTLE_MS);
      for (;;) {
        survivors = await stillAlive(survivors);
        if (survivors.length === 0) break;
        // S68: a kill that was skipped or refused, or a process stuck in the kernel: not ended, and the caller must not
        // hear that it was.
        if (now() >= killDeadline) return { kind: "still-there", reason: "survived" };
        await sleep(Math.min(poll, 50));
      }
    }
    return { kind: "ended", descendants: tree.length, killed };
  }
  return endMatched();
}

/** How long a host that is ending its own child keeps retrying a process list that cannot be read, before it ends the child by its handle. */
export const OWN_CHILD_LOOKUP_WAIT_MS = 5_000;

/**
 * End a child this process started and still holds the handle of, and what is under it: through `endVerified` when the process list
 * can be read. When it cannot (the list failed, or the identity no longer reads as the child's), the child is still ours and its pid
 * cannot have been reused while we hold the unreaped handle, so it is ended by the handle: SIGTERM, then SIGKILL after `termWaitMs`.
 * `endVerified` alone would wait for a process that never goes (CLAUDE.md: a stop that hangs forever is worse than one that
 * cannot see the children). Never for a pid read from a file.
 */
export async function endOwnChild(
  child: { kill(signal?: number | NodeJS.Signals): void; readonly exited: Promise<unknown> },
  expected: ProcId,
  opts: EndVerifiedOptions = {},
): Promise<EndVerifiedResult> {
  const result = await endVerified(expected, {
    ...opts,
    unverifiedWaitMs: Math.min(opts.unverifiedWaitMs ?? UNVERIFIED_WAIT_MS, OWN_CHILD_LOOKUP_WAIT_MS),
  });
  if (result.kind !== "still-there") return result;
  let exited = false;
  void child.exited.then(() => {
    exited = true;
  });
  signalOwnChild(child, "SIGTERM");
  const sleep = opts.sleep ?? sleepMs;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.termWaitMs ?? TERM_WAIT_MS);
  while (!exited && now() < deadline) await sleep(Math.min(opts.pollMs ?? END_POLL_MS, 50));
  if (!exited) killOwnChild(child);
  return result;
}
