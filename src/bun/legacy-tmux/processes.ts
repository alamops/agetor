// Old tmux and psmux tasks after the update: finding and ending their processes with the process table
// alone (docs/plans/agent-host-claude-sdk.md T54, §7.5, P13, F2, F38; spec docs/specs/session-survival.md).
//
// Nothing here starts, asks or signals a tmux or psmux program. An earlier Agetor put every agent in a
// session of a tmux server that owns this data folder's socket (`tmux -L <name>`). The process table shows
// that server, its panes' processes below it, and their command lines, which is enough to find the agent
// of a run, to see that it is still there, and to end it.
//
//   find   an agent process BELOW a tmux server that owns our socket, plus either the run's session id as
//          a flag value (`--session-id`, `--resume`, `-s`) or the run's log path in its command line.
//          Codex has neither in its arguments (its shell wrapper `exec`s it), so it is matched by its open
//          log file. On Windows there is no reliable ancestry (ConPTY), so the match is the `run-capture`
//          command line (which names the log path) or Claude's `--session-id`.
//   end    only through `endVerified` (host/process-tree.ts): pid, start time and command line are all
//          read again right before the signal, from one snapshot. A process that fails a check is left
//          alone and noted in core.log by pid, never with its command line (F38: a tmux server's command
//          line is the first `new-session` it ever ran, with an old run id and environment values).
//   server the tmux server itself is ended only when it owns our socket, is the daemon (not a client),
//          and nothing but the `_agetor-ctl` control session is left under it. That condition is checked
//          on the very snapshot `endVerified` signals from.

import { existsSync } from "node:fs";
import path from "node:path";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { endVerified, systemProcessTable, descendantsOf, type EndVerifiedResult, type ProcInfo, type ProcessTable } from "../host/process-tree.ts";
import type { ProcId } from "../host/protocol.ts";

/** The control session an earlier Agetor kept on its server is `_agetor-ctl` (tmux-control.ts). Its pane runs
 *  `sleep 0.5`: it exits at once and the pane stays dead (`remain-on-exit`), so the session holds no process. The
 *  pattern also takes the pane in the moment before its shell has exec'd `sleep`. */
const CTL_PANE_RE = /^(?:\S*[\\/])?(?:(?:ba|z|da|fi)?sh)(?:\.exe)?\s+-c\s+sleep 0\.5$|^sleep 0\.5$/;

/** How a socket of an earlier Agetor is told apart in a command line: `-L <name>` (what every old spawn used)
 *  or `-S <path>` (an equivalent). Both null: tmux's own default socket, which is never ours to touch. */
export interface SocketIdentity {
  name: string | null;
  path: string | null;
}

/** `~/.agetor-dev` becomes `agetor-dev`: the rule the old build's `deriveTmuxSocketName` applied (recorded in processes.test.ts). */
export function deriveLegacySocketName(dataDirPath: string): string {
  const base = path.basename(dataDirPath).replace(/^\.+/, "");
  const sanitized = base.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+/, "");
  return sanitized || "agetor";
}

/** The socket an earlier Agetor of this data folder used: the name derived from the data folder. Under `bun test`
 *  (`NODE_ENV=test`) it is `agetor-test-` plus that name: the old build shared one `agetor-test` socket across every
 *  test run, and a core a test boots must never sweep (or end the idle server of) a socket that is not private to its
 *  own temp data folder (T54: a real tmux is only ever the one a test starts itself). The old build's `AGETOR_TMUX_SOCKET`
 *  override is not read: that seam is retired, and a name taken from the environment would let it aim the ending of a
 *  server at a socket the data folder never used. */
export function legacySocketIdentity(
  dataDirPath: string,
  env: Record<string, string | undefined> = process.env,
): SocketIdentity {
  if (env.NODE_ENV === "test") return { name: `agetor-test-${deriveLegacySocketName(dataDirPath)}`, path: null };
  return { name: deriveLegacySocketName(dataDirPath), path: null };
}

// -- command lines ------------------------------------------------------------------------------------------

/** Split a command line into arguments, honouring single and double quotes. Only the first `max` are kept:
 *  the start of a command line is all anything here looks at. */
export function tokenizeCommand(cmd: string, max = 64): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === " " || ch === "\t" || ch === "\n") {
      if (has || cur !== "") {
        out.push(cur);
        if (out.length >= max) return out;
      }
      cur = "";
      has = false;
    } else {
      cur += ch;
    }
  }
  if (has || cur !== "") out.push(cur);
  return out;
}

const baseName = (p: string): string => p.replace(/\\/g, "/").split("/").pop() ?? p;

export interface TmuxCommand {
  /** `-L <name>` */
  socketName: string | null;
  /** `-S <path>`, or the path in a server's `tmux: server (<path>)` title. */
  socketPath: string | null;
  /** `-C` or `-CC`: a control-mode client, never the server. */
  control: boolean;
  /** The first non-option word (`new-session`, `attach-session`, ...), null for none. */
  verb: string | null;
  /** The command line is the server's own process title (`tmux: server (<path>)`). */
  titleForm: boolean;
}

/** The first words of a tmux or psmux command line, or null when the process is neither. */
export function parseTmuxCommand(cmd: string): TmuxCommand | null {
  const title = /^tmux: server \((.+)\)$/.exec(cmd.trim());
  if (title) return { socketName: null, socketPath: title[1]!, control: false, verb: null, titleForm: true };
  const tokens = tokenizeCommand(cmd, 24);
  if (tokens.length === 0) return null;
  const exe = baseName(tokens[0]!).toLowerCase().replace(/\.exe$/, "");
  if (exe !== "tmux" && exe !== "psmux") return null;
  let socketName: string | null = null;
  let socketPath: string | null = null;
  let control = false;
  let i = 1;
  for (; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    if (!t.startsWith("-") || t === "-") break;
    if (t === "-L") { socketName = tokens[i + 1] ?? null; i += 1; }
    else if (t === "-S") { socketPath = tokens[i + 1] ?? null; i += 1; }
    else if (t === "-f" || t === "-T") i += 1;
    else if (t === "-C" || t === "-CC") control = true;
    else if (t.startsWith("-L") && t.length > 2) socketName = t.slice(2);
    else if (t.startsWith("-S") && t.length > 2) socketPath = t.slice(2);
    // any other flag (-N, -2, -u, -v, -l, -D) takes no argument
  }
  return { socketName, socketPath, control, verb: tokens[i] ?? null, titleForm: false };
}

/** Whether a parsed tmux command line names our socket. A server's title carries the socket's full path:
 *  that matches `-S` exactly, or `-L` by the name its path ends with (inside a `tmux-<uid>` folder). */
export function ownsSocket(cmd: TmuxCommand, identity: SocketIdentity): boolean {
  if (identity.name === null && identity.path === null) return false; // the default socket is nobody's to claim
  if (cmd.titleForm) {
    if (cmd.socketPath === null) return false;
    if (identity.path !== null && cmd.socketPath === identity.path) return true;
    if (identity.name === null) return false;
    const norm = cmd.socketPath.replace(/\\/g, "/");
    const parts = norm.split("/");
    return parts[parts.length - 1] === identity.name && (parts[parts.length - 2] ?? "").startsWith("tmux-");
  }
  if (identity.name !== null && cmd.socketName === identity.name) return true;
  if (identity.path !== null && cmd.socketPath === identity.path) return true;
  return false;
}

/** Verbs of a tmux CLIENT (it connects to the server; it is not the server). */
const CLIENT_VERBS = new Set(["attach", "attach-session", "a", "at", "detach", "detach-client", "switch-client", "switchc"]);

/** The verbs the old build started its server with, which stay in the daemon's command line after it forks
 *  (`new-session -d -s agetor-…`, or `start-server`; `new` and `start` are tmux's own short forms). A tmux command
 *  of ours with no verb, or with another one, is a client and never the server. */
const SERVER_START_VERB = /^(?:new(?:-session)?|start(?:-server)?)$/;

/** Whether a parsed command line has the shape of the server's own process: its title, or the start verb it was run with. */
function isServerShape(t: TmuxCommand): boolean {
  if (t.control) return false;
  if (t.titleForm) return true;
  return t.verb !== null && SERVER_START_VERB.test(t.verb);
}

function ourTmux(proc: ProcInfo, identity: SocketIdentity): TmuxCommand | null {
  const parsed = parseTmuxCommand(proc.cmd);
  return parsed && ownsSocket(parsed, identity) ? parsed : null;
}

// -- the snapshot --------------------------------------------------------------------------------------------

export type Snapshot = ReadonlyMap<number, ProcInfo>;

export function snapshotOf(procs: readonly ProcInfo[]): Snapshot {
  return new Map(procs.map((p) => [p.pid, p]));
}

/** The processes above `pid`, nearest first, never more than 64 and never the same twice. */
export function ancestorsOf(pid: number, snap: Snapshot): ProcInfo[] {
  const out: ProcInfo[] = [];
  const seen = new Set<number>([pid]);
  let cur = snap.get(pid);
  while (cur && out.length < 64) {
    const parent = snap.get(cur.ppid);
    if (!parent || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    out.push(parent);
    cur = parent;
  }
  return out;
}

/** The nearest ancestor of `pid` that is a tmux or psmux program of our socket, or null. */
export function ourServerAbove(pid: number, snap: Snapshot, identity: SocketIdentity): ProcInfo | null {
  for (const a of ancestorsOf(pid, snap)) {
    const t = ourTmux(a, identity);
    if (t && !t.control && !(t.verb !== null && CLIENT_VERBS.has(t.verb))) return a;
  }
  return null;
}

// -- finding the agent of a run -----------------------------------------------------------------------------

export type MatchHow = "session-id" | "log-path" | "open-log";

export interface AgentQuery {
  /** The run's session id; matched only as the value of a flag. */
  sessionId?: string | null;
  /** The run's log files; matched as a whole word of a command line. */
  logPaths: readonly string[];
  /** Pids that hold one of those files open (from `lsof`). */
  openers?: ReadonlySet<number>;
}

export interface AgentMatch {
  proc: ProcInfo;
  how: MatchHow;
  /** The tmux or psmux server of ours above it; null only on Windows, for the evidence an earlier Agetor alone wrote. */
  server: ProcInfo | null;
}

const SESSION_FLAGS: ReadonlySet<string> = new Set(["--session-id", "--resume", "-r", "-s", "--session"]);
/** The one flag an earlier Agetor put the id on when it STARTED a session. `--resume <id>` is also what a person
 *  types in a terminal and what the new SDK host's own claude runs, so on its own it proves nothing. */
const START_FLAGS: ReadonlySet<string> = new Set(["--session-id"]);

/** True when `cmd` carries `id` as the value of one of `flags` (`--session-id <id>` or `--session-id=<id>`), before any `--`. */
export function cmdHasSessionId(cmd: string, id: string, flags: ReadonlySet<string> = SESSION_FLAGS): boolean {
  if (id.length < 8) return false;
  const tokens = tokenizeCommand(cmd);
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i]!;
    // `--` ends the options: what follows is the old build's prompt argument. `ps` shows it as plain words, so another
    // task's prompt that mentions `--resume <id>` would otherwise make this claude match (S18).
    if (t === "--") return false;
    if (flags.has(t) && tokens[i + 1] === id) return true;
    const eq = t.indexOf("=");
    if (eq > 0 && flags.has(t.slice(0, eq)) && t.slice(eq + 1) === id) return true;
  }
  return false;
}

/** True when `file` appears in `cmd` as a whole word: at the start, or after a space, quote or `=`, and at
 *  the end, or before a space or quote. */
export function cmdNamesPath(cmd: string, file: string): boolean {
  if (file === "") return false;
  let from = 0;
  for (;;) {
    const at = cmd.indexOf(file, from);
    if (at < 0) return false;
    const before = at === 0 ? " " : cmd[at - 1]!;
    const after = at + file.length >= cmd.length ? " " : cmd[at + file.length]!;
    if (/[\s"'=]/.test(before) && /[\s"']/.test(after)) return true;
    from = at + 1;
  }
}

const IS_RUN_CAPTURE = /run-capture(\.[jt]s)?(\s|"|'|$)/;

/**
 * The agent processes of one run: the topmost matching process of each pane. A candidate must show evidence
 * (the session id as a flag value, a log path in its command line, or the open log file) AND sit below a tmux or
 * psmux server that owns our socket. Windows hides that ancestry often (ConPTY), so there a process with no such
 * server above it counts only for evidence an earlier Agetor alone wrote: a `run-capture` command line that names
 * the log, or Claude's `--session-id` (never `--resume`, `-r`, `-s`: those are what a person's own terminal and
 * the new host's claude run). Anything else is left alone.
 */
export function matchAgentProcesses(
  procs: readonly ProcInfo[],
  identity: SocketIdentity,
  query: AgentQuery,
  platform: NodeJS.Platform = process.platform,
): AgentMatch[] {
  const snap = snapshotOf(procs);
  const found = new Map<number, AgentMatch>();
  for (const p of procs) {
    if (parseTmuxCommand(p.cmd)) continue; // a tmux program is never an agent
    const server = ourServerAbove(p.pid, snap, identity);
    let how: MatchHow | null = null;
    if (query.sessionId && cmdHasSessionId(p.cmd, query.sessionId)) how = "session-id";
    else if (query.logPaths.some((f) => cmdNamesPath(p.cmd, f))) how = "log-path";
    else if (query.openers?.has(p.pid)) how = "open-log";
    if (how === null) continue;
    if (!server) {
      if (platform !== "win32") continue;
      // No server above it, on Windows: only evidence that no one but the old build writes.
      const own = (how === "session-id" && !!query.sessionId && cmdHasSessionId(p.cmd, query.sessionId, START_FLAGS))
        || (how === "log-path" && IS_RUN_CAPTURE.test(p.cmd));
      if (!own) continue;
    }
    found.set(p.pid, { proc: p, how, server });
  }
  // Keep the topmost of each chain: ending it ends everything below it.
  return [...found.values()].filter((m) => !ancestorsOf(m.proc.pid, snap).some((a) => found.has(a.pid)));
}

/**
 * Every Claude process with a session id that sits below one of our tmux or psmux servers (a REPL of an earlier
 * Agetor). It needs the server on every platform: this list feeds the idle sweep, and a claude with no server
 * above it (a person's own terminal, the new host's claude) must never be ended by it.
 */
export function findClaudeSessions(
  procs: readonly ProcInfo[],
  identity: SocketIdentity,
): Array<{ proc: ProcInfo; sessionId: string; server: ProcInfo }> {
  const snap = snapshotOf(procs);
  const out: Array<{ proc: ProcInfo; sessionId: string; server: ProcInfo }> = [];
  for (const p of procs) {
    const tokens = tokenizeCommand(p.cmd, 40);
    const exe = baseName(tokens[0] ?? "").toLowerCase().replace(/\.(exe|cmd)$/, "");
    if (exe !== "claude") continue;
    let sessionId: string | null = null;
    for (let i = 1; i < tokens.length - 1; i += 1) {
      if (tokens[i] === "--") break; // the prompt argument of the old build follows (S18)
      if ((tokens[i] === "--session-id" || tokens[i] === "--resume") && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tokens[i + 1]!)) {
        sessionId = tokens[i + 1]!;
        break;
      }
    }
    if (!sessionId) continue;
    const server = ourServerAbove(p.pid, snap, identity);
    if (!server) continue;
    out.push({ proc: p, sessionId, server });
  }
  return out;
}

// -- open files ----------------------------------------------------------------------------------------------

/** Pids that hold any of `files` open, or "lookup-failed" when the answer could not be read. */
export type OpenFileHolders = (files: readonly string[]) => Promise<Set<number> | "lookup-failed">;

const LSOF_CANDIDATES = ["/usr/sbin/lsof", "/usr/bin/lsof"];
const LSOF_TIMEOUT_MS = 8_000;

/** `lsof -t -- <files>`. Windows has no such lookup (and no need: the capture helper's command line names the log). */
export const systemOpenFileHolders: OpenFileHolders = async (files) => {
  if (process.platform === "win32") return new Set();
  const present = files.filter((f) => existsSync(f));
  if (present.length === 0) return new Set();
  const bin = LSOF_CANDIDATES.find((c) => existsSync(c));
  if (!bin) return "lookup-failed";
  try {
    const proc = coreSpawn([bin, "-t", "-w", "--", ...present], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env: childEnv({ LC_ALL: "C" }),
    }) as Bun.Subprocess<"ignore", "pipe", "ignore">;
    const timer = setTimeout(() => proc.kill(), LSOF_TIMEOUT_MS);
    try {
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;
      const pids = new Set(out.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0));
      // lsof exits 1 with no output when nothing holds the file.
      if (code === 0 || (code === 1 && out.trim() === "")) return pids;
      return "lookup-failed";
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return "lookup-failed";
  }
};

export interface RunProcesses {
  matches: AgentMatch[];
  /** False when the open-file lookup failed and nothing else matched: the agent may be there and unseen. */
  certain: boolean;
}

/**
 * The live agent processes of a run, read from one fresh process table. The open-file lookup (one `lsof`) runs
 * only when the command lines alone found nothing and the run has a log (Codex: its wrapper `exec`s it, so
 * the log path is gone from its arguments).
 */
export async function findRunProcesses(deps: ProcessDeps, query: AgentQuery): Promise<RunProcesses> {
  const listed = await deps.table.list();
  if (listed === "lookup-failed") return { matches: [], certain: false };
  let matches = matchAgentProcesses(listed, deps.identity, query, deps.platform);
  if (matches.length > 0 || query.logPaths.length === 0 || deps.platform === "win32") return { matches, certain: true };
  // Only processes below one of our servers can be an agent: skip the lookup when there is none.
  const snap = snapshotOf(listed);
  const below = listed.some((p) => !parseTmuxCommand(p.cmd) && ourServerAbove(p.pid, snap, deps.identity) !== null);
  if (!below) return { matches, certain: true };
  const holders = await deps.openFiles(query.logPaths);
  if (holders === "lookup-failed") return { matches, certain: false };
  // The lookup was a moment after the table: read the table again so a pid that has just gone is not matched.
  const again = await deps.table.list();
  if (again === "lookup-failed") return { matches, certain: false };
  matches = matchAgentProcesses(again, deps.identity, { ...query, openers: holders }, deps.platform);
  return { matches, certain: true };
}

/** Whether every one of `matches` has its pid AND start time in the table; false when any is gone or reused. */
export async function stillThere(matches: readonly AgentMatch[], deps: ProcessDeps): Promise<boolean | "unknown"> {
  let unknown = false;
  for (const m of matches) {
    const cur = await deps.table.read(m.proc.pid);
    if (cur === "lookup-failed") { unknown = true; continue; }
    if (cur !== null && cur.start === m.proc.start) return true;
  }
  return unknown ? "unknown" : false;
}

// -- ending ----------------------------------------------------------------------------------------------------

export interface ProcessDeps {
  table: ProcessTable;
  identity: SocketIdentity;
  platform: NodeJS.Platform;
  openFiles: OpenFileHolders;
  /** After SIGTERM, how long before SIGKILL (default: `endVerified`'s own 5 s). */
  termWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function systemProcessDeps(dataDirPath: string): ProcessDeps {
  return {
    table: systemProcessTable(),
    identity: legacySocketIdentity(dataDirPath),
    platform: process.platform,
    openFiles: systemOpenFileHolders,
  };
}

export const procIdOf = (p: ProcInfo): ProcId => ({ pid: p.pid, start: p.start, cmd: p.cmd });

/** What has been noted already: a process that is asked about again every second is noted once (N30). */
const notedLeftAlone = new Set<string>();

/** Test seam: forget what was noted, so a test's expectations don't depend on which file ran first (S78). */
export function __resetNotedLeftAloneForTest(): void {
  notedLeftAlone.clear();
}

/** One line in core.log about a process that was left alone: its pid and why, never its command line (F38). */
export function noteLeftAlone(pid: number, reason: string, start = ""): void {
  const key = `${pid} ${start} ${reason}`;
  if (notedLeftAlone.has(key)) return;
  notedLeftAlone.add(key);
  console.warn(`[agetor] left an old tmux-era process alone (pid ${pid}): ${reason}`);
}

/** One line in core.log about a follower that failed: what it was doing and the error's name, never a command
 *  line and never a message (a message can carry a path or an environment value). */
export function noteFollowerFailure(what: string, err: unknown): void {
  console.warn(`[agetor] legacy tmux: ${what} failed (${err instanceof Error ? err.name : "error"})`);
}

export type EndOutcome = "ended" | "gone" | "left-alone";

/** End a verified process and its tree. A process whose checks fail or can't be read is left alone and noted. */
export async function endLegacyProcess(proc: ProcInfo, deps: ProcessDeps): Promise<EndOutcome> {
  let result: EndVerifiedResult;
  try {
    result = await endVerified(procIdOf(proc), {
      table: deps.table,
      termWaitMs: deps.termWaitMs,
      unverifiedWaitMs: 0, // a check that fails leaves the process alone at once, it is not waited for
      sleep: deps.sleep,
      now: deps.now,
    });
  } catch (err) {
    noteLeftAlone(proc.pid, `ending it failed (${err instanceof Error ? err.name : "error"})`, proc.start);
    return "left-alone";
  }
  switch (result.kind) {
    case "gone":
    case "went-by-itself":
      return "gone";
    case "ended":
      return "ended";
    case "still-there":
      noteLeftAlone(proc.pid, `its identity could not be confirmed (${result.reason})`, proc.start);
      return "left-alone";
    case "refused":
      noteLeftAlone(proc.pid, `its pid is not one that may be signalled (${result.reason})`, proc.start);
      return "left-alone";
  }
}

// -- the tmux server -----------------------------------------------------------------------------------------------

/** A tmux or psmux server of our socket that nothing but its control session remains in: the daemon (not a
 *  client, not a control client), its parent gone or init, and nothing below it except a `_agetor-ctl` pane. */
export function serverHoldsOnlyControl(server: ProcInfo, procs: readonly ProcInfo[], identity: SocketIdentity): boolean {
  const parsed = ourTmux(server, identity);
  if (!parsed || !isServerShape(parsed)) return false;
  const snap = snapshotOf(procs);
  const current = snap.get(server.pid);
  if (!current || current.start !== server.start) return false;
  // The daemon is orphaned: its parent is init, or no longer there. A tmux client that is still attached to a
  // terminal has a live parent and is not the server.
  if (current.ppid !== 1 && snap.has(current.ppid)) return false;
  return descendantsOf(server.pid, procs).every((d) => CTL_PANE_RE.test(d.cmd.trim()));
}

export interface EndServersResult {
  ended: number;
  /** Servers of our socket that still hold something (or whose identity could not be confirmed). */
  kept: number;
}

/**
 * End every tmux server of our socket that holds only `_agetor-ctl`. The check (`serverHoldsOnlyControl`) runs
 * on the snapshot `endVerified` signals from, so a session that appears in between is never ended.
 */
export async function endIdleLegacyServers(deps: ProcessDeps): Promise<EndServersResult> {
  const listed = await deps.table.list();
  if (listed === "lookup-failed") return { ended: 0, kept: 0 };
  const snap = snapshotOf(listed);
  // The server is the daemon: its parent is init, or gone. A tmux command of ours that is still running with a
  // live parent is a client (a `has-session`, a `new-session` that has not forked yet): it is not a server, and it
  // is not counted as one either.
  const candidates = listed.filter((p) => {
    const t = ourTmux(p, deps.identity);
    if (t === null || !isServerShape(t)) return false;
    return p.ppid === 1 || !snap.has(p.ppid);
  });
  let ended = 0;
  let kept = 0;
  // Windows: `endVerified` has no single-snapshot read there (`listSync`), so the check below and the signal would
  // not see the same table, and the control pane's command line is a psmux one this module has never seen. A server
  // there is left alone (it ends with the machine's session, or with the user's own Stop): fails safe.
  if (deps.platform === "win32") return { ended: 0, kept: candidates.length };
  for (const server of candidates) {
    if (!serverHoldsOnlyControl(server, listed, deps.identity)) {
      kept += 1;
      continue;
    }
    // The gate: a snapshot that no longer shows the server holding only the control session reads as "can't
    // tell", and `endVerified` signals nothing from it.
    const gate = (snap: ProcInfo[] | "lookup-failed"): ProcInfo[] | "lookup-failed" =>
      snap !== "lookup-failed" && serverHoldsOnlyControl(server, snap, deps.identity) ? snap : "lookup-failed";
    const gated: ProcessTable = {
      read: (pid) => deps.table.read(pid),
      list: async () => gate(await deps.table.list()),
      ...(deps.table.listSync ? { listSync: () => gate(deps.table.listSync!()) } : {}),
      signal: (pid, sig) => deps.table.signal(pid, sig),
      killTree: (pid, o) => deps.table.killTree(pid, o),
    };
    const outcome = await endLegacyProcess(server, { ...deps, table: gated });
    if (outcome === "left-alone") kept += 1;
    else ended += 1;
  }
  return { ended, kept };
}
