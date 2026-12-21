// The core's connection to one host (docs/plans/agent-host-claude-sdk.md §3.1 rules 1 to 3, P3, §7.1).
//
//   core -> host   hello {v, key, afterSeq}, cmd {id, type, ...}
//   host -> core   ready {v, lastSeq}, record {rec}, ack {id}, reply {id, ok, ...}, error {id?, message}
//
// What this client does:
//  - `connect(afterSeq)` says hello, waits for `ready`, then delivers `record` events in order, each
//    sequence number once (P3: a core that (re)starts asks from 0 and replays the whole log; a
//    reconnect inside one client asks from the last record it delivered).
//  - `send(cmd)` resolves when the host acknowledges `cmd.id`, and rejects when the host answers with
//    an `error` for it. A command the host has not acknowledged stays pending through a lost
//    connection and is sent again after the reconnect; the host acknowledges a repeated id and does
//    not run it twice (rule 3), so that is safe. Callers pass the id: for a prompt, the
//    `queued_inputs` row id.
//  - `request(op, args)` asks the host about its live session and resolves with the answer. It belongs to
//    the connection it was written to: it never waits for one, is never sent again, and is lost when that
//    connection ends, because a repeated change could be applied twice.
//  - It reconnects with a backoff of 100 ms to 5 s with jitter and gives up only when the registry
//    says the host is dead (`gone`). While the registry says alive or unknown it keeps trying.
//  - A lost connection never settles anything. This class has no way to finish, settle or cancel a
//    run: it emits `connected`, `disconnected`, `record` and `gone`, and whoever owns the run decides
//    what those mean (§7.1: "Losing a connection never settles a run"; `host/client.test.ts` pins it).
//
// The key comes from the host's `.json` on every attempt and is never logged or put in an error.

import { statSync } from "node:fs";
import type { ClaudeExtOp, ClaudeExtOpError } from "../../shared/claude-ext.ts";
import { hostPaths } from "./paths.ts";
import {
  dialEndpoint,
  hostLiveness,
  readHostState,
  setLocalHostLink,
  type HostLiveness,
  type HostLivenessReason,
  type LocalHostLink,
} from "./registry.ts";
import { ExtOpError } from "./mode.ts";
import { forEachHostRecord, forEachHostRecordAsync, readHostLog, type ReadHostLogResult, type StreamHostLogResult } from "./log.ts";
import {
  HOST_PROTOCOL,
  MAX_FRAME_BYTES,
  REPLACED_BY_NEWER_CONNECTION,
  encodeCoreMessage,
  isHostId,
  parseEndpoint,
  parseMessage,
  type HostCommand,
  type HostRecord,
} from "./protocol.ts";

export const BACKOFF_MIN_MS = 100;
export const BACKOFF_MAX_MS = 5_000;
/** A ready connection must stay up at least this long before the reconnect backoff resets. */
export const STABLE_CONNECTION_MS = 5_000;
const CONNECT_TIMEOUT_MS = 5_000;
const HELLO_TIMEOUT_MS = 5_000;
const DISCONNECT_LOG_COOLDOWN_MS = 10_000;

/** The delay before reconnect attempt number `attempt` (0 for the first): 100 ms growing by doubling to
 *  5 s, with jitter, always inside [100 ms, 5 s]. `random` is in [0, 1). */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.max(0, Math.min(attempt, 20)));
  const lo = Math.max(BACKOFF_MIN_MS, base * 0.5);
  const hi = Math.min(BACKOFF_MAX_MS, Math.max(base * 1.25, BACKOFF_MIN_MS));
  return Math.round(lo + (hi - lo) * Math.min(Math.max(random(), 0), 1));
}

/** The host answered a command with an `error`. */
export class HostCommandError extends Error {
  readonly commandId: string;
  constructor(commandId: string, message: string) {
    super(`the host refused command ${commandId}: ${message}`);
    this.name = "HostCommandError";
    this.commandId = commandId;
  }
}

/** The registry says the host is dead: this client will not reconnect. */
export class HostGoneError extends Error {
  readonly reason: HostLivenessReason;
  constructor(reason: HostLivenessReason) {
    super(`the agent host is gone (${reason})`);
    this.name = "HostGoneError";
    this.reason = reason;
  }
}

/** `close()` was called. */
export class HostClientClosedError extends Error {
  constructor() {
    super("the host client was closed");
    this.name = "HostClientClosedError";
  }
}

/** The host is from a build that has no `request`: only a new session can answer. */
export class HostUnsupportedError extends Error {
  constructor(message: string) {
    super(`the agent host does not answer requests: ${message}`);
    this.name = "HostUnsupportedError";
  }
}

/** There is no connection to ask on, or it ended before the answer came. The host may have done what was asked. */
export class HostRequestLostError extends Error {
  constructor() {
    super("the connection to the agent host ended before it answered");
    this.name = "HostRequestLostError";
  }
}

/** The host did not answer in time. It may still do what was asked; a late answer is ignored. */
export class HostRequestTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(op: ClaudeExtOp, timeoutMs: number) {
    super(`the agent host did not answer "${op}" in ${timeoutMs} ms`);
    this.name = "HostRequestTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** The codes this build knows; a newer host's other code is `failed`. */
const EXT_OP_ERRORS: Record<ClaudeExtOpError, true> = { unsupported: true, busy: true, "no-session": true, invalid: true, failed: true };

export interface HostClientEvents {
  /** A connection is ready (the host accepted the key). `lastSeq` is the host's last record. */
  connected: { lastSeq: number };
  /** A ready connection ended. The client reconnects by itself; nothing about any run changed. */
  disconnected: { reason: string };
  /** One record, in order, each `seq` once. */
  record: HostRecord;
  /** The registry says the host is dead. Every record the log holds has been delivered first. */
  gone: { reason: HostLivenessReason };
}

export interface HostClientOptions {
  dataDir: string;
  id: string;
  /** The registry's answer after a failed connection; default `hostLiveness` without a new probe. */
  liveness?: (o: { connectFailed: boolean }) => Promise<HostLiveness>;
  /** Waits between attempts; default a timer that `close()` cuts short. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1). */
  random?: () => number;
  connectTimeoutMs?: number;
  helloTimeoutMs?: number;
  /** How long a ready connection must last before the reconnect backoff resets. */
  stableConnectionMs?: number;
  /** Clock source for stability and log-throttle timing (tests). */
  now?: () => number;
}

interface Pending {
  cmd: HostCommand;
  frame: string | null;
  resolve(): void;
  reject(e: Error): void;
  promise: Promise<void>;
}

/** A request waiting for its `reply`. */
interface OpenRequest {
  timer: ReturnType<typeof setTimeout>;
  resolve(data: unknown): void;
  reject(e: Error): void;
}

interface Connection {
  socket: Bun.Socket<undefined> | null;
  chunks: Buffer[];
  bytes: number;
  out: Buffer[];
  ready: boolean;
  readyAt: number | null;
  closed: boolean;
  dropReason: string | null;
  replaced: boolean;
  handshake: ReturnType<typeof setTimeout> | null;
  /** The requests written to this connection, by id. They end with it. */
  requests: Map<string, OpenRequest>;
  /** Called once when the connection is over, by whichever side ended it. */
  finish: () => void;
}

type Listeners = { [K in keyof HostClientEvents]: Set<(arg: HostClientEvents[K]) => void> };

export class HostClient {
  private readonly dataDir: string;
  private readonly id: string;
  private readonly liveness: (o: { connectFailed: boolean }) => Promise<HostLiveness>;
  private readonly sleeper: ((ms: number) => Promise<void>) | null;
  private readonly random: () => number;
  private readonly connectTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly stableConnectionMs: number;
  private readonly now: () => number;
  private readonly listeners: Listeners = { connected: new Set(), disconnected: new Set(), record: new Set(), gone: new Set() };
  private readonly pending = new Map<string, Pending>();
  private conn: Connection | null = null;
  private link: LocalHostLink | null = null;
  private delivered = 0;
  private started: Promise<{ lastSeq: number }> | null = null;
  private resolveFirst!: (v: { lastSeq: number }) => void;
  /** Set by `connect()`; absent when `close()` is called before it. */
  private rejectFirst: ((e: Error) => void) | null = null;
  private firstDone = false;
  private closedFlag = false;
  private goneReason: HostLivenessReason | null = null;
  private wake: (() => void) | null = null;
  private lastLogReason: string | null = null;
  private lastLogAt = 0;

  constructor(opts: HostClientOptions) {
    if (!isHostId(opts.id)) throw new Error(`invalid host id: ${JSON.stringify(opts.id)}`);
    this.dataDir = opts.dataDir;
    this.id = opts.id;
    this.liveness = opts.liveness ?? ((o) => hostLiveness(opts.dataDir, opts.id, { connectFailed: o.connectFailed }));
    this.sleeper = opts.sleep ?? null;
    this.random = opts.random ?? Math.random;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
    this.helloTimeoutMs = opts.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
    this.stableConnectionMs = opts.stableConnectionMs ?? STABLE_CONNECTION_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Is a connection ready right now? */
  get connected(): boolean {
    return this.conn?.ready === true;
  }

  /** The `seq` of the last record delivered. */
  get lastSeq(): number {
    return this.delivered;
  }

  on<K extends keyof HostClientEvents>(event: K, cb: (arg: HostClientEvents[K]) => void): () => void {
    this.listeners[event].add(cb);
    return () => {
      this.listeners[event].delete(cb);
    };
  }

  private emit<K extends keyof HostClientEvents>(event: K, arg: HostClientEvents[K]): void {
    for (const cb of [...this.listeners[event]]) {
      try {
        cb(arg);
      } catch (e) {
        console.warn(`[host-client ${this.id}] a ${event} listener threw: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /**
   * Start connecting and keep the connection. Resolves with the host's last sequence number once the
   * first connection is ready; records from `afterSeq + 1` on are then delivered as `record` events
   * (0 replays the whole log, which is what a core that just started wants, P3). Rejects with
   * `HostGoneError` when the host is dead before it could connect (the records its log holds have
   * been delivered first) and with `HostClientClosedError` after `close()`. Calling it again returns
   * the same promise.
   */
  connect(afterSeq = 0): Promise<{ lastSeq: number }> {
    if (this.started) return this.started;
    if (this.closedFlag) return Promise.reject(new HostClientClosedError());
    this.delivered = Math.max(0, Math.trunc(afterSeq));
    this.started = new Promise<{ lastSeq: number }>((resolve, reject) => {
      this.resolveFirst = resolve;
      this.rejectFirst = reject;
    });
    this.started.catch(() => {}); // a caller that ignores the promise must not cause an unhandled rejection
    this.run().catch((e: unknown) => {
      // An unexpected failure of the loop itself must not leave the caller waiting for ever.
      console.warn(`[host-client ${this.id}] the connection loop failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!this.firstDone) {
        this.firstDone = true;
        this.rejectFirst?.(e instanceof Error ? e : new Error(String(e)));
      }
    });
    return this.started;
  }

  /**
   * Send a command and resolve when the host has acknowledged its id. A command stays pending through
   * a lost connection, is sent again after the reconnect, and is dropped only by an `error` for it,
   * `close()` or the host being gone. Sending an id that is still pending returns the same promise.
   */
  send(cmd: HostCommand): Promise<void> {
    if (this.closedFlag) return Promise.reject(new HostClientClosedError());
    if (this.goneReason) return Promise.reject(new HostGoneError(this.goneReason));
    const existing = this.pending.get(cmd.id);
    if (existing) return existing.promise;
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const entry: Pending = { cmd, frame: null, resolve, reject, promise };
    this.pending.set(cmd.id, entry);
    if (this.conn?.ready) this.writeCommand(this.conn, entry);
    return promise;
  }

  /**
   * Ask the host about its live session, or change its servers (`ClaudeExtOpMap` in `shared/claude-ext.ts`). Rejects with
   * `ExtOpError` when the host answered that it was not done, `HostUnsupportedError` for a host of an older build,
   * `HostRequestLostError` with no connection or when it ends first, and `HostRequestTimeoutError` after `timeoutMs`, which
   * ends this wait and nothing on the host. It is sent once and never again.
   */
  request(op: ClaudeExtOp, args: unknown, opts: { timeoutMs: number }): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const c = this.conn;
      if (!c || !c.ready || c.closed) {
        reject(new HostRequestLostError());
        return;
      }
      const id = crypto.randomUUID();
      const frame = Buffer.from(encodeCoreMessage({ t: "cmd", id, type: "request", op, args }));
      const timer = setTimeout(() => {
        if (c.requests.delete(id)) reject(new HostRequestTimeoutError(op, opts.timeoutMs));
      }, opts.timeoutMs);
      c.requests.set(id, { timer, resolve, reject });
      this.enqueue(c, frame);
    });
  }

  /** Stop for good: end the connection and the reconnecting; pending commands are rejected. */
  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    this.dropLink();
    const c = this.conn;
    if (c) this.endConnection(c);
    this.failPending(new HostClientClosedError());
    this.wake?.();
    if (!this.firstDone) {
      this.firstDone = true;
      this.rejectFirst?.(new HostClientClosedError());
    }
  }

  // -- the loop --------------------------------------------------------------------------------------------

  private async run(): Promise<void> {
    let attempt = 0;
    while (!this.closedFlag) {
      const result = await this.attemptOnce();
      if (this.closedFlag) return;
      if (result.outcome === "ended") {
        // Only reset the backoff after a connection stayed up long enough to be healthy;
        // an immediate post-`ready` drop (e.g. two clients evicting each other) backs off.
        attempt = result.stable ? 0 : attempt + 1;
      } else {
        let live: HostLiveness;
        try {
          live = await this.liveness({ connectFailed: true });
        } catch (e) {
          console.warn(`[host-client ${this.id}] the liveness check failed: ${e instanceof Error ? e.message : String(e)}`);
          live = { kind: "unknown", reason: "lookup-failed", taskId: null, runId: null, mode: null };
        }
        if (this.closedFlag) return;
        if (live.kind === "dead") {
          await this.finishGone(live.reason);
          return;
        }
        attempt += 1;
      }
      await this.pause(backoffDelay(attempt === 0 ? 0 : attempt - 1, this.random));
    }
  }

  private pause(ms: number): Promise<void> {
    if (this.sleeper) return this.sleeper(ms);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  /** The host is dead: hand over whatever its log holds that was not delivered, then say so. The log is read
   *  in slices of about 20 ms with the event loop running in between, so a log of hundreds of megabytes
   *  does not freeze the core; the records keep their order, and `gone` comes after the last of them. */
  private async finishGone(reason: HostLivenessReason): Promise<void> {
    try {
      await forEachHostRecordAsync(hostPaths(this.dataDir, this.id).log, (rec) => this.deliver(rec), {
        afterSeq: this.delivered,
        cancelled: () => this.closedFlag,
      });
    } catch {
      /* no log, or one we may not read: nothing more to hand over */
    }
    if (this.closedFlag) return;
    this.goneReason = reason;
    this.failPending(new HostGoneError(reason));
    if (!this.firstDone) {
      this.firstDone = true;
      this.rejectFirst?.(new HostGoneError(reason));
    }
    this.emit("gone", { reason });
  }

  private failPending(e: Error): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const p of all) p.reject(e);
  }

  private deliver(rec: HostRecord): void {
    if (rec.seq <= this.delivered) return; // seen already: a replay after a reconnect
    this.delivered = rec.seq;
    this.emit("record", rec);
  }

  // -- one connection ----------------------------------------------------------------------------------------

  private async attemptOnce(): Promise<{ outcome: "ended"; stable: boolean } | { outcome: "failed" }> {
    const st = readHostState(this.dataDir, this.id);
    if (st.kind !== "ok") return { outcome: "failed" };
    const ep = parseEndpoint(st.state.endpoint);
    if (!ep) return { outcome: "failed" };
    let finish!: () => void;
    const ended = new Promise<void>((r) => {
      finish = r;
    });
    const c: Connection = {
      socket: null,
      chunks: [],
      bytes: 0,
      out: [],
      ready: false,
      readyAt: null,
      closed: false,
      dropReason: null,
      replaced: false,
      handshake: null,
      requests: new Map(),
      finish,
    };
    const endWith = (reason: string): void => {
      if (c.dropReason === null) c.dropReason = reason;
      this.endConnection(c);
    };
    const handlers: Bun.SocketHandler<undefined> = {
      data: (_s, data) => this.onData(c, data),
      drain: () => this.flush(c),
      close: () => endWith("socket closed"),
      error: () => endWith("socket error"),
      connectError: () => endWith("connect error"),
    };
    try {
      c.socket = await dialEndpoint(ep, handlers, this.connectTimeoutMs);
    } catch {
      return { outcome: "failed" };
    }
    if (this.closedFlag) {
      endWith("client closed");
      return { outcome: "failed" };
    }
    this.conn = c;
    c.handshake = setTimeout(() => endWith("handshake timed out"), this.helloTimeoutMs);
    this.enqueue(c, Buffer.from(encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key: st.state.key, afterSeq: this.delivered })));
    await ended;
    this.endConnection(c);
    if (this.conn === c) this.conn = null;
    if (!c.ready) return { outcome: "failed" };
    this.dropLink();
    const stable = c.readyAt !== null && this.now() - c.readyAt >= this.stableConnectionMs;
    const reason =
      c.replaced && (c.dropReason === null || c.dropReason === "socket closed")
        ? REPLACED_BY_NEWER_CONNECTION
        : (c.dropReason ?? "the connection to the host ended");
    if (!this.closedFlag) {
      const t = this.now();
      if (reason !== this.lastLogReason || t - this.lastLogAt >= DISCONNECT_LOG_COOLDOWN_MS) {
        this.lastLogReason = reason;
        this.lastLogAt = t;
        console.warn(`[host-client ${this.id}] disconnected (${reason})`);
      }
      this.emit("disconnected", { reason });
    }
    return { outcome: "ended", stable };
  }

  private endConnection(c: Connection): void {
    if (c.handshake) {
      clearTimeout(c.handshake);
      c.handshake = null;
    }
    c.closed = true;
    const lost = [...c.requests.values()];
    c.requests.clear();
    for (const r of lost) {
      clearTimeout(r.timer);
      r.reject(new HostRequestLostError());
    }
    try {
      c.socket?.terminate();
    } catch {
      /* closed */
    }
    c.finish();
  }

  private enqueue(c: Connection, buf: Buffer): void {
    c.out.push(buf);
    this.flush(c);
  }

  private flush(c: Connection): void {
    while (c.out.length > 0 && c.socket && !c.closed) {
      const head = c.out[0]!;
      let n: number;
      try {
        n = c.socket.write(head);
      } catch {
        c.dropReason ??= "socket write threw";
        this.endConnection(c);
        return;
      }
      if (n < 0) {
        c.dropReason ??= "socket write failed";
        this.endConnection(c);
        return;
      }
      if (n < head.length) {
        c.out[0] = head.subarray(n);
        return;
      }
      c.out.shift();
    }
  }

  private writeCommand(c: Connection, p: Pending): void {
    p.frame ??= `${JSON.stringify({ t: "cmd", ...p.cmd })}\n`;
    this.enqueue(c, Buffer.from(p.frame));
  }

  /** Take a request off its connection, or undefined for an id nobody waits for (it timed out, or another core asked). */
  private takeRequest(c: Connection, id: unknown): OpenRequest | undefined {
    const r = typeof id === "string" ? c.requests.get(id) : undefined;
    if (r) {
      c.requests.delete(id as string);
      clearTimeout(r.timer);
    }
    return r;
  }

  private dropLink(): void {
    if (this.link) {
      setLocalHostLink(this.id, null);
      this.link = null;
    }
  }

  private onData(c: Connection, data: Buffer): void {
    let start = 0;
    while (start < data.length && !c.closed) {
      const nl = data.indexOf(0x0a, start);
      const end = nl < 0 ? data.length : nl;
      if (c.bytes + (end - start) > MAX_FRAME_BYTES) {
        c.dropReason ??= "frame exceeded MAX_FRAME_BYTES";
        return this.endConnection(c);
      }
      if (nl < 0) {
        c.chunks.push(Buffer.from(data.subarray(start)));
        c.bytes += data.length - start;
        return;
      }
      const piece = data.subarray(start, nl);
      const whole = c.chunks.length > 0 ? Buffer.concat([...c.chunks, piece], c.bytes + piece.length) : piece;
      c.chunks = [];
      c.bytes = 0;
      start = nl + 1;
      if (whole.length === 0) continue;
      try {
        this.onLine(c, whole.toString("utf8"));
      } catch (e) {
        console.warn(`[host-client ${this.id}] a message could not be handled: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  private onLine(c: Connection, line: string): void {
    const msg = parseMessage(line);
    if (!msg) return;
    switch (msg.t) {
      case "record": {
        const rec = msg.rec as HostRecord | undefined;
        if (rec && typeof rec.seq === "number" && typeof rec.k === "string") this.deliver(rec);
        return;
      }
      case "ready": {
        if (c.ready) return;
        c.ready = true;
        c.readyAt = this.now();
        if (c.handshake) {
          clearTimeout(c.handshake);
          c.handshake = null;
        }
        const lastSeq = typeof msg.lastSeq === "number" ? msg.lastSeq : 0;
        this.link = { send: (cmd) => this.send(cmd) };
        setLocalHostLink(this.id, this.link);
        for (const p of this.pending.values()) this.writeCommand(c, p); // not acknowledged yet: send again, the host dedupes
        if (!this.firstDone) {
          this.firstDone = true;
          this.resolveFirst({ lastSeq });
        }
        this.emit("connected", { lastSeq });
        return;
      }
      case "ack": {
        const p = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
        if (p) {
          this.pending.delete(p.cmd.id);
          p.resolve();
        }
        return;
      }
      case "reply": {
        const r = this.takeRequest(c, msg.id);
        if (!r) return;
        if (msg.ok === true) {
          r.resolve(msg.data);
          return;
        }
        const code = typeof msg.code === "string" && Object.hasOwn(EXT_OP_ERRORS, msg.code) ? (msg.code as ClaudeExtOpError) : "failed";
        r.reject(new ExtOpError(code, typeof msg.message === "string" ? msg.message : "unknown error"));
        return;
      }
      case "error": {
        const message = typeof msg.message === "string" ? msg.message : "unknown error";
        const r = this.takeRequest(c, msg.id);
        if (r) {
          r.reject(new HostUnsupportedError(message)); // it does not know the command type
          return;
        }
        const p = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined;
        if (p) {
          this.pending.delete(p.cmd.id);
          p.reject(new HostCommandError(p.cmd.id, message));
        } else if (message === REPLACED_BY_NEWER_CONNECTION) {
          c.replaced = true;
        } else {
          console.warn(`[host-client ${this.id}] the host reported: ${message}`);
        }
        return;
      }
      default:
        return;
    }
  }
}

// -- replay with no socket -------------------------------------------------------------------------------------

/** The most the synchronous readers below take: a bigger log is read with `forEachLogFromAsync`. */
export const READ_LOG_MAX_BYTES = 16 * 1024 * 1024;

/** A log is too large for a synchronous read; use `forEachLogFromAsync`. */
export class HostLogTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit: number) {
    super(`the host log is ${bytes} bytes, over the ${limit} byte limit of a synchronous read; read it with forEachLogFromAsync`);
    this.name = "HostLogTooLargeError";
    this.bytes = bytes;
    this.limit = limit;
  }
}

function refuseLarge(logPath: string, maxBytes: number): void {
  const size = statSync(logPath).size;
  if (size > maxBytes) throw new HostLogTooLargeError(size, maxBytes);
}

/** The records of a host's log after `afterSeq`, read from the file: for a host that is dead, or to look
 *  without connecting. The file is opened without following a link and must be ours and 0600 (not on
 *  Windows). A torn last line is dropped. Records at or below `afterSeq` are not parsed. Reads in one go,
 *  so it refuses a log over `maxBytes` (default `READ_LOG_MAX_BYTES`) with `HostLogTooLargeError`: use
 *  `forEachLogFromAsync` for a log of any size. */
export function readLogFrom(dataDir: string, id: string, afterSeq = 0, maxBytes = READ_LOG_MAX_BYTES): ReadHostLogResult {
  const file = hostPaths(dataDir, id).log;
  refuseLarge(file, maxBytes);
  return readHostLog(file, { afterSeq });
}

/** `readLogFrom`, one record at a time, without holding the records in memory (same size limit: the read is still one go). */
export function forEachLogFrom(
  dataDir: string,
  id: string,
  afterSeq: number,
  onRecord: (rec: HostRecord) => void,
  maxBytes = READ_LOG_MAX_BYTES,
): StreamHostLogResult {
  const file = hostPaths(dataDir, id).log;
  refuseLarge(file, maxBytes);
  return forEachHostRecord(file, onRecord, { afterSeq });
}

/** `forEachLogFrom` for a log of any size: reads in slices of about 20 ms and lets the event loop run in
 *  between (`onRecord`'s own time counts). The replay path of the core. */
export function forEachLogFromAsync(
  dataDir: string,
  id: string,
  afterSeq: number,
  onRecord: (rec: HostRecord) => void,
  opts: { sliceMs?: number; cancelled?: () => boolean } = {},
): Promise<StreamHostLogResult> {
  return forEachHostRecordAsync(hostPaths(dataDir, id).log, onRecord, { afterSeq, ...opts });
}
