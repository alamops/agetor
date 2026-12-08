// How an ACP driver talks to its agent through an agent host (docs/plans/agent-host-claude-sdk.md §3.1
// "Replaying an ACP log", host rules 3 to 6, F34, F35, P3, P7, T40; docs/architecture/harness-cursor.md).
//
// An ACP driver (Cursor today; Antigravity and fx in T50 and T51) holds its agent as a `coreSpawn` child:
// it writes one JSON line to stdin, reads lines from stdout and stderr, waits for the exit and kills. This
// module gives the driver exactly those calls as an `AcpTransport`, in two forms:
//
//  - `createDirectAcpTransport`: today's child, spawned by the driver's own process. Nothing is recorded and
//    nothing can be replayed, so the agent dies with the core. The default until T60 switches `spawnAgent`.
//  - `createAcpHostTransport`: the agent lives in a host (`host/launcher.ts`, `host/client.ts`). The host
//    log is the truth. Every (re)start of the core replays that log from record 1 through the SAME driver
//    code (P3), so there is one parser and one settle path, live or recovered.
//
// The replay rules (§3.1), and where each one is:
//  1. The transport is made (and the driver built from the frozen options and the first prompt) with
//     `replaying` true: sending is off and the driver's timers are off (`onLive`).
//  2. The log is walked in order. A `sent` record with a `msg` that is not the first prompt's is a steer, and
//     `session/cancel` is a Stop: the transport calls the driver's own `steer` (the text comes from
//     `queued_inputs`, `steerText`) or `cancel`. A `sent` record with an `outcome` is the answer to an inbound
//     request, whoever gave it (the core, a card, the host's policy): it never waits, and the request is handed
//     to the driver with `meta.answered`, so no card is made for it. Any other `sent` record waits until the
//     driver has produced that request (F34: `writeLine` is how the transport sees it); then the next inbound
//     (`out`) line is fed. A reply fed before the driver had "sent" the matching request would be ignored.
//  3. At the end of the log sending and timers turn on. What the driver produced that no record matches is
//     really sent, in order: a handshake cut off by a crash simply continues.
//  4. An inbound request with no `outcome` record goes to the driver's handler and becomes a card again
//     (`meta.answered` is undefined).
//  5. A frozen driver newer than the code goes log-only at once; an older one keeps its own request order (the
//     driver reads `version`). If replay makes no progress for `REPLAY_STALL_MS`, the run goes LOG-ONLY: the
//     driver is switched to mapping lines (`logOnly`), every `sent` wait is skipped, and the turn ends when
//     every `session/prompt` has a reply (`meta.allPromptsReplied`). A working agent is never ended for this.
//     If no prompt had been sent, the host is stopped and `restartNeeded` resolves (§3.3 row 6).
//
// This class never settles a run. A lost connection is the host client's business (it reconnects); `dispose`
// detaches the driver without resolving anything; `gone` is only reported. T60 decides what each means.

import type { Subprocess } from "bun";
import { childEnv, coreSpawn } from "./core-spawn.ts";
import { HostClient, HostClientClosedError, HostGoneError, forEachLogFromAsync } from "./host/client.ts";
import { launchHost, type LaunchHostOptions } from "./host/launcher.ts";
import type { AcpAutoReply, HostCommand, HostRecord, ProcId } from "./host/protocol.ts";
import type { HostLivenessReason } from "./host/registry.ts";

/** §3.1 rule 5: replay that makes no progress this long goes log-only. */
export const REPLAY_STALL_MS = 10_000;
/** `CLAUDE.md`: long work on the main thread runs in slices of about this many milliseconds. */
export const REPLAY_SLICE_MS = 20;
/** A line longer than this is not parsed by the transport to classify it (a request or a prompt reply is small). */
export const MAX_CLASSIFY_LINE_CHARS = 256 * 1024;
/** The direct transport's stdout buffer limit without a newline. */
export const DIRECT_MAX_STDOUT_BUFFER_BYTES = 8 * 1024 * 1024;

export type AcpRpcId = number | string;

/** What the transport knows about one line it hands to the driver. */
export interface AcpLineMeta {
  /** The host log record the line came from; a counter of lines in a direct transport. */
  seq: number;
  /** Inbound request whose answer the log already holds: its outcome (`selected:<id>`, `cancelled`,
   *  `answered`, `skipped`, `form:<action>`, `error`). The driver makes no card and writes no answer. */
  answered?: string;
  /** The line belongs to a replay: sending is off. */
  replay: boolean;
  /** Log-only mode: the line is only mapped. */
  logOnly: boolean;
  /** The line is the reply to a recorded `session/prompt`. */
  promptReply?: boolean;
  /** With `promptReply`: every recorded `session/prompt` now has its reply (the turn is over). */
  allPromptsReplied?: boolean;
}

export interface AcpWriteMeta {
  /** The `queued_inputs` id of the message this line carries (a steer). The first `session/prompt` gets the first prompt's. */
  msg?: string;
}

/** What the transport calls on the driver while it replays. */
export interface AcpReplayHooks {
  /** The log holds a `session/cancel`: do what a user's Stop does. */
  cancel(): void;
  /** The log holds a steer (a `session/prompt` carrying another message than the first): do what `steer` does. */
  steer?(msg: string, text: string): void;
  /** Log-only: abandon the handshake, map lines from here on. */
  logOnly(): void;
  /** The core let go of the transport (`dispose`): drop what is half done, settle nothing. */
  detached(): void;
}

/** The calls an ACP driver makes on its agent: the same ones it makes on a `coreSpawn` child. */
export interface AcpTransport {
  readonly kind: "direct" | "host";
  /** One JSON line, without its newline. A direct transport throws on a closed stdin. */
  writeLine(line: string, meta?: AcpWriteMeta): void;
  /** End the agent's stdin. In a host this ends the agent (the host's `stop`). */
  closeStdin(): void;
  /** End the agent. In a host: its `stop` (close stdin, wait, SIGTERM, SIGKILL). */
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
  onStdout(cb: (line: string, meta: AcpLineMeta) => void): void;
  /** The agent's stdout has ended (EOF, or the host's `exit`/`fail` record). */
  onStdoutEnd(cb: () => void): void;
  onStderr(cb: (line: string, meta: AcpLineMeta) => void): void;
  /** The transport cannot go on (a direct child wrote too much without a newline). */
  onFatal(cb: (message: string) => void): void;
  /** The agent's exit code; null when it had none. Never resolves after `dispose`. */
  readonly exited: Promise<number | null>;
  /** Sending and the driver's timers are off (a replay is running). */
  readonly replaying: boolean;
  /** Runs when replay is over (at once when it already is). */
  onLive(cb: () => void): void;
  /** The host answers `session/request_permission` by its launch policy: the driver must not. */
  readonly answersPermissions: boolean;
  /** Registers the driver's replay hooks and starts delivering. Call after every callback is registered. */
  start(hooks: AcpReplayHooks): void;
  /** Let go of the agent without ending it. Nothing is settled. */
  dispose(): void;
}

// -- the direct transport ------------------------------------------------------------------------------------

export interface DirectAcpTransportOptions {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** Names the driver in the overflow message, e.g. `cursor acp`. */
  label: string;
}

/** Today's child: `coreSpawn` with piped stdio. Nothing is recorded; the agent dies with the core. */
export function createDirectAcpTransport(opts: DirectAcpTransportOptions): AcpTransport {
  const proc = coreSpawn(opts.argv, {
    cwd: opts.cwd,
    env: childEnv(opts.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  }) as Subprocess<"pipe", "pipe", "pipe">;
  let seq = 0;
  let onStdout: ((line: string, meta: AcpLineMeta) => void) | null = null;
  let onStderr: ((line: string, meta: AcpLineMeta) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onFatal: ((message: string) => void) | null = null;
  const meta = (): AcpLineMeta => ({ seq: ++seq, replay: false, logOnly: false });
  const exited = proc.exited.then((code): number | null => (typeof code === "number" ? code : null));

  async function pumpStdout(): Promise<void> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim().length > 0) onStdout?.(line, meta());
        }
        if (buf.length * 3 >= DIRECT_MAX_STDOUT_BUFFER_BYTES && Buffer.byteLength(buf, "utf8") > DIRECT_MAX_STDOUT_BUFFER_BYTES) {
          onFatal?.(`${opts.label}: stdout exceeded ${DIRECT_MAX_STDOUT_BUFFER_BYTES} bytes without a newline`);
          return;
        }
      }
    } catch {
      /* the stream closed with the process */
    }
    onEnd?.();
  }

  async function pumpStderr(): Promise<void> {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const raw of decoder.decode(value, { stream: true }).split("\n")) {
          const line = raw.trim();
          if (line) onStderr?.(line, meta());
        }
      }
    } catch {
      /* closed */
    }
  }

  return {
    kind: "direct",
    writeLine(line) {
      void proc.stdin.write(`${line}\n`);
      const sink = proc.stdin as { flush?: () => void | Promise<unknown> };
      try {
        void sink.flush?.();
      } catch {
        /* a closed stdin flush is the same as a failed write */
      }
    },
    closeStdin() {
      void proc.stdin.end();
    },
    kill(signal) {
      proc.kill(signal);
    },
    onStdout(cb) {
      onStdout = cb;
    },
    onStdoutEnd(cb) {
      onEnd = cb;
    },
    onStderr(cb) {
      onStderr = cb;
    },
    onFatal(cb) {
      onFatal = cb;
    },
    exited,
    replaying: false,
    onLive(cb) {
      cb();
    },
    answersPermissions: false,
    start() {
      void pumpStdout();
      void pumpStderr();
    },
    dispose() {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
    },
  };
}

// -- the record source (the host client, or a script in a test) -----------------------------------------------

export interface AcpRecordHandlers {
  /** One record, in order, each `seq` once. */
  record(rec: HostRecord): void;
  /** A connection is ready; `lastSeq` is the host's last record at that moment. */
  connected(lastSeq: number): void;
  /** The host is dead; every record its log holds has been delivered. */
  gone(reason: HostLivenessReason): void;
}

/** Where the host's records come from and where commands go. The host client is the only real one. */
export interface AcpRecordSource {
  start(h: AcpRecordHandlers): void;
  send(cmd: HostCommand): Promise<void>;
  close(): void;
}

/** The source over a real `HostClient`: a connection from record 1 (P3). */
export function hostClientSource(client: HostClient): AcpRecordSource {
  return {
    start(h) {
      client.on("record", (rec) => h.record(rec));
      client.on("connected", ({ lastSeq }) => h.connected(lastSeq));
      client.on("gone", ({ reason }) => h.gone(reason));
      // The promise rejects when the host is dead before it could connect (its records were delivered first)
      // and after `close()`; both are reported through `gone` and `dispose`.
      client.connect(0).catch((e: unknown) => {
        if (!(e instanceof HostGoneError) && !(e instanceof HostClientClosedError)) {
          console.warn(`[acp-host-transport] the host connection failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      });
    },
    send: (cmd) => client.send(cmd),
    close: () => client.close(),
  };
}

// -- the host transport -------------------------------------------------------------------------------------------

/** How a frozen driver's version compares with the code's. */
export type AcpDriverVersionStatus = "current" | "older" | "newer";

export function acpDriverVersionStatus(frozenVersion: unknown, currentVersion: number): AcpDriverVersionStatus {
  if (typeof frozenVersion !== "number" || !Number.isInteger(frozenVersion) || frozenVersion < 1) return "newer"; // unreadable: cannot be reproduced
  if (frozenVersion === currentVersion) return "current";
  return frozenVersion < currentVersion ? "older" : "newer";
}

export interface AcpHostTransportCore {
  source: AcpRecordSource;
  runId: string;
  /** The first prompt's `queued_inputs` id; read from the log's first `prompt` command when absent. */
  firstMsg?: string;
  /** The text of a queued message, for a recorded steer. */
  steerText?: (msg: string) => Promise<string | null>;
  /** `driver.version` of the frozen options against the code's own. */
  driverVersion: { frozen: number; current: number };
  /** The launch policy answers `session/request_permission` (P7): the driver must not. */
  answersPermissions: boolean;
  stallMs?: number;
  sliceMs?: number;
}

type WriteKind = "request" | "notification" | "response" | "other";

interface Held {
  key: string;
  kind: WriteKind;
  line: string;
  msg?: string;
  /** The write's ordinal: the command id is a function of it, so a line sent twice is run once by the host. */
  n: number;
}

interface Classified {
  id?: AcpRpcId;
  method?: string;
  isReply: boolean;
}

function rpcKey(id: AcpRpcId): string {
  return `${typeof id}:${id}`;
}

function classify(line: string): Classified | null {
  if (line.length > MAX_CLASSIFY_LINE_CHARS || !line.startsWith("{")) return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: Classified = { isReply: false };
  if (typeof o.id === "number" || typeof o.id === "string") out.id = o.id;
  if (typeof o.method === "string") out.method = o.method;
  out.isReply = out.id !== undefined && out.method === undefined && ("result" in o || "error" in o);
  return out;
}

function writeKey(c: Classified | null): { key: string; kind: WriteKind } {
  if (!c) return { key: "", kind: "other" };
  if (c.method !== undefined && c.id !== undefined) return { key: `req:${rpcKey(c.id)}:${c.method}`, kind: "request" };
  if (c.method !== undefined) return { key: `note:${c.method}`, kind: "notification" };
  if (c.id !== undefined) return { key: `resp:${rpcKey(c.id)}`, kind: "response" };
  return { key: "", kind: "other" };
}

function recordKey(rec: Extract<HostRecord, { k: "sent" }>): string {
  if (rec.method !== undefined && rec.rpc !== undefined) return `req:${rpcKey(rec.rpc)}:${rec.method}`;
  if (rec.method !== undefined) return `note:${rec.method}`;
  if (rec.rpc !== undefined) return `resp:${rpcKey(rec.rpc)}`;
  return "";
}

/** The walked part of the queue is dropped once it is this long. */
const COMPACT_AFTER = 4096;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Waiter {
  key: string;
  resolve: (r: "ok" | "stalled") => void;
  timer: ReturnType<typeof setTimeout>;
}

type SentRecord = Extract<HostRecord, { k: "sent" }>;

/** The transport over a record source. `createAcpHostTransport` is how a driver gets one. */
export class AcpHostTransport implements AcpTransport {
  readonly kind = "host" as const;
  readonly answersPermissions: boolean;
  readonly exited: Promise<number | null>;

  private readonly o: AcpHostTransportCore;
  private readonly stallMs: number;
  private readonly sliceMs: number;
  private resolveExited!: (code: number | null) => void;
  private exitedFlag = false;

  private hooks: AcpReplayHooks | null = null;
  private stdoutCb: ((line: string, meta: AcpLineMeta) => void) | null = null;
  private stderrCb: ((line: string, meta: AcpLineMeta) => void) | null = null;
  private endCbs: Array<() => void> = [];
  private liveCbs: Array<() => void> = [];
  private goneCbs: Array<(reason: HostLivenessReason) => void> = [];

  private queue: HostRecord[] = [];
  private head = 0;
  private windowEnd: number | null = null;
  private lastQueuedSeq = 0;
  private windowPrepared = false;
  private draining = false;
  private replayingFlag = true;
  private logOnlyFlag = false;
  private logOnlyReason: string | null = null;
  private disposed = false;
  private goneReason: HostLivenessReason | null = null;

  private answeredIn = new Map<string, string>();
  private prompts = new Set<string>();
  private promptReplies = new Set<string>();
  private promptsInWindow = 0;
  private firstMsgFromLog: string | null = null;

  private held: Held[] = [];
  private writes = 0;
  private heldKill = false;
  private waiter: Waiter | null = null;
  private restartResolve!: (reason: string) => void;
  /** Resolves with the reason when the run must be started again (§3.3 row 6): log-only with no prompt sent. */
  readonly restartNeeded: Promise<string>;
  private sliceStart = 0;
  /** The `seq` of the last record taken from the queue. */
  private walked = 0;

  constructor(core: AcpHostTransportCore) {
    this.o = core;
    this.answersPermissions = core.answersPermissions;
    this.stallMs = core.stallMs ?? REPLAY_STALL_MS;
    this.sliceMs = core.sliceMs ?? REPLAY_SLICE_MS;
    this.exited = new Promise<number | null>((resolve) => {
      this.resolveExited = resolve;
    });
    this.restartNeeded = new Promise<string>((resolve) => {
      this.restartResolve = resolve;
    });
    if (acpDriverVersionStatus(core.driverVersion.frozen, core.driverVersion.current) === "newer") {
      this.logOnlyFlag = true;
      this.logOnlyReason = `the run's driver version ${String(core.driverVersion.frozen)} is newer than this code's ${core.driverVersion.current}`;
    }
    core.source.start({
      record: (rec) => this.onRecord(rec),
      connected: (lastSeq) => this.onConnected(lastSeq),
      gone: (reason) => this.handleGone(reason),
    });
  }

  get replaying(): boolean {
    return this.replayingFlag;
  }

  /** True once the run went log-only (a stuck replay, or a driver this code can't reproduce). */
  get logOnly(): boolean {
    return this.logOnlyFlag;
  }

  get logOnlyWhy(): string | null {
    return this.logOnlyReason;
  }

  /** The host is dead and every record was delivered. The driver is not told: whether the run ended is the log's `exit`. */
  onGone(cb: (reason: HostLivenessReason) => void): void {
    this.goneCbs.push(cb);
    if (this.goneReason) cb(this.goneReason);
  }

  onStdout(cb: (line: string, meta: AcpLineMeta) => void): void {
    this.stdoutCb = cb;
  }
  onStdoutEnd(cb: () => void): void {
    this.endCbs.push(cb);
  }
  onStderr(cb: (line: string, meta: AcpLineMeta) => void): void {
    this.stderrCb = cb;
  }
  onFatal(_cb: (message: string) => void): void {
    /* a host takes lines up to 32 MB; there is no transport-level failure to report */
  }
  onLive(cb: () => void): void {
    if (!this.replayingFlag) cb();
    else this.liveCbs.push(cb);
  }

  start(hooks: AcpReplayHooks): void {
    this.hooks = hooks;
    void this.drain();
  }

  // -- what the driver produces ---------------------------------------------------------------------------------

  writeLine(line: string, meta: AcpWriteMeta = {}): void {
    if (this.disposed || this.exitedFlag) return;
    const c = classify(line);
    const { key, kind } = writeKey(c);
    const held: Held = { key, kind, line, n: ++this.writes, ...(meta.msg !== undefined ? { msg: meta.msg } : {}) };
    if (c?.method === "session/prompt" && held.msg === undefined) held.msg = this.firstMsg() ?? undefined;
    if (!this.replayingFlag) {
      this.sendLine(held);
      return;
    }
    this.held.push(held);
    const w = this.waiter;
    if (w && w.key === key) this.satisfyWaiter(w, "ok");
  }

  kill(): void {
    if (this.disposed || this.exitedFlag) return;
    if (this.replayingFlag) {
      this.heldKill = true;
      return;
    }
    this.sendStop();
  }

  closeStdin(): void {
    this.kill();
  }

  /** Let go: the driver drops its half-done work, nothing settles, the host and its agent are untouched. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.waiter) this.satisfyWaiter(this.waiter, "ok");
    try {
      this.hooks?.detached();
    } finally {
      this.o.source.close();
    }
  }

  private firstMsg(): string | null {
    return this.o.firstMsg ?? this.firstMsgFromLog;
  }

  private sendLine(h: Held): void {
    const cmd: HostCommand = {
      id: `acp:${this.o.runId}:w${h.n}`,
      type: "stdin-line",
      line: h.line,
      ...(h.msg !== undefined ? { msg: h.msg } : {}),
    };
    this.sendCommand(cmd);
  }

  private sendStop(): void {
    this.sendCommand({ id: `acp:${this.o.runId}:stop`, type: "stop" });
  }

  private sendCommand(cmd: HostCommand): void {
    this.o.source.send(cmd).catch((e: unknown) => {
      if (e instanceof HostGoneError || e instanceof HostClientClosedError) return; // the host is gone or we let go: nothing to send to
      console.warn(`[acp-host-transport] the host refused ${cmd.type} ${cmd.id}: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  // -- what the source delivers -------------------------------------------------------------------------------------

  private onRecord(rec: HostRecord): void {
    if (this.disposed) return;
    this.queue.push(rec);
    this.lastQueuedSeq = rec.seq;
    void this.drain();
  }

  private onConnected(lastSeq: number): void {
    if (this.windowEnd === null) this.windowEnd = lastSeq;
    void this.drain();
  }

  private handleGone(reason: HostLivenessReason): void {
    if (this.disposed) return;
    this.goneReason = reason;
    if (this.windowEnd === null) this.windowEnd = this.lastQueuedSeq;
    void this.drain();
    for (const cb of this.goneCbs) cb(reason);
  }

  /** Every record up to the window's end is queued: replay can start (the lookahead needs all of them). */
  private windowReady(): boolean {
    return this.windowEnd !== null && (this.windowEnd === 0 || this.lastQueuedSeq >= this.windowEnd);
  }

  private prepareWindow(): void {
    this.windowPrepared = true;
    for (let i = this.head; i < this.queue.length; i++) {
      const rec = this.queue[i]!;
      if (rec.seq > this.windowEnd!) break;
      if (rec.k === "cmd" && rec.type === "prompt" && this.firstMsgFromLog === null) this.firstMsgFromLog = rec.msg ?? rec.id;
      if (rec.k !== "sent") continue;
      if (rec.rpc !== undefined && rec.outcome !== undefined && rec.method === undefined) this.answeredIn.set(rpcKey(rec.rpc), rec.outcome);
      if (rec.method === "session/prompt") this.promptsInWindow++;
    }
  }

  /** Walk what is queued, in order, one record at a time. Only one walk runs; a record that arrives meanwhile is queued. */
  private async drain(): Promise<void> {
    if (this.draining || !this.hooks || this.disposed) return;
    if (!this.windowReady()) return;
    this.draining = true;
    try {
      if (!this.windowPrepared) {
        this.prepareWindow();
        this.sliceStart = performance.now();
        if (this.logOnlyFlag) this.enterLogOnlyEffects();
      }
      for (;;) {
        if (this.disposed) return;
        if (this.replayingFlag && this.windowEnd !== null && (this.windowEnd === 0 || this.walked >= this.windowEnd)) this.endReplay();
        const rec = this.queue[this.head];
        if (!rec) break;
        this.head++;
        if (this.head > COMPACT_AFTER && this.head * 2 > this.queue.length) {
          this.queue = this.queue.slice(this.head);
          this.head = 0;
        }
        this.walked = rec.seq;
        await this.consume(rec);
        if (performance.now() - this.sliceStart > this.sliceMs) {
          await yieldToEventLoop();
          this.sliceStart = performance.now();
        }
      }
    } finally {
      this.draining = false;
    }
    // A record that arrived while the last await was pending.
    if (!this.disposed && this.head < this.queue.length) void this.drain();
  }

  private endReplay(): void {
    if (!this.replayingFlag) return;
    this.replayingFlag = false;
    const held = this.held;
    this.held = [];
    // An agent that exited in the log has nobody to read what the driver produced after that.
    if (!this.exitedFlag) {
      for (const h of held) this.sendLine(h);
      if (this.heldKill) this.sendStop();
    }
    this.heldKill = false;
    const cbs = this.liveCbs;
    this.liveCbs = [];
    for (const cb of cbs) cb();
  }

  // -- one record --------------------------------------------------------------------------------------------------

  private async consume(rec: HostRecord): Promise<void> {
    switch (rec.k) {
      case "out":
        this.feedOut(rec.line, rec.seq);
        return;
      case "err":
        this.deliver(() => this.stderrCb?.(rec.line, { seq: rec.seq, replay: this.replayingFlag, logOnly: this.logOnlyFlag }));
        return;
      case "sent":
        await this.onSent(rec);
        return;
      case "exit":
        this.finishAgent(rec.code);
        return;
      case "fail":
        this.deliver(() => this.stderrCb?.(rec.message, { seq: rec.seq, replay: this.replayingFlag, logOnly: this.logOnlyFlag }));
        this.finishAgent(1);
        return;
      default:
        return;
    }
  }

  /** The driver's callbacks run in the walk; one that throws must not end it. */
  private deliver(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      console.warn(`[acp-host-transport] a driver callback threw: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    }
  }

  private finishAgent(code: number | null): void {
    if (this.exitedFlag) return;
    this.exitedFlag = true;
    for (const cb of this.endCbs) this.deliver(cb);
    this.resolveExited(code);
  }

  private feedOut(line: string, seq: number): void {
    const meta: AcpLineMeta = { seq, replay: this.replayingFlag, logOnly: this.logOnlyFlag };
    const c = classify(line);
    if (c) {
      if (c.method !== undefined && c.id !== undefined && seq <= (this.windowEnd ?? 0)) {
        const a = this.answeredIn.get(rpcKey(c.id));
        if (a !== undefined) meta.answered = a;
      }
      if (c.isReply && c.id !== undefined && this.prompts.has(rpcKey(c.id))) {
        this.promptReplies.add(rpcKey(c.id));
        meta.promptReply = true;
        meta.allPromptsReplied = this.promptReplies.size >= this.prompts.size;
      }
    }
    this.deliver(() => this.stdoutCb?.(line, meta));
  }

  private async onSent(rec: SentRecord): Promise<void> {
    if (rec.method === "session/prompt" && rec.rpc !== undefined) this.prompts.add(rpcKey(rec.rpc));
    if (!this.replayingFlag || this.logOnlyFlag) return; // live: our own write, echoed. Log-only: history only
    if (rec.outcome !== undefined && rec.method === undefined) return; // an answer: handed over with its request (meta.answered)
    if (rec.method === "session/cancel") {
      this.deliver(() => this.hooks?.cancel());
      this.takeHeld(recordKey(rec)); // the cancel the driver wrote is the one the log holds; nothing waits for it
      return;
    }
    if (rec.method === "session/prompt" && rec.msg !== undefined && rec.msg !== this.firstMsg()) {
      if (!(await this.replaySteer(rec.msg))) return;
    }
    const key = recordKey(rec);
    if (key === "") return;
    if (this.takeHeld(key)) return;
    const result = await this.waitProduced(key);
    if (result === "stalled") this.enterLogOnly(`replay made no progress for ${this.stallMs} ms, waiting for the driver to produce ${key}`);
  }

  /** A recorded steer: the driver's own `steer`. False when it can't be replayed (the run goes log-only). */
  private async replaySteer(msg: string): Promise<boolean> {
    const hooks = this.hooks;
    if (!hooks?.steer) {
      this.enterLogOnly("the log holds a steer and this driver cannot replay one");
      return false;
    }
    let text: string | null = null;
    try {
      text = (await this.o.steerText?.(msg)) ?? null;
    } catch (e) {
      console.warn(`[acp-host-transport] could not read the steer ${msg}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (text === null) {
      this.enterLogOnly(`the text of the steer ${msg} is not in queued_inputs`);
      return false;
    }
    const steerText = text;
    this.deliver(() => hooks.steer?.(msg, steerText));
    return true;
  }

  private takeHeld(key: string): boolean {
    if (key === "") return false;
    const i = this.held.findIndex((h) => h.key === key);
    if (i < 0) return false;
    this.held.splice(i, 1);
    return true;
  }

  private waitProduced(key: string): Promise<"ok" | "stalled"> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.waiter) this.satisfyWaiter(this.waiter, "stalled");
      }, this.stallMs);
      this.waiter = { key, resolve, timer };
    });
  }

  private satisfyWaiter(w: Waiter, result: "ok" | "stalled"): void {
    clearTimeout(w.timer);
    if (this.waiter === w) this.waiter = null;
    if (result === "ok") this.takeHeld(w.key);
    w.resolve(result);
  }

  // -- log-only --------------------------------------------------------------------------------------------------

  private enterLogOnly(reason: string): void {
    if (this.logOnlyFlag) return;
    this.logOnlyFlag = true;
    this.logOnlyReason = reason;
    this.enterLogOnlyEffects();
  }

  private enterLogOnlyEffects(): void {
    // What the stuck handshake produced is dropped; an answer to a request is kept.
    this.held = this.held.filter((h) => h.kind === "response");
    this.deliver(() => this.hooks?.logOnly());
    if (this.promptsInWindow === 0) {
      // No prompt had been sent: nothing is running that could be lost. Stop the host; §3.3 row 6 starts the run again.
      this.sendStop();
      this.restartResolve(this.logOnlyReason ?? "log-only");
    }
  }
}

// -- creating one ---------------------------------------------------------------------------------------------------

/** The frozen driver options a host stores: a `version` the driver bumps when its request order changes. No secrets. */
export interface AcpFrozenDriver {
  version: number;
  [k: string]: unknown;
}

export interface AcpHostLaunchOptions {
  /** The agent's command line and working directory; its whole environment (the host strips Agetor's tokens). */
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** The first prompt: its `queued_inputs` id and text. */
  first: { msg: string; text: string };
  /** The launch policy for `session/request_permission` (P7) and the strings to redact from every inbound line. */
  acp: { autoReply: AcpAutoReply; redact: string[] };
  /** Test and special-build seams of `launchHost`. */
  hostOptions?: Pick<LaunchHostOptions, "hostCommand" | "hostCommandOptions" | "hostEnv" | "buildId" | "platform" | "launchWaitMs" | "pollMs" | "table" | "spawn">;
}

export interface CreateAcpHostTransportOptions {
  dataDir: string;
  taskId: string;
  runId: string;
  /** The code's own version of this driver. */
  currentDriverVersion: number;
  /** Frozen options with `version`: written to the launch file, read back by `reattach`. */
  driver: AcpFrozenDriver;
  /** `launch` starts a host (§3.1: the first prompt is its first command); `attach` joins one and replays its log. */
  how: { launch: AcpHostLaunchOptions } | { attach: { hostId: string; acp: { autoReply: AcpAutoReply } } };
  steerText?: (msg: string) => Promise<string | null>;
  stallMs?: number;
  sliceMs?: number;
  /** Test seam: records come from here instead of a `HostClient`. */
  source?: AcpRecordSource;
}

export type CreateAcpHostTransportResult =
  | { outcome: "ready"; transport: AcpHostTransport; hostId: string; agent: ProcId | null; launchPending: boolean }
  /** The agent never started (the host's `fail` record, or the host could not be run). Nothing to replay. */
  | { outcome: "failed"; hostId: string; message: string };

/** The first `prompt` command in a host's log: its `queued_inputs` id. Null when the log has none (yet), or none can be read.
 *  Read in slices (`forEachLogFromAsync`), so a large log does not hold the event loop; it stops at the first hit. */
export async function readFirstPromptMsg(dataDir: string, hostId: string): Promise<string | null> {
  let found: string | null = null;
  try {
    await forEachLogFromAsync(
      dataDir,
      hostId,
      0,
      (rec) => {
        if (found === null && rec.k === "cmd" && rec.type === "prompt") found = rec.msg ?? rec.id;
      },
      { cancelled: () => found !== null },
    );
  } catch {
    return found;
  }
  return found;
}

/**
 * A transport for one run, over a new host (`how.launch`: `launchHost`, mode `acp`, the frozen `driver`, the
 * first prompt and the launch policy) or over a host that is already running or dead (`how.attach`: the log is
 * replayed from record 1, P3). Resolves once the host reported `launched`, `fail` or 15 s passed (`launchPending`:
 * the host may still be starting, §3.2 "unknown"; the connection keeps trying and replay begins when it is made).
 * The driver is built next, with this transport, and calls `transport.start`.
 */
export async function createAcpHostTransport(opts: CreateAcpHostTransportOptions): Promise<CreateAcpHostTransportResult> {
  const frozen = opts.driver.version;
  if (typeof frozen !== "number" || !Number.isInteger(frozen) || frozen < 1) {
    throw new TypeError("createAcpHostTransport: the frozen driver options need an integer `version` of at least 1");
  }
  let hostId: string;
  let agent: ProcId | null = null;
  let launchPending = false;
  let firstMsg: string | undefined;
  let permissions: boolean;
  if ("launch" in opts.how) {
    const l = opts.how.launch;
    const result = await launchHost({
      dataDir: opts.dataDir,
      mode: "acp",
      taskId: opts.taskId,
      runId: opts.runId,
      argv: l.argv,
      cwd: l.cwd,
      env: l.env,
      first: l.first,
      driver: opts.driver,
      acp: l.acp,
      idleMs: null,
      ...l.hostOptions,
    });
    hostId = result.id;
    if (result.outcome === "failed") return { outcome: "failed", hostId, message: result.message };
    if (result.outcome === "launched") agent = result.agent;
    else launchPending = true;
    firstMsg = l.first.msg;
    permissions = l.acp.autoReply.kind !== "none";
  } else {
    hostId = opts.how.attach.hostId;
    permissions = opts.how.attach.acp.autoReply.kind !== "none";
    firstMsg = (await readFirstPromptMsg(opts.dataDir, hostId)) ?? undefined;
  }
  const source = opts.source ?? hostClientSource(new HostClient({ dataDir: opts.dataDir, id: hostId }));
  const transport = new AcpHostTransport({
    source,
    runId: opts.runId,
    ...(firstMsg !== undefined ? { firstMsg } : {}),
    ...(opts.steerText ? { steerText: opts.steerText } : {}),
    driverVersion: { frozen, current: opts.currentDriverVersion },
    answersPermissions: permissions,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.sliceMs !== undefined ? { sliceMs: opts.sliceMs } : {}),
  });
  return { outcome: "ready", transport, hostId, agent, launchPending };
}
