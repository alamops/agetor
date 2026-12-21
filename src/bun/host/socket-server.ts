// The host's local socket (docs/plans/agent-host-claude-sdk.md §3.1 rules 1 to 3). One JSON
// object per line.
//
//   core -> host   hello {v, key, afterSeq, probe?}    then   cmd {id, type, ...}
//                  (a `probe` hello is answered `ready` and closed; it never replaces the connection a core holds)
//   host -> core   ready {v, lastSeq}, ack {id}, record {rec}, reply {id, ok, ...}, error {id?, message}
//
// Rules this file keeps:
//  - A wrong key or an unsupported protocol closes the connection. The newest valid
//    connection replaces the older one.
//  - A `cmd` is logged, then acked, then run; a repeated id is acked again and not run. Seen
//    ids live as long as the host.
//  - A `cmd` of type `request` is the exception: never logged, acked, remembered or queued behind the
//    commands. It is answered with a `reply` on whichever connection is active when the answer is ready,
//    and with none the answer is dropped (its core gave up when its connection ended).
//  - A record is written to the log before it is sent (the log does that; this file only sends
//    what `HostLog.onAppend` hands it). The log never waits for a reader: a reader that is
//    behind is fed from the file in batches, and nothing but one batch is ever held for it.
//  - Before `hello` a line may be 8 KB, a connection has 10 seconds to say hello, and only a
//    few such connections are open at once; at the cap the oldest is dropped for the newest.

import { timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import type { ClaudeExtOp } from "../../shared/claude-ext.ts";
import type { HostLog, LogReader } from "./log.ts";
import { ExtOpError } from "./mode.ts";
import {
  MAX_FRAME_BYTES,
  MAX_PRE_AUTH_LINE_BYTES,
  REPLACED_BY_NEWER_CONNECTION,
  SUPPORTED_HOST_PROTOCOLS,
  encodeHostMessage,
  isClaudeExtOp,
  isHostCommandType,
  parseMessage,
  recordFrame,
  type Endpoint,
  type HostCommand,
  type HostMessage,
} from "./protocol.ts";

export { REPLACED_BY_NEWER_CONNECTION };
import { seqOfLine } from "./log.ts";

export interface HostServerConfig {
  /** How long a connection may stay silent before its `hello`. */
  handshakeMs: number;
  /** Connections that haven't said hello yet; more are refused. */
  maxPreAuthConnections: number;
}

export const DEFAULT_SERVER_CONFIG: HostServerConfig = { handshakeMs: 10_000, maxPreAuthConnections: 16 };
/** Maximum time to wait for a replaced connection's queued error frame to drain before closing it. */
const REPLACE_FLUSH_TIMEOUT_MS = 250;

export interface HostServerOptions {
  key: string;
  log: HostLog;
  endpoint: Endpoint;
  config?: Partial<HostServerConfig>;
  /** Run a command, after it was logged and acked. Commands run one at a time, in order. */
  onCommand(cmd: HostCommand): void | Promise<void>;
  onCommandError(cmd: HostCommand, err: unknown): void;
  /** Answer a `request`. Called at once, beside the command queue; throws `ExtOpError` for a refusal with a code. */
  onRequest(op: ClaudeExtOp, args: unknown): Promise<unknown>;
  /** A valid connection became the active one (true) or the active one ended (false). */
  onConnectionChange(connected: boolean): void;
  /** Called whenever a connection is dropped, with a safe reason code (never secrets or payloads). */
  onDrop?(reason: string, authed: boolean): void;
}

export interface HostServer {
  /** Where it listens; a TCP port 0 has become the real port. */
  readonly endpoint: Endpoint;
  /** Is a core connected right now? */
  connected(): boolean;
  /** Remember `id` as run, so a command with it is acked and not run (the first prompt). */
  markSeen(id: string): void;
  /** Let the active connection receive what is queued for it (up to `flushMs`), then close everything. */
  close(flushMs: number): Promise<void>;
}

interface Conn {
  socket: Bun.Socket<ConnData>;
  authed: boolean;
  closed: boolean;
  chunks: Buffer[];
  chunkBytes: number;
  /** Next record to put in the queue, and where it starts in the file. */
  nextSeq: number;
  nextOffset: number;
  /** Bytes waiting for the socket. Record frames are added only when this is empty. */
  queue: Buffer[];
  /** True when queue[0] is the unsent tail of a partially written frame (must finish before any new frame). */
  headPartial: boolean;
  /** Set once this connection is being gracefully closed after flushing a terminal error frame. */
  drainingReason: string | null;
  reader: LogReader | null;
  handshake: ReturnType<typeof setTimeout> | null;
}

type ConnData = { conn: Conn };

const PREFIX = Buffer.from('{"t":"record","rec":');
const SUFFIX = Buffer.from("}\n");

function keyMatches(given: unknown, key: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The longest error text a reply carries: an agent's error can quote a whole output. */
const MAX_REPLY_ERROR_CHARS = 4_000;

/** The wire line of a request that was not done. Only the message goes out, never a stack. */
function failedReply(id: string, e: unknown): Buffer {
  const message = (e instanceof Error ? e.message : String(e)).slice(0, MAX_REPLY_ERROR_CHARS);
  return Buffer.from(encodeHostMessage({ t: "reply", id, ok: false, code: e instanceof ExtOpError ? e.code : "failed", message }));
}

/** The wire line of an answer. One that cannot be sent becomes a failure: a line over the limit would make the core drop the
 *  connection, and with it every request in flight. */
function answeredReply(id: string, data: unknown): Buffer {
  const frame = Buffer.from(encodeHostMessage({ t: "reply", id, ok: true, data: data ?? null }));
  if (frame.length - 1 > MAX_FRAME_BYTES) throw new ExtOpError("failed", "the answer is too large to send");
  return frame;
}

export function startHostServer(opts: HostServerOptions): HostServer {
  const config = { ...DEFAULT_SERVER_CONFIG, ...opts.config };
  const { log } = opts;
  const seen = new Set<string>();
  const conns = new Set<Conn>();
  let active: Conn | null = null;
  let commandChain: Promise<void> = Promise.resolve();
  let closing = false;

  const preAuthCount = (): number => {
    let n = 0;
    for (const c of conns) if (!c.authed) n += 1;
    return n;
  };

  const dropConn = (c: Conn, graceful: boolean, reason: string): void => {
    if (c.closed) return;
    c.closed = true;
    if (c.handshake) clearTimeout(c.handshake);
    c.reader?.close();
    c.reader = null;
    c.queue = [];
    c.chunks = [];
    conns.delete(c);
    try {
      opts.onDrop?.(reason, c.authed);
    } catch {
      /* observer failures must not break teardown */
    }
    try {
      if (graceful) c.socket.end();
      else c.socket.terminate();
    } catch {
      /* already closed */
    }
    if (active === c) {
      active = null;
      opts.onConnectionChange(false);
    }
  };

  /** Write queued bytes until the socket won't take more. */
  const flush = (c: Conn): void => {
    while (!c.closed && c.queue.length > 0) {
      const head = c.queue[0]!;
      let n: number;
      try {
        n = c.socket.write(head);
      } catch {
        dropConn(c, false, "socket-write-throw");
        return;
      }
      if (n < 0) {
        dropConn(c, false, "socket-write-failed");
        return;
      }
      if (n >= head.length) {
        c.queue.shift();
        c.headPartial = false;
        continue;
      }
      c.queue[0] = head.subarray(n);
      c.headPartial = true;
      return;
    }
  };

  const sendControl = (c: Conn, m: Exclude<HostMessage, { t: "record" }>): void => {
    if (c.closed) return;
    c.queue.push(Buffer.from(encodeHostMessage(m)));
    flush(c);
  };

  /** Feed a connection from the file until it is caught up or its socket is full. */
  const pump = (c: Conn): void => {
    while (!c.closed && c.queue.length === 0 && c.nextSeq <= log.lastSeq) {
      const reader = c.reader;
      if (!reader) return;
      const batch = reader.readLines(c.nextOffset);
      if (!batch) return;
      const parts: Buffer[] = [];
      let lastSeq = c.nextSeq - 1;
      let start = 0;
      const data = batch.data;
      while (start < data.length) {
        const nl = data.indexOf(0x0a, start);
        const seq = seqOfLine(data, start);
        if (seq >= c.nextSeq) {
          parts.push(PREFIX, data.subarray(start, nl), SUFFIX);
          lastSeq = seq;
        }
        start = nl + 1;
      }
      c.nextOffset = batch.next;
      if (lastSeq >= c.nextSeq) c.nextSeq = lastSeq + 1;
      if (parts.length > 0) {
        c.queue.push(Buffer.concat(parts));
        flush(c);
      }
    }
  };

  const unsubscribe = log.onAppend((rec, line, endOffset) => {
    const c = active;
    if (!c || c.closed) return;
    // Only a reader that is caught up and has nothing queued gets the line straight away;
    // any other is fed from the file when its socket drains.
    if (c.nextSeq !== rec.seq || c.queue.length > 0) return;
    c.queue.push(Buffer.from(recordFrame(line)));
    c.nextSeq = rec.seq + 1;
    c.nextOffset = endOffset;
    flush(c);
  });

  const runCommand = (cmd: HostCommand): void => {
    commandChain = commandChain
      .then(() => opts.onCommand(cmd))
      .catch((err) => opts.onCommandError(cmd, err));
  };

  const onHello = (c: Conn, msg: Record<string, unknown>): void => {
    const v = msg.v;
    const afterSeq = msg.afterSeq;
    if (typeof v !== "number" || !SUPPORTED_HOST_PROTOCOLS.includes(v)) return dropConn(c, false, "unsupported-protocol");
    if (!keyMatches(msg.key, opts.key)) return dropConn(c, false, "bad-key");
    if (typeof afterSeq !== "number" || !Number.isInteger(afterSeq) || afterSeq < 0) return dropConn(c, false, "bad-after-seq");
    if (closing) return dropConn(c, false, "server-closing");
    // A probe asks only whether the key is accepted (`probeHost`): it is answered `ready` and closed, and it never
    // replaces the connection a core holds, so two cores meeting on one host do not evict each other.
    if (msg.probe === true) {
      c.authed = true;
      if (c.handshake) {
        clearTimeout(c.handshake);
        c.handshake = null;
      }
      sendControl(c, { t: "ready", v, lastSeq: log.lastSeq });
      // `end()` lets the queued `ready` out first; a probe is not a connection of the host's.
      conns.delete(c);
      c.closed = true;
      try {
        c.socket.end();
      } catch {
        /* already closed */
      }
      return;
    }
    // Newest valid connection wins.
    const older = active;
    const replacing = older !== null && older !== c;
    c.authed = true;
    if (c.handshake) {
      clearTimeout(c.handshake);
      c.handshake = null;
    }
    if (replacing) {
      active = null; // not a disconnect: the newest connection takes over
      if (older.handshake) {
        clearTimeout(older.handshake);
        older.handshake = null;
      }
      older.reader?.close();
      older.reader = null;
      older.drainingReason = "replaced";
      const frame = Buffer.from(encodeHostMessage({ t: "error", message: REPLACED_BY_NEWER_CONNECTION }));
      // Preserve an in-flight partial frame so JSON framing stays intact; drop unsent replay bytes.
      older.queue = older.headPartial && older.queue.length > 0 ? [older.queue[0]!, frame] : [frame];
      flush(older);
      if (older.closed) {
        /* flush already called dropConn */
      } else if (older.queue.length === 0) {
        dropConn(older, true, "replaced");
      } else {
        const timer = setTimeout(() => dropConn(older, true, "replaced"), REPLACE_FLUSH_TIMEOUT_MS);
        timer.unref?.();
        older.handshake = timer;
      }
    }
    const from = log.locate(afterSeq);
    c.nextSeq = Math.min(afterSeq + 1, log.lastSeq + 1);
    c.nextOffset = from.offset;
    try {
      c.reader = log.reader();
    } catch {
      // A replaced connection already told the listeners `true` and `active` is null now, so `dropConn` would say
      // nothing: report the loss here.
      if (replacing) opts.onConnectionChange(false);
      return dropConn(c, false, "log-reader-failed");
    }
    active = c;
    if (!replacing) opts.onConnectionChange(true);
    sendControl(c, { t: "ready", v, lastSeq: log.lastSeq });
    pump(c);
  };

  /** Never rejects: an unhandled rejection would end the host, and with it the agent. */
  const answerRequest = async (id: string, op: unknown, args: unknown): Promise<void> => {
    let frame: Buffer;
    try {
      if (!isClaudeExtOp(op)) throw new ExtOpError("unsupported", "this host does not know that request");
      frame = answeredReply(id, await opts.onRequest(op, args));
    } catch (e) {
      frame = failedReply(id, e);
    }
    const c = active;
    if (!c || c.closed) return;
    c.queue.push(frame);
    flush(c);
  };

  const onCmd = (c: Conn, msg: Record<string, unknown>): void => {
    const id = msg.id;
    if (typeof id !== "string" || id.length === 0 || id.length > 256) {
      return sendControl(c, { t: "error", message: "cmd needs a string id" });
    }
    if (!isHostCommandType(msg.type)) {
      return sendControl(c, { t: "error", id, message: `unknown command type ${JSON.stringify(msg.type)}` });
    }
    if (msg.type === "request") {
      void answerRequest(id, msg.op, msg.args);
      return;
    }
    if (seen.has(id)) {
      // Already logged and run (or running): acknowledge again, do nothing else.
      return sendControl(c, { t: "ack", id });
    }
    const { t: _t, ...rest } = msg;
    const cmd = rest as unknown as HostCommand;
    try {
      log.append({
        k: "cmd",
        id,
        type: cmd.type,
        ...(typeof cmd.msg === "string" ? { msg: cmd.msg } : {}),
      });
    } catch (e) {
      // Not logged, so not acked and not run, and the id stays unseen: the core may send it again.
      return sendControl(c, { t: "error", id, message: `the command could not be recorded: ${e instanceof Error ? e.message : String(e)}` });
    }
    seen.add(id); // only now: a command that was never logged must not be treated as run
    sendControl(c, { t: "ack", id });
    runCommand(cmd);
  };

  const onLine = (c: Conn, line: string): void => {
    const msg = parseMessage(line);
    if (!msg) return dropConn(c, false, "invalid-json");
    if (!c.authed) {
      if (msg.t !== "hello") return dropConn(c, false, "expected-hello");
      return onHello(c, msg);
    }
    if (msg.t === "cmd") return onCmd(c, msg);
    if (msg.t === "hello") return sendControl(c, { t: "error", message: "already said hello" });
    sendControl(c, { t: "error", message: `unknown message ${JSON.stringify(msg.t)}` });
  };

  const onData = (c: Conn, buf: Buffer): void => {
    let start = 0;
    while (start < buf.length && !c.closed) {
      const nl = buf.indexOf(0x0a, start);
      const limit = c.authed ? MAX_FRAME_BYTES : MAX_PRE_AUTH_LINE_BYTES;
      const end = nl < 0 ? buf.length : nl;
      if (c.chunkBytes + (end - start) > limit) return dropConn(c, false, "frame-too-large");
      if (nl < 0) {
        c.chunks.push(Buffer.from(buf.subarray(start)));
        c.chunkBytes += buf.length - start;
        return;
      }
      const piece = buf.subarray(start, nl);
      const whole = c.chunks.length > 0 ? Buffer.concat([...c.chunks, piece], c.chunkBytes + piece.length) : piece;
      c.chunks = [];
      c.chunkBytes = 0;
      try {
        onLine(c, whole.toString("utf8"));
      } catch {
        return dropConn(c, false, "line-handler-error"); // a failure handling one line ends that connection, never the host
      }
      start = nl + 1;
    }
  };

  const handlers: Bun.SocketHandler<ConnData> = {
    open(socket) {
      const c: Conn = {
        socket,
        authed: false,
        closed: false,
        chunks: [],
        chunkBytes: 0,
        nextSeq: 1,
        nextOffset: 0,
        queue: [],
        headPartial: false,
        drainingReason: null,
        reader: null,
        handshake: null,
      };
      socket.data = { conn: c };
      if (closing) {
        c.closed = true;
        socket.terminate();
        return;
      }
      // At the cap the OLDEST connection that hasn't said hello is dropped and this one admitted: a
      // squatter that fills the slots (easy on loopback TCP) must not lock the real core out.
      while (preAuthCount() >= config.maxPreAuthConnections) {
        const oldest = [...conns].find((x) => !x.authed);
        if (!oldest) break;
        dropConn(oldest, false, "pre-auth-cap");
      }
      conns.add(c);
      c.handshake = setTimeout(() => dropConn(c, false, "handshake-timeout"), config.handshakeMs);
    },
    data(socket, data) {
      const c = socket.data?.conn;
      if (c && !c.closed && c.drainingReason === null) onData(c, data);
    },
    drain(socket) {
      const c = socket.data?.conn;
      if (!c || c.closed) return;
      flush(c);
      if (c.drainingReason !== null) {
        if (c.queue.length === 0) dropConn(c, true, c.drainingReason);
        return;
      }
      if (c.queue.length === 0) pump(c);
    },
    close(socket) {
      const c = socket.data?.conn;
      if (c) dropConn(c, false, "socket-close");
    },
    error(socket) {
      const c = socket.data?.conn;
      if (c) dropConn(c, false, "socket-error");
    },
  };

  let listener: Bun.SocketListener<ConnData> | Bun.TCPSocketListener<ConnData>;
  let endpoint: Endpoint;
  if (opts.endpoint.kind === "unix") {
    rmSync(opts.endpoint.path, { force: true }); // a stale file of a dead host; the id is ours alone
    listener = Bun.listen<ConnData>({ unix: opts.endpoint.path, socket: handlers });
    if (process.platform !== "win32") chmodSync(opts.endpoint.path, 0o600);
    endpoint = opts.endpoint;
  } else {
    const tcp = Bun.listen<ConnData>({ hostname: opts.endpoint.host, port: opts.endpoint.port, socket: handlers });
    listener = tcp;
    endpoint = { kind: "tcp", host: "127.0.0.1", port: tcp.port };
  }

  return {
    endpoint,
    connected: () => active !== null,
    markSeen(id) {
      seen.add(id);
    },
    async close(flushMs) {
      closing = true;
      unsubscribe();
      listener.stop(); // no new connections; the active one is flushed below
      const deadline = Date.now() + flushMs;
      const c = active;
      while (c && !c.closed && c.queue.length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      for (const conn of [...conns]) dropConn(conn, true, "server-closing");
      if (opts.endpoint.kind === "unix") rmSync(opts.endpoint.path, { force: true });
    },
  };
}
