import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Finding and ending the agent hosts a test left running (docs/plans/agent-host-claude-sdk.md T31, §3.5).
 *
 * A host is detached on purpose: it outlives the core that started it, so a test that starts one and ends by
 * crashing, by SIGKILL or by simply forgetting leaves a process (and the agent it holds) behind that no
 * temp-dir cleanup reaches. This module is how a run notices and ends those, and fails.
 *
 * Scope is the one rule that makes it safe to signal anything: a process counts only when it belongs to the
 * data folder of the test run, that is
 *   - a host: its command line carries `--data-dir <folder under the root>`, or
 *   - an agent: the identity (pid, start time and command line) recorded in a `hosts/<id>.json`
 *     (or the `launched` record of `hosts/<id>.log`) under the root, and the processes it started.
 * Before every signal the pid is read again and must still show the identity that was found, so a reused pid is
 * never touched. Nothing outside the root is ever looked at or signalled.
 *
 * The module runs under Node (Playwright workers, `playwright.config.ts`) and under Bun (the test preload), so
 * it uses `node:child_process` and `ps` itself instead of `host/process-tree.ts`, which imports Bun-only
 * spawning. It is POSIX only: on Windows it finds nothing (the host tests and specs skip there).
 */

export interface LeakedProcess {
  pid: number;
  role: "host" | "agent";
  /** Host id (`<id>.json`), when it is known. */
  hostId: string | null;
  cmd: string;
}

export interface SweepResult {
  /** Processes of the root that were still running when the grace period was over. */
  leaked: LeakedProcess[];
  /** Of `leaked`, the ones that could not be ended. */
  stillAlive: LeakedProcess[];
  /** The process table could not be read: nothing was checked. */
  lookupFailed: boolean;
}

export interface SweepOptions {
  /** How long processes get to leave by themselves (a deleted task stops its host a moment later). Default 2 s. */
  graceMs?: number;
  /** After SIGTERM, how long before SIGKILL. Default 5 s (a host's own `endVerified` wait). */
  termWaitMs?: number;
  /** After SIGKILL, how long to wait for the pid to be gone. Default 3 s. */
  killWaitMs?: number;
  /** Test seam: the process table. */
  table?: () => ProcRow[] | null;
  /** Test seam: the platform (default: this one). */
  platform?: NodeJS.Platform;
  /** Test seam: the signal sender. */
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
}

export interface ProcRow {
  pid: number;
  ppid: number;
  /** UTC `YYYY-MM-DDTHH:MM:SSZ`, the form a host writes in its state file. */
  start: string;
  cmd: string;
}

const DEFAULT_GRACE_MS = 2_000;
const DEFAULT_TERM_WAIT_MS = 5_000;
const DEFAULT_KILL_WAIT_MS = 3_000;
const POLL_MS = 50;
const MAX_STATE_BYTES = 1024 * 1024;
const MAX_LOG_HEAD_BYTES = 64 * 1024;
const MAX_SCAN_DEPTH = 5;

// -- the process table (same `ps` form as host/process-tree.ts) ----------------------------------------------

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function lstartToIso(lstart: string): string | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(lstart.trim());
  if (!m) return null;
  const month = MONTHS[m[1]!];
  if (month === undefined) return null;
  const d = new Date(Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])));
  return Number.isNaN(d.getTime()) ? null : `${d.toISOString().slice(0, 19)}Z`;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s?(.*)$/;

export function parsePs(text: string): ProcRow[] {
  const out: ProcRow[] = [];
  for (const raw of text.split("\n")) {
    const m = PS_LINE.exec(raw);
    const start = m ? lstartToIso(m[3]!) : null;
    if (m && start) out.push({ pid: Number(m[1]), ppid: Number(m[2]), start, cmd: m[4]!.trim() });
    else if (out.length > 0 && raw !== "") out[out.length - 1]!.cmd += `\n${raw}`;
  }
  return out;
}

function systemTable(platform: NodeJS.Platform): ProcRow[] | null {
  if (platform === "win32") return null;
  try {
    const text = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,lstart=,command="], {
      env: { LC_ALL: "C", LANG: "C", TZ: "UTC" }, // an absolute `ps` needs no PATH; a scrubbed environment cannot leak a token
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: 10_000,
    });
    const rows = parsePs(text);
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

function descendantsOf(root: number, rows: readonly ProcRow[]): ProcRow[] {
  const out: ProcRow[] = [];
  const seen = new Set<number>([root]);
  let frontier = [root];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const parent of frontier) {
      for (const p of rows) {
        if (p.ppid === parent && !seen.has(p.pid)) {
          seen.add(p.pid);
          out.push(p);
          next.push(p.pid);
        }
      }
    }
    frontier = next;
  }
  return out;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// -- what belongs to the root --------------------------------------------------------------------------------

interface RecordedProc {
  pid: number;
  start: string;
  cmd: string;
}

function asProcId(v: unknown): RecordedProc | null {
  if (typeof v !== "object" || v === null) return null;
  const p = v as Partial<RecordedProc>;
  return typeof p.pid === "number" && Number.isInteger(p.pid) && p.pid > 0 && typeof p.start === "string" && typeof p.cmd === "string"
    ? { pid: p.pid, start: p.start, cmd: p.cmd }
    : null;
}

function readSmall(file: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(Math.min(maxBytes, statSync(file).size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* closed */
      }
    }
  }
}

/** Every `hosts` folder under `root`, not following links, at most `MAX_SCAN_DEPTH` levels down. */
function hostsFolders(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue; // a link is not a directory here
      const full = path.join(dir, e.name);
      if (e.name === "hosts") out.push(full);
      else if (depth < MAX_SCAN_DEPTH) walk(full, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

interface RecordedAgent {
  hostId: string;
  agent: RecordedProc;
}

/** The agents recorded under `root`: from each `<id>.json`, else from the `launched` record at the head of `<id>.log`. */
function recordedAgents(root: string): RecordedAgent[] {
  const out: RecordedAgent[] = [];
  for (const dir of hostsFolders(root)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    const ids = new Set(names.filter((n) => /^[0-9a-f]{12}\.(json|log)$/.test(n)).map((n) => n.slice(0, 12)));
    for (const id of ids) {
      let agent: RecordedProc | null = null;
      const state = readSmall(path.join(dir, `${id}.json`), MAX_STATE_BYTES);
      if (state !== null) {
        try {
          agent = asProcId((JSON.parse(state) as { agent?: unknown }).agent);
        } catch {
          /* torn or foreign: the log is tried */
        }
      }
      if (agent === null) {
        const head = readSmall(path.join(dir, `${id}.log`), MAX_LOG_HEAD_BYTES);
        for (const line of head?.split("\n") ?? []) {
          if (!line.includes('"k":"launched"')) continue;
          try {
            agent = asProcId((JSON.parse(line) as { agent?: unknown }).agent);
          } catch {
            /* a torn last line */
          }
          if (agent !== null) break;
        }
      }
      if (agent !== null) out.push({ hostId: id, agent });
    }
  }
  return out;
}

const DATA_DIR_ARG = /(?:^|\s)--data-dir\s+(\S+)/;
const HOST_ID_ARG = /(?:^|\s)--id\s+([0-9a-f]{12})(?:\s|$)/;

/** The root as given and as the disk names it (`/tmp` is `/private/tmp` on macOS): a host's command line carries either. */
function rootNames(root: string): string[] {
  const abs = path.resolve(root);
  try {
    const real = realpathSync(abs);
    return real === abs ? [abs] : [abs, real];
  } catch {
    return [abs];
  }
}

function underRoot(p: string, roots: readonly string[]): boolean {
  const abs = path.resolve(p);
  return roots.some((root) => {
    const rel = path.relative(root, abs);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

/** The host processes whose command line names a data folder under `root`. */
function hostProcesses(rows: readonly ProcRow[], roots: readonly string[]): Array<ProcRow & { hostId: string | null }> {
  const out: Array<ProcRow & { hostId: string | null }> = [];
  for (const r of rows) {
    if (r.pid === process.pid) continue;
    const dir = DATA_DIR_ARG.exec(r.cmd)?.[1];
    if (dir === undefined || !underRoot(dir, roots)) continue;
    // `--data-dir` is also an argument of the core's own CLI: a host has `--id <12 hex>` beside it (`entry.ts`).
    if (!HOST_ID_ARG.test(r.cmd)) continue;
    out.push({ ...r, hostId: HOST_ID_ARG.exec(r.cmd)?.[1] ?? null });
  }
  return out;
}

function sameProcess(a: ProcRow, b: ProcRow | undefined): boolean {
  return b !== undefined && a.pid === b.pid && a.start === b.start && a.cmd === b.cmd;
}

/** What belongs to `root` in this table: its hosts, the agents they recorded and what those started. */
function findLeaks(rows: readonly ProcRow[], root: string): Array<LeakedProcess & { row: ProcRow }> {
  const out = new Map<number, LeakedProcess & { row: ProcRow }>();
  for (const h of hostProcesses(rows, rootNames(root))) {
    out.set(h.pid, { pid: h.pid, role: "host", hostId: h.hostId, cmd: h.cmd, row: h });
  }
  for (const { hostId, agent } of recordedAgents(root)) {
    const row = rows.find((r) => r.pid === agent.pid);
    if (!row || row.start !== agent.start || row.cmd !== agent.cmd) continue; // gone, or the pid is someone else's now
    for (const r of [row, ...descendantsOf(row.pid, rows)]) {
      if (!out.has(r.pid)) out.set(r.pid, { pid: r.pid, role: "agent", hostId, cmd: r.cmd, row: r });
    }
  }
  return [...out.values()];
}

// -- the sweep -----------------------------------------------------------------------------------------------

/**
 * Wait `graceMs` for the processes of `root` to leave by themselves, then end the rest: SIGTERM (a host ends its
 * agent on it), `termWaitMs` later SIGKILL. Returns what was still there after the grace period. Never throws.
 */
export function sweepHostsUnder(root: string, opts: SweepOptions = {}): SweepResult {
  const platform = opts.platform ?? process.platform;
  const table = opts.table ?? (() => systemTable(platform));
  const signal =
    opts.signal ??
    ((pid: number, sig: "SIGTERM" | "SIGKILL"): void => {
      try {
        process.kill(pid, sig);
      } catch {
        /* gone already */
      }
    });
  const absRoot = path.resolve(root);
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const termWaitMs = opts.termWaitMs ?? DEFAULT_TERM_WAIT_MS;
  const killWaitMs = opts.killWaitMs ?? DEFAULT_KILL_WAIT_MS;

  // Windows has no process table to read (no host tests run there, T86 owns them): there is nothing to check, which
  // is not a failed lookup. A caller-supplied table is always used.
  if (opts.table === undefined && platform === "win32") {
    return { leaked: [], stillAlive: [], lookupFailed: false };
  }
  let rows = table();
  if (rows === null) return { leaked: [], stillAlive: [], lookupFailed: true };
  let found = findLeaks(rows, absRoot);
  const deadline = Date.now() + graceMs;
  while (found.length > 0 && Date.now() < deadline) {
    sleepSync(POLL_MS);
    rows = table();
    if (rows === null) return { leaked: [], stillAlive: [], lookupFailed: true };
    found = findLeaks(rows, absRoot);
  }
  if (found.length === 0) return { leaked: [], stillAlive: [], lookupFailed: false };

  const leaked: LeakedProcess[] = found.map(({ row: _row, ...p }) => p);
  // Identity is read again from a fresh table right before each signal.
  const stillThere = (): Array<LeakedProcess & { row: ProcRow }> => {
    const now = table();
    if (now === null) return found; // cannot tell: treat as alive, and do not signal blind
    const byPid = new Map(now.map((r) => [r.pid, r] as const));
    return found.filter((f) => sameProcess(f.row, byPid.get(f.pid)));
  };
  const signalAlive = (sig: "SIGTERM" | "SIGKILL"): void => {
    const now = table();
    if (now === null) return;
    const byPid = new Map(now.map((r) => [r.pid, r] as const));
    // hosts first: a host ends its own agent on SIGTERM; the agent's tree is signalled too, for a host that is gone
    for (const f of [...found].sort((a, b) => (a.role === b.role ? 0 : a.role === "host" ? -1 : 1))) {
      if (sameProcess(f.row, byPid.get(f.pid))) signal(f.pid, sig);
    }
  };
  const waitGone = (ms: number): boolean => {
    const end = Date.now() + ms;
    for (;;) {
      if (stillThere().length === 0) return true;
      if (Date.now() >= end) return false;
      sleepSync(POLL_MS);
    }
  };

  signalAlive("SIGTERM");
  if (!waitGone(termWaitMs)) {
    signalAlive("SIGKILL");
    waitGone(killWaitMs);
  }
  const alive = new Set(stillThere().map((f) => f.pid));
  return { leaked, stillAlive: leaked.filter((l) => alive.has(l.pid)), lookupFailed: false };
}

/** A message that names what leaked, for a thrown error or a stderr line. */
export function describeLeaks(root: string, result: SweepResult): string {
  const lines = result.leaked.map((l) => {
    const ended = result.stillAlive.some((s) => s.pid === l.pid) ? "STILL RUNNING" : "ended";
    return `  - ${l.role} pid ${l.pid}${l.hostId ? ` (host ${l.hostId})` : ""}, ${ended}: ${l.cmd.slice(0, 160)}`;
  });
  return (
    `${result.leaked.length} agent host process(es) of the test data folder ${root} were still running when the test ended ` +
    `(a test must stop every host it starts):\n${lines.join("\n")}`
  );
}

/** `sweepHostsUnder`, then a throw when anything leaked (or could not be checked). */
export function assertNoLeakedHosts(root: string, opts: SweepOptions = {}): void {
  const result = sweepHostsUnder(root, opts);
  if (result.lookupFailed) {
    throw new Error(`could not read the process table to check ${root} for leaked agent hosts`);
  }
  if (result.leaked.length > 0) throw new Error(describeLeaks(root, result));
}
