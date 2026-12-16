// The plumbing every pipe-driven host mode shares, and the two simplest modes built on it
// (docs/plans/agent-host-claude-sdk.md §3.1):
//
//   oneshot  the prompt goes to the agent's stdin, then stdin closes; output lines and the exit
//            code are recorded. Codex, Gemini, Copilot and OpenCode 1.x run like this.
//   server   a long-lived process (OpenCode's `serve`) whose output is recorded. The host has no
//            idle exit of its own for it: the core's sweep decides.
//
// `startPipeAgent` is the one place a pipe agent is spawned: it applies the disclaim setting,
// writes `starting` just before the spawn, `launched` after it (with the identity
// `process-tree.ts` reads), then `out`/`err` for each line and `exit` when the agent has gone.
// The agent's environment is exactly `launch.env`.
//
// Stop of a `oneshot` agent (`escalateStop`, `PipeAgent.stopGroup`): on POSIX the host starts the agent as
// the leader of its own process group, so a stop reaches everything the agent started. SIGINT goes to the
// group at once; if the agent has not gone after `config.termWaitMs` (5 s) SIGTERM follows, and after
// another `termWaitMs` (10 s from the start) SIGKILL. Only the agent this host itself spawned is signalled
// (the group is its own, and a group id is never reused while a member lives); the `exit` record is
// written by the same path as for an agent that left by itself.
// A group that cannot be signalled while the agent lives (it moved itself elsewhere) is not waited on for ever:
// the SIGKILL step ends the agent through its own handle. A stop that finds the agent already gone sweeps what it
// left in the group, but only within `STRAGGLER_SWEEP_WINDOW_MS` of its exit (see `ownGroupSteps`).

import { existsSync } from "node:fs";
import { coreSpawn } from "../core-spawn.ts";
import { setDisclaimSwitch } from "../disclaim.ts";
import type { HostModeContext, HostModeFactory, HostModeHandle } from "./mode.ts";
import { endOwnChild, killOwnChild, ownGroupExists, readProcId, readProcIdRetry, signalOwnChild, signalOwnGroup } from "./process-tree.ts";
import { MAX_RECORD_BYTES, type HostLog } from "./log.ts";
import type { HostCommand, HostLaunch, ProcId } from "./protocol.ts";

/** A line longer than this is recorded in pieces instead of growing without end. */
export const MAX_AGENT_LINE_CHARS = 64 * 1024 * 1024;

/** A piece of output text at most this many UTF-16 units long always serialises under the log's record
 *  limit: JSON needs at most 6 bytes for a unit (`\\u00XX`, a lone surrogate), so 12M units are at most 72 MB. */
export const MAX_RECORD_LINE_CHARS = 12 * 1024 * 1024;

/**
 * Record agent output as `out` or `err`. A line whose serialised record fits goes in whole (a 32 MB
 * line is one record); a longer one, such as 70M quote characters that escape to 140 MB, is cut into
 * pieces that always fit, never in the middle of a surrogate pair. The reader and the socket frame can
 * therefore always take what is written.
 */
export function appendOutput(log: HostLog, k: "out" | "err", line: string): void {
  if (line.length <= MAX_RECORD_LINE_CHARS || Buffer.byteLength(JSON.stringify(line)) <= MAX_RECORD_BYTES - 4096) {
    log.append({ k, line });
    return;
  }
  let start = 0;
  while (start < line.length) {
    let end = Math.min(line.length, start + MAX_RECORD_LINE_CHARS);
    if (end < line.length) {
      const last = line.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1; // keep a surrogate pair together
    }
    log.append({ k, line: line.slice(start, end) });
    start = end;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Make `coreSpawn` follow the launch file's disclaim setting. The core decided and resolved the
 * helper; the host never reads a preference. Returns a reason when the agent must not be started:
 * disclaim was asked for on macOS but the helper isn't there, and a silent undisclaimed spawn
 * would hand the agent Agetor's own permissions.
 */
export function applyDisclaim(launch: HostLaunch): string | null {
  const { on, bin } = launch.disclaim;
  setDisclaimSwitch(on);
  if (!on) return null;
  if (process.platform !== "darwin") return null; // no helper on this platform
  if (!bin || !existsSync(bin)) {
    return `the disclaim helper was asked for but is missing${bin ? `: ${bin}` : ""}`;
  }
  process.env.AGETOR_DISCLAIM_BIN = bin; // read by coreSpawn through disclaim.ts, in this process only
  return null;
}

/** `\r` before the newline is not part of the line. */
function trimCr(s: string): string {
  return s.endsWith("\r") ? s.slice(0, -1) : s;
}

/**
 * Call `onLine` for each line of `stream`. A multi-byte character split across chunks is kept
 * whole; a last line with no newline is delivered at the end; a line over `maxChars` is cut into
 * pieces. Resolves at the end of the stream, or when `cancel()` is called.
 */
export function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
  maxChars = MAX_AGENT_LINE_CHARS,
): { done: Promise<void>; cancel(): void } {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let pieces: string[] = [];
  let len = 0;
  const flushPending = (): void => {
    if (len === 0 && pieces.length === 0) return;
    const line = pieces.length === 1 ? pieces[0]! : pieces.join("");
    pieces = [];
    len = 0;
    onLine(trimCr(line));
  };
  const feed = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) {
        pieces.push(text.slice(start));
        len += text.length - start;
        if (len > maxChars) {
          const line = pieces.join("");
          pieces = [];
          len = 0;
          onLine(line);
        }
        return;
      }
      pieces.push(text.slice(start, nl));
      len += nl - start;
      const line = pieces.length === 1 ? pieces[0]! : pieces.join("");
      pieces = [];
      len = 0;
      onLine(trimCr(line));
      start = nl + 1;
    }
  };
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        feed(decoder.decode(value, { stream: true }));
      }
      feed(decoder.decode());
    } catch {
      /* cancelled or the pipe broke: deliver what was read */
    }
    flushPending();
  })();
  return {
    done,
    cancel() {
      reader.cancel().catch(() => {});
    },
  };
}

/** Replace every `strings` entry (and its JSON-escaped form) in `line` with `[redacted]`. */
export function makeRedactor(strings: readonly string[]): (line: string) => string {
  const needles = new Set<string>();
  for (const s of strings) {
    if (typeof s !== "string" || s.length === 0) continue;
    needles.add(s);
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped.length > 0) needles.add(escaped);
  }
  const list = [...needles].sort((a, b) => b.length - a.length);
  if (list.length === 0) return (line) => line;
  return (line) => {
    let out = line;
    for (const n of list) if (out.includes(n)) out = out.split(n).join("[redacted]");
    return out;
  };
}

/** A secret cut between two records is hidden from the record that brings what has arrived of it to this many characters.
 *  Less than this is left as it is: ordinary text that happens to begin like a key would be mangled. */
export const MIN_SPLIT_SECRET_CHARS = 8;

/** A URL or a path is no key, though its variable may be named like one (`…_TOKEN_URL`): it is replaced whole only, or
 *  every text that ends in `https://` would be hidden. A leading `/` alone says nothing (base64 begins with it too): an
 *  absolute path is one under a usual root, or one that ends in a file extension. */
const NOT_A_KEY = /^(?:[a-z][a-z0-9+.-]*:\/\/|~\/|\.{1,2}\/|[a-z]:\\|\/(?:Applications|Library|Users|Volumes|app|data|dev|etc|home|mnt|opt|private|proc|root|run|srv|tmp|usr|var|workspace)(?:\/|$)|\/.*\.[a-z0-9]{1,8}$)/i;

/** Whether a value is looked for in pieces: it looks like a generated key (long, with a digit or both letter cases), and
 *  is no URL or path. Anything else is replaced whole only. */
const isKeyLike = (s: string): boolean => s.length >= MIN_KEY_CHARS && (/\d/.test(s) || (/[a-z]/.test(s) && /[A-Z]/.test(s))) && !NOT_A_KEY.test(s);
const MIN_KEY_CHARS = 16;

/** A beginning that reads as one word is left as it is: a password a person chose often begins with one (N39). */
const ORDINARY_WORD = /^[A-Z]?[a-z]+$/;

/** How many texts in progress are remembered at once; the one written to longest ago is forgotten first. */
const MAX_SPLIT_TEXTS = 256;

/** Where in `raw` a `secret` begins that `raw` ends before finishing, with at least `min` characters of it; -1 for none. */
function unfinishedSecretAt(raw: string, secret: string, min: number): number {
  const first = secret[0]!;
  for (let at = raw.indexOf(first, Math.max(0, raw.length - secret.length + 1)); at >= 0 && at <= raw.length - min; at = raw.indexOf(first, at + 1)) {
    if (secret.startsWith(raw.slice(at))) return at;
  }
  return -1;
}

/**
 * The redactor of one output stream, fed every line of it in order: `makeRedactor`, plus secrets cut across records (a
 * model quoting a key back streams it in pieces, so no single line holds it). Each string of a JSON line continues the
 * string at the same place of the last line of the same kind (`method`, `type`, `sessionUpdate`, `sessionId`), and a
 * line that is not JSON continues the last such line. A piece that ends with the beginning of a secret
 * (`MIN_SPLIT_SECRET_CHARS` or more of it) is hidden at once, and what follows of that secret is hidden in the records
 * after it, so the pieces read back as one `[redacted]`. Only a line that holds a piece is rewritten: every other line
 * comes out byte for byte. What can remain: a beginning shorter than the minimum, written before the rest arrived; the
 * later pieces of a secret whose pieces arrive as different kinds of text (a thought, then a reply; a raw line, then a
 * parsed one), of which only the first is hidden; a beginning that reads as one word (`ORDINARY_WORD`); and any piece of
 * a value that is not key-like (`isKeyLike`).
 */
export function makeStreamRedactor(strings: readonly string[]): (line: string) => string {
  const whole = makeRedactor(strings);
  // What is looked for in pieces; `whole` still replaces every string where one line holds it all.
  const secrets = [...new Set(strings.filter((s) => typeof s === "string" && isKeyLike(s)))];
  if (secrets.length === 0) return whole;

  /** By place: the end of the last text there that may be the beginning of a secret, and whether it was hidden. */
  const carried = new Map<string, { tail: string; hidden: boolean }>();

  const redactText = (place: string, text: string): string => {
    if (text === "") return text;
    const carry = carried.get(place);
    const head = carry?.tail ?? "";
    const raw = head + text;
    const spans: Array<[number, number]> = [];
    for (const s of secrets) {
      for (let at = raw.indexOf(s, Math.max(0, head.length - s.length + 1)); at >= 0; at = raw.indexOf(s, at + 1)) {
        if (at + s.length > head.length) spans.push([at, at + s.length]);
      }
      const open = unfinishedSecretAt(raw, s, MIN_SPLIT_SECRET_CHARS);
      if (open >= 0 && !ORDINARY_WORD.test(raw.slice(open))) spans.push([open, raw.length]);
    }
    spans.sort((a, b) => a[0] - b[0]);

    let out = "";
    let done = head.length; // how far into `raw` the output has got
    let hiddenToEnd = false;
    for (let i = 0; i < spans.length; ) {
      const from = spans[i]![0];
      let to = spans[i]![1];
      for (i += 1; i < spans.length && spans[i]![0] <= to; i += 1) to = Math.max(to, spans[i]![1]);
      if (to <= head.length) continue;
      // A secret whose beginning is already hidden needs no second marker.
      out += raw.slice(done, Math.max(from, head.length)) + (from < head.length && carry?.hidden ? "" : "[redacted]");
      done = to;
      hiddenToEnd = to === raw.length;
    }
    out += raw.slice(done);

    let keepFrom = -1;
    for (const s of secrets) {
      const open = unfinishedSecretAt(raw, s, 1);
      if (open >= 0 && (keepFrom < 0 || open < keepFrom)) keepFrom = open;
    }
    carried.delete(place);
    if (keepFrom >= 0) {
      carried.set(place, { tail: raw.slice(keepFrom), hidden: hiddenToEnd });
      if (carried.size > MAX_SPLIT_TEXTS) carried.delete(carried.keys().next().value!);
    }
    return out;
  };

  return (line) => {
    const once = whole(line);
    if (!once.startsWith("{")) return redactText("", once);
    let changed = false;
    const walk = (value: unknown, place: string): unknown => {
      if (typeof value === "string") {
        const next = redactText(place, value);
        if (next !== value) changed = true;
        return next;
      }
      if (typeof value !== "object" || value === null) return value;
      const o = value as Record<string, unknown>;
      // A thought and a reply sit at the same path: what kind of message this is keeps their pieces apart.
      const kind = Array.isArray(value) ? "" : [o.method, o.type, o.sessionUpdate, o.sessionId].filter((v) => typeof v === "string").join(" ");
      for (const key of Object.keys(o)) o[key] = walk(o[key], `${place}/${kind}/${Array.isArray(value) ? "" : key}`);
      return value;
    };
    try {
      const parsed: unknown = JSON.parse(once);
      walk(parsed, "");
      return changed ? JSON.stringify(parsed) : once;
    } catch {
      return redactText("", once); // not JSON after all (or nested past what a walk can follow)
    }
  };
}

export interface PipeAgentOptions {
  /** `pipe`: the host writes to the agent; `ignore`: it doesn't. */
  stdin: "pipe" | "ignore";
  /** Start the agent as the leader of its own process group (POSIX only; ignored on Windows), so
   *  `stopGroup` can signal everything it started. */
  ownGroup?: boolean;
  /** Test seams of the group stop: how the group and the leader are signalled, and the clock. */
  groupSeams?: OwnGroupSeams & { now?: () => number };
  onOut(line: string): void;
  onErr(line: string): void;
}

export interface PipeAgent {
  readonly procId: ProcId;
  /** Write one line (a newline is added). Throws when stdin is closed or the pipe is broken. */
  writeLine(line: string): void;
  /** Write text exactly as given, then close stdin. */
  writeAndClose(text: string): Promise<void>;
  closeStdin(): void;
  stdinOpen(): boolean;
  hasExited(): boolean;
  /** Resolves after the `exit` record is written. */
  readonly exited: Promise<void>;
  /** Close stdin, give the agent a moment to leave, then end it and everything under it. */
  stop(): Promise<void>;
  /** SIGINT to the agent's process group, SIGTERM after `termWaitMs`, SIGKILL after another `termWaitMs`;
   *  resolves after the `exit` record is written. Without `ownGroup` (or on Windows) it is `stop()`.
   *  `leaderOnly`: the same three steps for the agent's own process, and nothing of what it started is signalled. */
  stopGroup(opts?: { leaderOnly?: boolean }): Promise<void>;
}

export type StopSignal = "SIGINT" | "SIGTERM" | "SIGKILL";

export interface StopEscalationSteps {
  /** True once the agent's own process has exited. */
  leaderGone(): boolean;
  /** Resolves when the agent's own process has exited. */
  readonly leaderExited: Promise<unknown>;
  /** Signal the agent's process group; the caller makes this a no-op once the agent is gone. */
  signalGroup(signal: StopSignal): void;
  /** What is left of the group once the agent is gone (stragglers it started): ended at once. Never signals after
   *  `groupEmpty` has reported the group empty. */
  sweepGroup(): void;
}

/** The steps of an agent that leads its own group, which can also say whether the group is empty. */
export interface OwnGroupSteps extends StopEscalationSteps {
  /** Probe the group (`kill(-pgid, 0)`): true once it has no member. An empty report is final: the id may be anyone's now. */
  groupEmpty(): boolean;
}

/** The agent's own process, as far as stopping its group needs it. */
export interface GroupLeader {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly exited: Promise<unknown>;
  kill(signal?: number | NodeJS.Signals): void;
}

export interface OwnGroupSeams {
  /** Default `signalOwnGroup`: false when the group does not exist. */
  signalGroup?: (leaderPid: number, signal: NodeJS.Signals) => boolean;
  /** Default `killOwnChild`: SIGKILL to the handle this process holds. */
  killLeader?: (leader: { kill(signal?: number | NodeJS.Signals): void }) => void;
  /** Default `ownGroupExists`: whether the group still has a member. */
  groupExists?: (leaderPid: number) => boolean;
}

/**
 * The steps of `escalateStop` for an agent that leads its own group. The caller checks `leaderGone()` with no
 * await before each signal. A group that does not exist while the leader lives (it moved itself elsewhere)
 * cannot be reached by SIGINT or SIGTERM, and the leader is then ended through its own handle at the SIGKILL
 * step, so the wait for its exit has an end.
 */
export function ownGroupSteps(leader: GroupLeader, seams: OwnGroupSeams = {}): OwnGroupSteps {
  const signalGroup = seams.signalGroup ?? signalOwnGroup;
  const killLeader = seams.killLeader ?? killOwnChild;
  const groupExists = seams.groupExists ?? ownGroupExists;
  const leaderGone = (): boolean => leader.exitCode !== null || leader.signalCode !== null;
  // Once the group has been seen empty its number may be given to another process at any moment: nothing is signalled after.
  let emptyReported = false;
  const groupEmpty = (): boolean => {
    if (!emptyReported && !groupExists(leader.pid)) emptyReported = true;
    return emptyReported;
  };
  return {
    leaderGone,
    leaderExited: leader.exited,
    signalGroup: (signal) => {
      if (leaderGone()) return;
      if (!signalGroup(leader.pid, signal) && signal === "SIGKILL") killLeader(leader);
    },
    // Members the agent left behind are signalled through the same group id, which is still ours while any of
    // them lives. There may be none: nothing to report.
    sweepGroup: () => {
      if (groupEmpty()) return;
      signalGroup(leader.pid, "SIGKILL");
    },
    groupEmpty,
  };
}

/** The steps of `escalateStop` for the agent's own process alone (SIGINT, SIGTERM, SIGKILL through the handle this process holds). */
export function leaderOnlySteps(leader: GroupLeader): StopEscalationSteps {
  const leaderGone = (): boolean => leader.exitCode !== null || leader.signalCode !== null;
  return {
    leaderGone,
    leaderExited: leader.exited,
    signalGroup: (signal) => {
      if (!leaderGone()) signalOwnChild(leader, signal);
    },
    sweepGroup: () => {},
  };
}

/** An agent that has been gone longer than this has its pid, and so its group id, treated as no longer ours:
 *  a group id is not reused while a member lives, but with no member left a new process may hold the number. */
export const STRAGGLER_SWEEP_WINDOW_MS = 10_000;

/** How often the host looks at the group of an agent that has left, until it is empty (or the sweep window is over). */
const GROUP_PROBE_MS = 100;

/** Wait up to `ms` for `exited`; true when it resolved first. The timer is cleared either way. */
function waitOrExit(ms: number, exited: Promise<unknown>): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void exited.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * The stop sequence of a `oneshot` agent: SIGINT, then SIGTERM after `waitMs`, then SIGKILL after another
 * `waitMs`. Each step is skipped once the agent has gone, and whatever the group still holds then is ended
 * (`sweepGroup`). `wait` is injectable so a test can drive the sequence without real time.
 */
export async function escalateStop(
  steps: StopEscalationSteps,
  waitMs: number,
  wait: (ms: number, exited: Promise<unknown>) => Promise<boolean> = waitOrExit,
): Promise<void> {
  const order: StopSignal[] = ["SIGINT", "SIGTERM", "SIGKILL"];
  let signalled = false;
  for (const signal of order) {
    if (steps.leaderGone()) break;
    steps.signalGroup(signal);
    signalled = true;
    if (signal === "SIGKILL") {
      await steps.leaderExited; // SIGKILL cannot be ignored
      break;
    }
    if (await wait(waitMs, steps.leaderExited)) break;
  }
  if (signalled) steps.sweepGroup(); // an agent that was gone before the first signal is not ours to sweep after
}

/**
 * Start the agent. Returns null when it could not be started, after writing the `fail` record.
 */
export async function startPipeAgent(ctx: HostModeContext, opts: PipeAgentOptions): Promise<PipeAgent | null> {
  const { launch, log, config } = ctx;
  const problem = applyDisclaim(launch);
  if (problem) {
    log.append({ k: "fail", message: problem });
    return null;
  }
  const ownGroup = opts.ownGroup === true && process.platform !== "win32";
  log.append({ k: "starting" });
  let proc: ReturnType<typeof coreSpawn>;
  try {
    proc = coreSpawn(launch.argv, {
      cwd: launch.cwd,
      env: launch.env,
      stdin: opts.stdin,
      stdout: "pipe",
      stderr: "pipe",
      ...(ownGroup ? { detached: true } : {}),
    });
  } catch (e) {
    log.append({ k: "fail", message: `could not start the agent: ${errText(e)}` });
    return null;
  }

  // The pid is in the log before the identity is read (up to 400 ms): a host killed meanwhile leaves an agent that
  // `endHostLeftovers` can still find.
  log.append({ k: "spawned", pid: proc.pid, cmd: launch.argv.join(" ") });
  const found = await readProcIdRetry(proc.pid, undefined, 8, 50);
  if (found === "lookup-failed") {
    // Without its identity the agent could not be ended safely later; it is our own child, so end it now.
    killOwnChild(proc);
    await proc.exited;
    log.append({ k: "fail", message: "could not read the agent's process identity" });
    return null;
  }
  // `null`: it left before we looked. The records that follow tell the rest.
  const procId: ProcId = found ?? { pid: proc.pid, start: "", cmd: launch.argv.join(" ") };
  log.append({ k: "launched", agent: procId });

  let stdinClosed = opts.stdin !== "pipe";
  let exitedFlag = false;
  const sink = opts.stdin === "pipe" ? (proc.stdin as unknown as { write(d: string): number; flush(): number | Promise<number>; end(): number | Promise<number> }) : null;

  const out = readLines(proc.stdout as ReadableStream<Uint8Array>, opts.onOut);
  const err = readLines(proc.stderr as ReadableStream<Uint8Array>, opts.onErr);

  // One set of steps for the agent's life: the "group is empty" report is remembered between the exit and the stop.
  const groupSteps = ownGroup ? ownGroupSteps(proc, { signalGroup: opts.groupSeams?.signalGroup, killLeader: opts.groupSeams?.killLeader, groupExists: opts.groupSeams?.groupExists }) : null;
  let leaderGoneAt = 0;
  const exited = (async () => {
    await proc.exited;
    leaderGoneAt = (opts.groupSeams?.now ?? Date.now)();
    if (groupSteps) {
      // Look at the group at once and then until it is empty (at most the sweep window): a sweep that comes later signals
      // the group only while it has been seen with a member, never after its number could have been given to someone else.
      void (async () => {
        const end = Date.now() + STRAGGLER_SWEEP_WINDOW_MS;
        while (!groupSteps.groupEmpty() && Date.now() < end) await sleep(GROUP_PROBE_MS);
      })();
    }
    // Pipes a background child inherited stay open after the agent is gone; don't wait for them.
    await Promise.race([Promise.all([out.done, err.done]), sleep(config.pipeDrainMs)]);
    out.cancel();
    err.cancel();
    await Promise.all([out.done, err.done]);
    exitedFlag = true;
    stdinClosed = true;
    log.append({ k: "exit", code: proc.exitCode, signal: proc.signalCode ?? null });
  })();

  const stop = async (): Promise<void> => {
    closeStdin();
    await Promise.race([exited, sleep(config.stdinCloseGraceMs)]);
    if (!exitedFlag) {
      // Our own unreaped child cannot have had its pid reused, so refresh the command line
      // (a program may rewrite its title) and end it through the one verified path.
      const fresh = await readProcId(procId.pid);
      const expected = fresh && fresh !== "lookup-failed" && fresh.start === procId.start ? fresh : procId;
      await endOwnChild(proc, expected, { termWaitMs: config.termWaitMs, unverifiedWaitMs: config.unverifiedWaitMs });
    }
    await exited;
  };

  const closeStdin = (): void => {
    if (stdinClosed || !sink) return;
    stdinClosed = true;
    try {
      void Promise.resolve(sink.end()).catch(() => {});
    } catch {
      /* the agent is gone */
    }
  };

  return {
    procId,
    writeLine(line) {
      if (stdinClosed || !sink) throw new Error("the agent's stdin is closed");
      sink.write(`${line}\n`);
      void Promise.resolve(sink.flush()).catch(() => {});
    },
    async writeAndClose(text) {
      if (stdinClosed || !sink) throw new Error("the agent's stdin is closed");
      stdinClosed = true;
      sink.write(text);
      await sink.end();
    },
    closeStdin,
    stdinOpen: () => !stdinClosed,
    hasExited: () => exitedFlag,
    exited,
    stop,
    async stopGroup(stopOpts) {
      if (stopOpts?.leaderOnly === true) {
        // The agent lingers after its turn: end it, and only it. What it started keeps running; nothing of Agetor's ends it afterwards.
        closeStdin();
        await escalateStop(leaderOnlySteps(proc), config.termWaitMs);
        await exited;
        return;
      }
      if (!ownGroup) return stop();
      closeStdin();
      // The agent is our own child and its group is its own: a group id is never reused while a member
      // lives, so signalling it needs no identity check. Once the agent has been reaped its pid is no
      // longer ours, hence the check right before each signal (no await between check and signal).
      const steps = groupSteps!; // `ownGroup` is true here
      if (steps.leaderGone()) {
        // It left before this stop. What it left in its group is ended too, but only soon after it went: the
        // group id is ours while a member lives and for a short while after, then the number may be anyone's.
        const now = opts.groupSeams?.now ?? Date.now;
        if (now() - (leaderGoneAt || now()) <= STRAGGLER_SWEEP_WINDOW_MS) steps.sweepGroup();
        await exited;
        return;
      }
      await escalateStop(steps, config.termWaitMs);
      await exited;
    },
  };
}

function unsupported(ctx: HostModeContext, mode: string, cmd: HostCommand): void {
  ctx.log.append({ k: "err", line: `[host] ${mode} mode ignores the command ${cmd.type}` });
}

/** `oneshot`: feed the first prompt on stdin, record output lines and the exit code. */
export const oneshotMode: HostModeFactory = async (ctx) => {
  const redactOut = makeStreamRedactor(ctx.launch.acp?.redact ?? []);
  const redactErr = makeStreamRedactor(ctx.launch.acp?.redact ?? []);
  const agent = await startPipeAgent(ctx, {
    stdin: "pipe",
    ownGroup: true,
    onOut: (line) => appendOutput(ctx.log, "out", redactOut(line)),
    onErr: (line) => appendOutput(ctx.log, "err", redactErr(line)),
  });
  if (!agent) return failedHandle();
  const first = ctx.launch.first;
  if (first) {
    agent.writeAndClose(first.text).catch((e) => {
      ctx.log.append({ k: "err", line: `[host] could not write the prompt: ${errText(e)}` });
    });
  } else {
    agent.closeStdin();
  }
  const handle: HostModeHandle = {
    command(cmd) {
      if (cmd.type === "stdin-line" && typeof cmd.line === "string" && agent.stdinOpen()) {
        agent.writeLine(cmd.line);
        return;
      }
      unsupported(ctx, "oneshot", cmd);
    },
    isBusy: () => !agent.hasExited(),
    stop: (stopOpts) => agent.stopGroup(stopOpts),
    done: agent.exited,
  };
  return handle;
};

/** `server`: a long-lived process; the output is recorded and nothing else is done with it. */
export const serverMode: HostModeFactory = async (ctx) => {
  const redactOut = makeStreamRedactor(ctx.launch.acp?.redact ?? []);
  const redactErr = makeStreamRedactor(ctx.launch.acp?.redact ?? []);
  const agent = await startPipeAgent(ctx, {
    stdin: "ignore",
    onOut: (line) => appendOutput(ctx.log, "out", redactOut(line)),
    onErr: (line) => appendOutput(ctx.log, "err", redactErr(line)),
  });
  if (!agent) return failedHandle();
  return {
    command: (cmd) => unsupported(ctx, "server", cmd),
    isBusy: () => !agent.hasExited(),
    stop: () => agent.stop(),
    done: agent.exited,
  };
};

/** The handle of a mode whose agent never started: nothing to stop, already done. */
export function failedHandle(): HostModeHandle {
  return {
    command() {},
    isBusy: () => false,
    async stop() {},
    done: Promise.resolve(),
  };
}
