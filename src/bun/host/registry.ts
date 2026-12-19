// The core's answer to "is this host alive?" and everything that touches a host's files from the
// core side (docs/plans/agent-host-claude-sdk.md §3.2, §3.5, §7.2 "Forced end", P18, §7.1):
//
//   hostLiveness      the §3.2 table, row for row
//   listHosts         the hosts in `<dataDir>/hosts` (ids from `.json`, `.launch`, `.log`)
//   readHostState     `<id>.json` through the no-follow helpers, with owner and mode checks
//   stopHost          `stop` over the socket; with `force` the forced end of the §7.2 footnote
//   endLeftovers      §3.5 for an agent whose host is gone
//   cleanupHostFiles  P18: delete a host's files once it has exited and its runs have settled
//
// Rules this file keeps:
//  - A process id from a file is signalled only through `endVerified` (process-tree.ts), which needs
//    pid, start time and command line to match. This file never signals anything itself.
//  - Every read of a file an agent could have replaced uses `openReadNoFollow`; a link, a file that
//    is not ours, or one readable by others is refused. The mode check is skipped on Windows (F24).
//  - The key and the contents of `.launch` and `.json` are never logged or put in an error.
//  - Everything that waits has a bound. Nothing here blocks the main thread beyond small file reads.
//  - A connection to a host replaces the one before it ("the newest valid connection wins", §3.1
//    rule 2). A probe is a `hello` with `probe: true`, which the host answers and closes without
//    replacing anyone, so it can be made while another core holds the connection. The process-local
//    link table (`setLocalHostLink`) is what the client registers; `hostLiveness` and `stopHost` use
//    it instead of dialling when this process already holds the link.

import { closeSync, fstatSync, readFileSync } from "node:fs";
import { lstat, open, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { openReadNoFollow } from "../no-follow.ts";
import { forEachHostRecord } from "./log.ts";
import { hostPaths, hostsDir, socketPathFor } from "./paths.ts";
import {
  TERM_WAIT_MS,
  UNVERIFIED_WAIT_MS,
  classifyProcess,
  endVerified,
  readProcId,
  readProcIdRetry,
  systemProcessTable,
  type EndVerifiedResult,
  type ProcClass,
  type ProcInfo,
  type ProcessTable,
  isZombie,
} from "./process-tree.ts";
import {
  HOST_PROTOCOL,
  encodeCoreMessage,
  isHostId,
  parseEndpoint,
  parseMessage,
  type Endpoint,
  type HostCommand,
  type HostLaunch,
  type HostMode,
  type HostRecord,
  type HostState,
  type ProcId,
} from "./protocol.ts";

/** §3.2: with no `.json`, a launch younger than this is "starting". */
export const STARTING_GRACE_MS = 30_000;
/** How long a probe waits for `ready`. */
export const PROBE_TIMEOUT_MS = 2_000;
/** §7.2 footnote: how long a forced end waits for an answer to `stop`. */
export const FORCE_ANSWER_WAIT_MS = 2_000;
/** A state or launch file larger than this is not read. */
const MAX_HOST_FILE_BYTES = 16 * 1024 * 1024;
/** A log larger than this is not read just to look for a `fail` record. */
const MAX_FAIL_PROBE_LOG_BYTES = 64 * 1024;

const HOST_MODES: readonly string[] = ["claude-sdk", "acp", "oneshot", "server"];
const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** How often `endHostLeftovers` reads a host log again while it cannot be read (N56). */
const UNREADABLE_LOG_POLL_MS = 250;

// -- reading state ------------------------------------------------------------------------------------

export type ReadHostStateResult =
  | { kind: "ok"; state: HostState }
  | { kind: "missing" }
  /** There is a file, but it is not a state file we can trust: a link, someone else's, readable by
   *  others, too large or malformed. `reason` names the check, never the contents. */
  | { kind: "unreadable"; reason: string };

function isProcId(v: unknown): v is ProcId {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Partial<ProcId>;
  return typeof p.pid === "number" && Number.isInteger(p.pid) && p.pid > 0 && typeof p.start === "string" && typeof p.cmd === "string";
}

/** Read a small file of ours through `openReadNoFollow`; a string is the reason it was refused. */
function readOwnFile(file: string): { text: string } | { missing: true } | { refused: string } {
  let fd: number;
  try {
    fd = openReadNoFollow(file, { maxBytes: MAX_HOST_FILE_BYTES });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { missing: true };
    return { refused: code ?? "unreadable" };
  }
  try {
    if (process.platform !== "win32") {
      const st = fstatSync(fd);
      const uid = process.getuid?.();
      if (uid !== undefined && st.uid !== uid) return { refused: "not-owner" };
      if ((st.mode & 0o077) !== 0) return { refused: "mode" };
    }
    return { text: readFileSync(fd, "utf8") };
  } catch {
    return { refused: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

/** `<id>.json`, read without following a link and checked for owner and mode (not on Windows, F24). */
export function readHostState(dataDir: string, id: string): ReadHostStateResult {
  const file = hostPaths(dataDir, id).state;
  const r = readOwnFile(file);
  if ("missing" in r) return { kind: "missing" };
  if ("refused" in r) return { kind: "unreadable", reason: r.refused };
  let v: unknown;
  try {
    v = JSON.parse(r.text);
  } catch {
    return { kind: "unreadable", reason: "not-json" };
  }
  if (typeof v !== "object" || v === null) return { kind: "unreadable", reason: "not-object" };
  const s = v as Partial<HostState>;
  if (s.v !== 1 || s.id !== id) return { kind: "unreadable", reason: "wrong-id" };
  if (typeof s.key !== "string" || s.key.length < 16) return { kind: "unreadable", reason: "no-key" };
  if (typeof s.mode !== "string" || !HOST_MODES.includes(s.mode)) return { kind: "unreadable", reason: "mode-unknown" };
  if (parseEndpoint(s.endpoint) === null) return { kind: "unreadable", reason: "endpoint" };
  if (!isProcId(s.host)) return { kind: "unreadable", reason: "host-id" };
  if (s.agent !== null && !isProcId(s.agent)) return { kind: "unreadable", reason: "agent-id" };
  return {
    kind: "ok",
    state: {
      v: 1,
      id,
      key: s.key,
      mode: s.mode as HostMode,
      endpoint: s.endpoint as string,
      taskId: typeof s.taskId === "string" ? s.taskId : null,
      runId: typeof s.runId === "string" ? s.runId : null,
      host: s.host,
      agent: s.agent,
      driver: s.driver,
    },
  };
}

/** The task id of a host whose `.launch` is still there (it has no `.json` yet). Null when it can't be read. */
export function readLaunchTaskId(dataDir: string, id: string): string | null {
  const r = readOwnFile(hostPaths(dataDir, id).launch);
  if (!("text" in r)) return null;
  try {
    const l = JSON.parse(r.text) as Partial<HostLaunch>;
    return typeof l.taskId === "string" ? l.taskId : null;
  } catch {
    return null;
  }
}

/**
 * What `pick` finds in host `id`'s log: null when it has no such record or there is no log, "unreadable" when there is one
 * that could not be read, which says nothing about what the host started (N37).
 */
function firstInLog<T>(dataDir: string, id: string, pick: (rec: HostRecord) => T | null): T | null | "unreadable" {
  const stop = new Error("found");
  let found: T | null = null;
  try {
    forEachHostRecord(hostPaths(dataDir, id).log, (rec) => {
      found = pick(rec);
      if (found !== null) throw stop; // the record is near the start of the log: don't read the rest
    });
  } catch (e) {
    if (e !== stop && (e as NodeJS.ErrnoException).code !== "ENOENT") return "unreadable";
  }
  return found;
}

const launchedAgent = (rec: HostRecord): ProcId | null => (rec.k === "launched" ? rec.agent : null);
const spawnedRecord = (rec: HostRecord): { pid: number; cmd: string; at: number } | null => (rec.k === "spawned" ? { pid: rec.pid, cmd: rec.cmd, at: rec.at } : null);

/**
 * The agent's identity: the state file's `agent`, else the first `launched` record of the log. `"unreadable"` when the state
 * file names no agent and a log that exists could not be read: whether the host launched one is not known (N55).
 */
export function readAgentProcIdOrUnreadable(dataDir: string, id: string): ProcId | null | "unreadable" {
  const st = readHostState(dataDir, id);
  if (st.kind === "ok" && st.state.agent) return st.state.agent;
  return firstInLog(dataDir, id, launchedAgent);
}

/** The agent's identity: the state file's `agent`, else the first `launched` record of the log; null when neither can be read. */
export function readAgentProcId(dataDir: string, id: string): ProcId | null {
  const found = readAgentProcIdOrUnreadable(dataDir, id);
  return found === "unreadable" ? null : found;
}

/** What the `spawned` record says: the agent's pid and command, and when the host wrote it. Null when there is none. */
export function readSpawnedAgent(dataDir: string, id: string): { pid: number; cmd: string; at: number } | null {
  const found = firstInLog(dataDir, id, spawnedRecord);
  return found === "unreadable" ? null : found;
}

/** The start time of a process (UTC ISO seconds) is within the few seconds a `spawned` record leaves room for. */
const SPAWN_START_BEFORE_MS = 3_000;
const SPAWN_START_AFTER_MS = 1_000;

/** `actual` is what `ps` prints for the process the host spawned as `recorded` (the argv joined): the same text, or an interpreter in front of a script. */
function sameSpawnedCommand(recorded: string, actual: string): boolean {
  if (recorded === actual) return true;
  const space = recorded.indexOf(" ");
  return space > 0 && actual.endsWith(recorded.slice(space));
}

/**
 * The identity of an agent whose host died between spawning it and writing `launched` (up to 400 ms): the pid of the
 * `spawned` record, read from the process table now. It counts only when the process started within seconds of the
 * record and its command line is the one spawned; anything else is another process that has the number now.
 */
export async function spawnedAgentProcId(dataDir: string, id: string, table: ProcessTable = systemProcessTable()): Promise<ProcId | null> {
  const spawned = readSpawnedAgent(dataDir, id);
  if (!spawned) return null;
  const now = await readProcIdRetry(spawned.pid, table, 3, 40);
  if (now === null || now === "lookup-failed") return null;
  const startMs = Date.parse(now.start);
  if (Number.isNaN(startMs) || startMs < spawned.at - SPAWN_START_BEFORE_MS || startMs > spawned.at + SPAWN_START_AFTER_MS) return null;
  return sameSpawnedCommand(spawned.cmd, now.cmd) ? now : null;
}

/**
 * The agent of host `id` to end: the identity the host recorded, else the process its `spawned` record names (see
 * `spawnedAgentProcId`). `"unreadable"` when a log that exists could not be read: it says nothing about what the host
 * started, so the caller must not take it for "no agent" (N37).
 */
async function agentToEnd(dataDir: string, id: string, table?: ProcessTable): Promise<ProcId | null | "unreadable"> {
  const launched = readAgentProcIdOrUnreadable(dataDir, id);
  if (launched === "unreadable") return "unreadable";
  if (launched) return launched;
  if (firstInLog(dataDir, id, spawnedRecord) === "unreadable") return "unreadable";
  return await spawnedAgentProcId(dataDir, id, table);
}

/**
 * S53: whether the agent of host `id` is verified gone: no process has its recorded pid and start time (or the one that
 * does is a zombie), or the host never started one. False while it may still be working, a lookup that cannot be made
 * included. A dead host, and a forced end that only `released` one, prove nothing about its agent.
 */
export async function hostAgentGone(dataDir: string, id: string, table: ProcessTable = systemProcessTable()): Promise<boolean> {
  const recorded = readAgentProcId(dataDir, id);
  if (recorded) {
    const now = await table.read(recorded.pid); // the whole row: a zombie is told by its state (N38)
    if (now === "lookup-failed") return false;
    const c = classifyProcess(recorded, now);
    return c === "gone" || c === "reused" || (now !== null && isZombie(now));
  }
  const spawned = firstInLog(dataDir, id, spawnedRecord);
  if (spawned === "unreadable") return false;
  if (!spawned) return true;
  const now = await readProcIdRetry(spawned.pid, table, 3, 40);
  if (now === "lookup-failed") return false;
  if (now === null || isZombie(now)) return true;
  const startMs = Date.parse(now.start);
  if (!Number.isNaN(startMs) && (startMs < spawned.at - SPAWN_START_BEFORE_MS || startMs > spawned.at + SPAWN_START_AFTER_MS)) return true;
  return !sameSpawnedCommand(spawned.cmd, now.cmd);
}

// -- listing --------------------------------------------------------------------------------------------

export interface HostListing {
  id: string;
  hasState: boolean;
  hasLaunch: boolean;
  hasLog: boolean;
}

const HOST_FILE = /^([0-9a-f]{12})\.(json|launch|log)$/;

/**
 * Every host with a `.json`, `.launch` or `.log` in `<dataDir>/hosts`, sorted by id. Files that
 * aren't named like a host's, and anything that is a link or not a regular file, are ignored; a
 * `hosts` folder that is itself a link lists nothing.
 */
export async function listHosts(dataDir: string): Promise<HostListing[]> {
  const dir = hostsDir(dataDir);
  try {
    if (!(await lstat(dir)).isDirectory()) return [];
  } catch {
    return [];
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const byId = new Map<string, HostListing>();
  for (const name of names) {
    const m = HOST_FILE.exec(name);
    if (!m) continue;
    try {
      if (!(await lstat(path.join(dir, name))).isFile()) continue; // a link or a folder is not a host file
    } catch {
      continue;
    }
    const id = m[1]!;
    const entry = byId.get(id) ?? { id, hasState: false, hasLaunch: false, hasLog: false };
    if (m[2] === "json") entry.hasState = true;
    else if (m[2] === "launch") entry.hasLaunch = true;
    else entry.hasLog = true;
    byId.set(id, entry);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export interface HostsOfTask {
  /** Hosts whose `.json` (or, while they have none, `.launch`) names the task. */
  owned: string[];
  /** Hosts whose task can't be told: a state or launch file that can't be read (a Windows rename caught
   *  half-way, a planted or broken file), or a fresh log with neither `.json` nor `.launch` (the host has
   *  deleted its launch file and not yet written its state, about half a second). A launch for any task
   *  treats these as unverified until the process list says no process holds their id. */
  ambiguous: string[];
}

/** Sort the listed hosts into those that belong to `taskId` and those that might (see `HostsOfTask`). */
export async function findHostsOfTask(dataDir: string, taskId: string, opts: { now?: () => number; freshMs?: number } = {}): Promise<HostsOfTask> {
  const now = opts.now ?? Date.now;
  const freshMs = opts.freshMs ?? STARTING_GRACE_MS;
  const owned: string[] = [];
  const ambiguous: string[] = [];
  for (const h of await listHosts(dataDir)) {
    let owner: string | null | undefined; // undefined: can't tell
    if (h.hasState) {
      const st = readHostState(dataDir, h.id);
      owner = st.kind === "ok" ? st.state.taskId : undefined;
    } else if (h.hasLaunch) {
      owner = readLaunchTaskId(dataDir, h.id) ?? undefined;
    } else if (h.hasLog) {
      const t = await youngestFileMs(dataDir, h.id);
      owner = t !== null && now() - t < freshMs ? undefined : null; // a log that is not fresh belongs to a host that has ended
    } else {
      owner = null;
    }
    if (owner === taskId) owned.push(h.id);
    else if (owner === undefined) ambiguous.push(h.id);
  }
  return { owned, ambiguous };
}

// -- the sockets -------------------------------------------------------------------------------------------

/** Connect to a host's endpoint within `timeoutMs`; a socket that arrives late is closed. */
export async function dialEndpoint(ep: Endpoint, handlers: Bun.SocketHandler<undefined>, timeoutMs: number): Promise<Bun.Socket<undefined>> {
  const attempt: Promise<Bun.Socket<undefined>> =
    ep.kind === "unix"
      ? Bun.connect({ unix: ep.path, socket: handlers })
      : Bun.connect({ hostname: ep.host, port: ep.port, socket: handlers });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("connect timed out"));
    }, timeoutMs);
  });
  attempt.then(
    (s) => {
      if (timedOut) s.end();
    },
    () => {},
  );
  try {
    return await Promise.race([attempt, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Does a host listening on `ep` accept `key`? Says a `probe` hello and waits for `ready`. The host answers a probe and
 * closes it without replacing the connection another core holds, so asking never evicts anyone (T33: two cores meeting
 * on a host used to take it from each other).
 */
export async function probeHost(ep: Endpoint, key: string, timeoutMs = PROBE_TIMEOUT_MS): Promise<boolean> {
  let socket: Bun.Socket<undefined> | null = null;
  let settle!: (ok: boolean) => void;
  const answer = new Promise<boolean>((r) => {
    settle = r;
  });
  let buf = "";
  const handlers: Bun.SocketHandler<undefined> = {
    data(_s, data) {
      buf += data.toString("utf8");
      if (buf.length > 64 * 1024) return settle(false);
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const msg = parseMessage(buf.slice(0, nl));
      settle(msg?.t === "ready");
    },
    close() {
      settle(false);
    },
    error() {
      settle(false);
    },
    connectError() {
      settle(false);
    },
  };
  const timer = setTimeout(() => settle(false), timeoutMs);
  try {
    socket = await dialEndpoint(ep, handlers, timeoutMs);
    socket.write(encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key, afterSeq: Number.MAX_SAFE_INTEGER, probe: true }));
    return await answer;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    try {
      socket?.end();
    } catch {
      /* closed */
    }
  }
}

/** A way to send a command over a connection this process already holds. */
export interface LocalHostLink {
  send(cmd: HostCommand): Promise<void>;
}

const localLinks = new Map<string, LocalHostLink>();

/** The client calls this when its connection to `id` is ready (a link) and when it ends (null). */
export function setLocalHostLink(id: string, link: LocalHostLink | null): void {
  if (link) localLinks.set(id, link);
  else localLinks.delete(id);
}

// -- §3.2: is it alive? -----------------------------------------------------------------------------------

export type HostLivenessKind = "alive" | "unknown" | "dead";
export type HostLivenessReason =
  | "connected" // a connection with the key was accepted (or this process holds one)
  | "process-matches" // no connection, but pid, start time and command line match
  | "process-gone" // the pid is gone, or has another start time
  | "process-differs" // same pid and start time, another command line
  | "lookup-failed" // the process lookup itself failed
  | "starting" // no `.json`, and the launch is under 30 s old
  | "failed-to-start" // no `.json`, and the log says `fail`: the agent never started
  | "id-in-command-line" // no `.json`, 30 s or more, and a process has the host id in its command line
  | "no-process"; // no `.json`, 30 s or more, and no process has it

export interface HostLiveness {
  kind: HostLivenessKind;
  reason: HostLivenessReason;
  /** From the state file when it could be read. */
  taskId: string | null;
  runId: string | null;
  mode: HostMode | null;
}

export interface LivenessOptions {
  table?: ProcessTable;
  now?: () => number;
  /** The caller has just failed to connect: skip the connection attempt. */
  connectFailed?: boolean;
  probeTimeoutMs?: number;
  /** How young a host's newest file may be for a host with no usable state file to count as still `starting`; 0 turns the wait off. */
  startingGraceMs?: number;
  /** Where the fallback socket folder is; tests only (`socketPathFor`). */
  tmpBase?: string;
}

const NO_INFO = { taskId: null, runId: null, mode: null } as const;

function matchesHostId(cmd: string, id: string): boolean {
  let from = 0;
  for (;;) {
    const at = cmd.indexOf(id, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : cmd[at - 1]!;
    const after = cmd[at + id.length] ?? "";
    if (!/[0-9a-f]/.test(before) && !/[0-9a-f]/.test(after)) return true;
    from = at + 1;
  }
}

/** The mtime of the youngest of the host's files, in ms; null when none of them is there. */
async function youngestFileMs(dataDir: string, id: string): Promise<number | null> {
  const p = hostPaths(dataDir, id);
  let youngest: number | null = null;
  for (const file of [p.launch, p.log, p.state]) {
    try {
      const st = await lstat(file);
      if (!st.isFile()) continue;
      youngest = youngest === null ? st.mtimeMs : Math.max(youngest, st.mtimeMs);
    } catch {
      /* not there */
    }
  }
  return youngest;
}

/** A log that is small and holds a `fail` record: the host said the agent never started. */
async function logSaysFail(logPath: string): Promise<boolean> {
  try {
    const st = await lstat(logPath);
    if (!st.isFile() || st.size > MAX_FAIL_PROBE_LOG_BYTES) return false;
    let fail = false;
    forEachHostRecord(logPath, (rec) => {
      if (rec.k === "fail") fail = true;
    });
    return fail;
  } catch {
    return false;
  }
}

/** Create the cancel marker (exclusively, 0600, without following a link; one that is already there is as good). */
async function placeCancelMarker(file: string): Promise<void> {
  try {
    const fh = await open(file, "wx", 0o600);
    await fh.close();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

async function removeIfPresent(file: string): Promise<void> {
  try {
    await unlink(file); // never follows a link
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

function fromClass(c: ProcClass, info: Pick<HostLiveness, "taskId" | "runId" | "mode">): HostLiveness {
  switch (c) {
    case "match":
      return { kind: "unknown", reason: "process-matches", ...info };
    case "gone":
    case "reused":
      return { kind: "dead", reason: "process-gone", ...info };
    case "cmd-differs":
      return { kind: "dead", reason: "process-differs", ...info };
    case "lookup-failed":
      return { kind: "unknown", reason: "lookup-failed", ...info };
  }
}

/**
 * The table of plan §3.2:
 *
 *   connects, key accepted ................................ alive
 *   no connection, pid + start time + command line match ... unknown (retry with backoff)
 *   no connection, process gone or start/command differs ... dead
 *   no connection, the lookup itself failed ................ unknown
 *   no `.json`, launch under 30 s old ...................... unknown (starting)
 *   no `.json`, 30 s or more, a process has the host id .... unknown
 *   no `.json`, 30 s or more, none has it .................. dead; a stray `.launch` is deleted
 *
 * One refinement: a log that holds a `fail` record is dead at once, with or
 * without a `.json` state file (a failed host may still be exiting after it
 * wrote the record). Only the host writes `fail`, just before it ends with no
 * agent, so waiting out the 30 s or refusing the next launch would only keep a
 * failed start from being tried again.
 */
export async function hostLiveness(dataDir: string, id: string, opts: LivenessOptions = {}): Promise<HostLiveness> {
  if (!isHostId(id)) throw new Error(`invalid host id: ${JSON.stringify(id)}`);
  const table = opts.table ?? systemProcessTable();
  const now = opts.now ?? Date.now;
  const st = readHostState(dataDir, id);

  if (st.kind === "ok") {
    const { state } = st;
    const info = { taskId: state.taskId, runId: state.runId, mode: state.mode };
    const paths = hostPaths(dataDir, id);
    if (state.agent === null && await logSaysFail(paths.log)) {
      await removeIfPresent(paths.launch);
      return { kind: "dead", reason: "failed-to-start", ...info };
    }
    if (localLinks.has(id)) return { kind: "alive", reason: "connected", ...info };
    if (!opts.connectFailed) {
      const ep = parseEndpoint(state.endpoint);
      if (ep && (await probeHost(ep, state.key, opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS))) {
        return { kind: "alive", reason: "connected", ...info };
      }
    }
    if (!Number.isInteger(state.host.pid) || state.host.pid <= 0) return { kind: "dead", reason: "process-gone", ...info };
    return fromClass(classifyProcess(state.host, await readProcId(state.host.pid, table)), info);
  }

  // No usable `.json`.
  const paths = hostPaths(dataDir, id);
  if (await logSaysFail(paths.log)) {
    await removeIfPresent(paths.launch);
    return { kind: "dead", reason: "failed-to-start", ...NO_INFO };
  }
  const youngest = await youngestFileMs(dataDir, id);
  const age = youngest === null ? Number.POSITIVE_INFINITY : now() - youngest;
  // A grace of 0 is no grace at all (the process list decides). It is not `age < 0`: a file written in this very millisecond
  // can carry an mtime a fraction of a millisecond past `Date.now()`, which would read as "starting".
  const grace = opts.startingGraceMs ?? STARTING_GRACE_MS;
  if (grace > 0 && age < grace) return { kind: "unknown", reason: "starting", ...NO_INFO };
  const procs = await table.list();
  if (procs === "lookup-failed") return { kind: "unknown", reason: "lookup-failed", ...NO_INFO };
  if (procs.some((p: ProcInfo) => p.pid !== process.pid && matchesHostId(p.cmd, id))) {
    return { kind: "unknown", reason: "id-in-command-line", ...NO_INFO };
  }
  await removeIfPresent(paths.launch);
  return { kind: "dead", reason: "no-process", ...NO_INFO };
}

// -- §3.5: ending leftovers ----------------------------------------------------------------------------------

export interface EndLeftoversOptions {
  table?: ProcessTable;
  /** After SIGTERM, how long before SIGKILL. Default 5 s. */
  termWaitMs?: number;
  /** How long to wait for a pid whose checks failed or couldn't be read. Default 90 s. */
  unverifiedWaitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** A caller that asks again and again: what could not be ended was noted by its first ask (S73). */
  quiet?: boolean;
}

/**
 * §3.5 for the agent of a host that is gone: nothing to do when the agent is gone; with all three
 * checks matching, its tree gets SIGTERM, 5 s, then SIGKILL; when a check fails or can't be read,
 * nothing is signalled and this waits up to 90 s for the pid to go (F10: `claude` exits by itself).
 * A resume of the conversation waits for the returned promise.
 */
export async function endLeftovers(agent: ProcId | null, opts: EndLeftoversOptions = {}): Promise<EndVerifiedResult> {
  if (agent === null) return { kind: "gone" };
  const result = await endVerified(agent, {
    table: opts.table,
    termWaitMs: opts.termWaitMs ?? TERM_WAIT_MS,
    unverifiedWaitMs: opts.unverifiedWaitMs ?? UNVERIFIED_WAIT_MS,
    pollMs: opts.pollMs,
    sleep: opts.sleep,
    now: opts.now,
  });
  if (result.kind === "still-there" && !opts.quiet) {
    // Noted without the command line (F38 and the trust rules: it can hold secrets).
    console.warn(`[host] a leftover agent process (pid ${agent.pid}) could not be verified and is still running (${result.reason})`);
  } else if (result.kind === "refused" && !opts.quiet) {
    console.warn(`[host] a leftover agent process id (${result.reason}) was refused`);
  }
  return result;
}

/** `endLeftovers` for host `id`: its agent is read from the state file or the `launched` record, else from the `spawned` record. */
export async function endHostLeftovers(dataDir: string, id: string, opts: EndLeftoversOptions = {}): Promise<EndVerifiedResult> {
  let agent = await agentToEnd(dataDir, id, opts.table);
  // A log that could not be read: whether an agent is left is not known, which is not "gone" (N37). It gets the wait an agent
  // that cannot be verified gets (§3.5 rule 4), spent reading the log again (an EMFILE passes); only then is it still-there (N56).
  if (agent === "unreadable") {
    const now = opts.now ?? Date.now;
    const sleep = opts.sleep ?? sleepMs;
    const deadline = now() + (opts.unverifiedWaitMs ?? UNVERIFIED_WAIT_MS);
    while (agent === "unreadable") {
      if (now() >= deadline) return { kind: "still-there", reason: "lookup-failed" };
      await sleep(Math.min(opts.pollMs ?? UNREADABLE_LOG_POLL_MS, Math.max(1, deadline - now())));
      agent = await agentToEnd(dataDir, id, opts.table);
    }
  }
  return endLeftovers(agent, opts);
}

// -- stopping --------------------------------------------------------------------------------------------------

export interface StopHostOptions {
  /** The forced end of §7.2 footnote 1. Default false. */
  force?: boolean;
  table?: ProcessTable;
  /** How long to wait for `ack` of `stop`: 2 s when forced, else 10 s. */
  answerWaitMs?: number;
  /** How long to wait for the host to exit after `stop` was acknowledged: 5 s when forced, else 15 s. */
  exitWaitMs?: number;
  pollMs?: number;
  /** A command id for `stop`; default fresh. */
  commandId?: string;
  /** Test seam: runs right after the cancel marker is written and before `.json` is looked at again. */
  afterCancelMarker?: () => void;
  tmpBase?: string;
}

export type StopHostResult =
  /** There was nothing running: no usable state file and no process, or the host's process is gone. */
  | { kind: "not-running" }
  /** A host with no `.json` yet that is still starting: it can't be asked. Its launch file is removed and a cancel marker
   *  is written, so the host never starts the agent (`<id>.cancel`, checked by the host after it writes `.json`). */
  | { kind: "starting" }
  /** `stop` was acknowledged and the host exited. */
  | { kind: "stopped" }
  /** Not forced: the host did not answer, or did not exit in time. Nothing was signalled. */
  | { kind: "still-running"; answered: boolean }
  /** Forced: the host (and its agent's tree) were verified and ended with SIGKILL; `<id>.json` is deleted. */
  | { kind: "ended" }
  /** Forced, and a check failed or couldn't be read: nothing was signalled and `<id>.json` is deleted,
   *  so the host ends its agent and itself within 30 s (§3.1 rule 5). */
  | { kind: "released" };

/** Send `stop` to the host and say whether it was acknowledged within `waitMs`. */
async function sendStop(dataDir: string, id: string, state: HostState, commandId: string, waitMs: number): Promise<boolean> {
  const cmd: HostCommand = { id: commandId, type: "stop" };
  const link = localLinks.get(id);
  if (link) {
    // Our own connection: another one would replace it.
    return await Promise.race([link.send(cmd).then(() => true, () => false), sleepMs(waitMs).then(() => false)]);
  }
  const ep = parseEndpoint(state.endpoint);
  if (!ep) return false;
  let socket: Bun.Socket<undefined> | null = null;
  let settle!: (ok: boolean) => void;
  const answer = new Promise<boolean>((r) => {
    settle = r;
  });
  let buf = "";
  let acked = false;
  const onLine = (line: string): void => {
    const m = parseMessage(line);
    if (!m) return;
    if (m.t === "ready") {
      socket?.write(`${JSON.stringify({ t: "cmd", ...cmd })}\n`);
    } else if (m.t === "ack" && m.id === commandId) {
      acked = true;
      settle(true);
    } else if (m.t === "error" && m.id === commandId) {
      settle(false);
    }
  };
  const handlers: Bun.SocketHandler<undefined> = {
    data(_s, data) {
      buf += data.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        // Records of a replay are not wanted: only the replies to this connection's own messages are read.
        if (line.startsWith('{"t":"record"')) continue;
        onLine(line);
      }
      if (buf.length > 1024 * 1024) buf = ""; // a record without its newline yet: not a reply
    },
    close() {
      settle(acked);
    },
    error() {
      settle(acked);
    },
    connectError() {
      settle(false);
    },
  };
  const timer = setTimeout(() => settle(false), waitMs);
  try {
    socket = await dialEndpoint(ep, handlers, Math.min(waitMs, PROBE_TIMEOUT_MS));
    socket.write(encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key: state.key, afterSeq: Number.MAX_SAFE_INTEGER }));
    return await answer;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    try {
      socket?.end();
    } catch {
      /* closed */
    }
  }
}

/** Wait until the host's process is gone (or something else has its pid); false on timeout. */
async function waitHostGone(state: HostState, table: ProcessTable, waitMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const c = classifyProcess(state.host, await readProcId(state.host.pid, table));
    if (c === "gone" || c === "reused") return true;
    if (Date.now() >= deadline) return false;
    await sleepMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Stop host `id`. Without `force`: send `stop`, wait for the answer and for the host to exit, and
 * signal nothing. With `force` (§7.2 footnote 1): wait 2 s for an answer; if there is none, or the
 * host does not exit within 5 s of it, and pid, start time and command line match, end the host and
 * the agent's process tree with SIGKILL at once (`endVerified`, no grace); then delete `<id>.json`,
 * so a host that couldn't be checked ends itself within 30 s. It never waits more than the sum of
 * those bounds.
 */
export async function stopHost(dataDir: string, id: string, opts: StopHostOptions = {}): Promise<StopHostResult> {
  if (!isHostId(id)) throw new Error(`invalid host id: ${JSON.stringify(id)}`);
  const force = opts.force === true;
  const table = opts.table ?? systemProcessTable();
  const pollMs = opts.pollMs ?? 100;
  const paths = hostPaths(dataDir, id);
  let st = readHostState(dataDir, id);

  if (st.kind !== "ok") {
    // No state to ask through. A launch file that was never read is removed: the host then refuses to start.
    const live = await hostLiveness(dataDir, id, { table, tmpBase: opts.tmpBase });
    if (live.kind === "dead") {
      await removeIfPresent(paths.launch);
      return { kind: "not-running" };
    }
    if (live.reason === "starting") await removeIfPresent(paths.launch); // not yet read: the host then refuses to start
    if (st.kind !== "missing") return { kind: "starting" };
    // A host that read its launch file and has not written `.json` yet would start the agent a moment later for a launch
    // that was cancelled. The marker is written first and `.json` looked at again; the host writes `.json` first and looks
    // for the marker after: one of the two sees the other. A host that wrote `.json` meanwhile is stopped the usual way.
    await placeCancelMarker(paths.cancel);
    opts.afterCancelMarker?.();
    st = readHostState(dataDir, id);
    if (st.kind !== "ok") return { kind: "starting" };
  }
  const state = st.state;
  const hostClass = classifyProcess(state.host, await readProcId(state.host.pid, table));
  if (hostClass === "gone" || hostClass === "reused" || hostClass === "cmd-differs") {
    // The recorded process isn't there (or isn't what was recorded): there is no host to stop, and nothing is signalled.
    if (force) await removeIfPresent(paths.state);
    return { kind: "not-running" };
  }

  const answerWaitMs = opts.answerWaitMs ?? (force ? FORCE_ANSWER_WAIT_MS : 10_000);
  const exitWaitMs = opts.exitWaitMs ?? (force ? 5_000 : 15_000);
  const commandId = opts.commandId ?? `stop-${Math.random().toString(36).slice(2, 12)}`;
  const answered = await sendStop(dataDir, id, state, commandId, answerWaitMs);
  if (answered && (await waitHostGone(state, table, exitWaitMs, pollMs))) return { kind: "stopped" };
  if (!force) return { kind: "still-running", answered };

  // Forced end: the agent's identity is read before the host is touched.
  const agent = await agentToEnd(dataDir, id, table);
  const immediate = { table, termWaitMs: 0, unverifiedWaitMs: 0, pollMs };
  // The agent's tree first: once the host is killed, an agent that was its child can show up as a
  // zombie with another command line for a moment, and would then read as unverified.
  const results = agent && agent !== "unreadable" ? [await endVerified(agent, immediate)] : [];
  results.push(await endVerified(state.host, immediate));
  await removeIfPresent(paths.state);
  // An agent that could not be looked for (an unreadable log) is not known to be ended (N37).
  const unverified = agent === "unreadable" || results.some((r) => r.kind === "still-there" || r.kind === "refused");
  return unverified ? { kind: "released" } : { kind: "ended" };
}

// -- cleanup (P18) --------------------------------------------------------------------------------------------

export interface CleanupHostFilesOptions {
  /** The caller's statement that every run this host served has settled. */
  allRunsSettled: boolean;
  /** The task itself is being deleted: the runs need not have settled. */
  withTask?: boolean;
  table?: ProcessTable;
  tmpBase?: string;
}

export type CleanupHostFilesResult =
  | { kind: "deleted"; removed: string[] }
  /**
   * The host is alive or can't be told apart from alive, its runs are not all settled, or its agent is not verified gone.
   * Nothing was deleted.
   */
  | { kind: "refused"; reason: "host-alive" | "host-unknown" | "runs-open" | "agent-alive" };

/**
 * Plan P18: delete a host's `.log`, `.json`, `.launch` and `.sock` once the host has exited and the
 * caller says every run it served has settled, or with the task. Refused while the host is alive or
 * unknown (a log can still be needed), while runs are open, and, unless the task goes too, while the
 * agent is not verified gone: these files are what names it (S53).
 */
export async function cleanupHostFiles(dataDir: string, id: string, opts: CleanupHostFilesOptions): Promise<CleanupHostFilesResult> {
  if (!isHostId(id)) throw new Error(`invalid host id: ${JSON.stringify(id)}`);
  const live = await hostLiveness(dataDir, id, { table: opts.table, tmpBase: opts.tmpBase });
  if (live.kind === "alive") return { kind: "refused", reason: "host-alive" };
  if (live.kind === "unknown") return { kind: "refused", reason: "host-unknown" };
  if (!opts.allRunsSettled && opts.withTask !== true) return { kind: "refused", reason: "runs-open" };
  if (opts.withTask !== true && !(await hostAgentGone(dataDir, id, opts.table))) return { kind: "refused", reason: "agent-alive" };

  const p = hostPaths(dataDir, id);
  const files = [p.log, p.state, p.launch, p.cancel, p.sock];
  const fallback = socketPathFor(dataDir, id, process.getuid?.() ?? 0, opts.tmpBase);
  if (fallback !== p.sock) files.push(fallback);
  try {
    for (const name of await readdir(p.dir)) {
      if (name.startsWith(`${id}.json.`) && name.endsWith(".tmp")) files.push(path.join(p.dir, name)); // a state write cut off by a crash
    }
  } catch {
    /* no folder */
  }
  const removed: string[] = [];
  for (const file of files) {
    try {
      await unlink(file);
      removed.push(path.basename(file));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return { kind: "deleted", removed };
}
