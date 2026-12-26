// Just enough of gRPC to talk to an Android emulator on this computer
// (docs/architecture/devices.md#android): one message there, one or many back,
// without encryption. And just enough of protocol buffers for its messages.

import http2 from "node:http2";

// ── protocol buffers ────────────────────────────────────────────────────────

function varint(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  while (rest > 127) {
    out.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  return [...out, rest];
}

/** A whole number from zero up. Zero is what a field that isn't there means. */
export const int = (field: number, value: number): number[] => (value ? [...varint(field << 3), ...varint(value)] : []);
export const bytes = (field: number, value: ArrayLike<number>): number[] => [...varint((field << 3) | 2), ...varint(value.length), ...Array.from(value)];
export const text = (field: number, value: string): number[] => bytes(field, new TextEncoder().encode(value));
export const floats = (field: number, values: number[]): number[] => bytes(field, new Uint8Array(new Float32Array(values).buffer));
export const double = (field: number, value: number): number[] => [...varint((field << 3) | 1), ...new Uint8Array(new Float64Array([value]).buffer)];

/** The fields of a message. A field that is given again counts with its last value. */
export class Message {
  readonly #fields = new Map<number, number | Uint8Array>();

  constructor(data: Uint8Array) {
    let at = 0;
    const next = (): number => {
      let value = 0;
      for (let by = 1; ; by *= 128) {
        const byte = data[at++];
        if (byte === undefined) throw new Error("the message ends too soon");
        value += (byte & 127) * by;
        if (byte < 128) return value;
      }
    };
    while (at < data.length) {
      const key = next();
      const field = Math.floor(key / 8);
      const type = key & 7;
      if (type === 0) {
        this.#fields.set(field, next());
        continue;
      }
      const length = type === 2 ? next() : type === 1 ? 8 : type === 5 ? 4 : -1;
      if (length < 0 || at + length > data.length) throw new Error("not a message");
      this.#fields.set(field, data.subarray(at, (at += length)));
    }
  }

  int(field: number): number {
    const v = this.#fields.get(field);
    return typeof v === "number" ? v : 0;
  }

  double(field: number): number {
    const v = this.bytes(field);
    return v.length === 8 ? new DataView(v.buffer, v.byteOffset, 8).getFloat64(0, true) : 0;
  }

  bytes(field: number): Uint8Array {
    const v = this.#fields.get(field);
    return v instanceof Uint8Array ? v : new Uint8Array();
  }

  text(field: number): string {
    return new TextDecoder().decode(this.bytes(field));
  }

  message(field: number): Message {
    return new Message(this.bytes(field));
  }
}

// ── calls ───────────────────────────────────────────────────────────────────

export class GrpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Puts the parts that arrive together again: a zero, the length, and the message. */
export function messageReader(onMessage: (data: Uint8Array) => void): (part: Buffer) => void {
  let parts: Buffer[] = [];
  let have = 0;
  return (part) => {
    parts.push(part);
    have += part.length;
    while (have >= 5) {
      if (parts[0]!.length < 5) parts = [Buffer.concat(parts)];
      const end = 5 + parts[0]!.readUInt32BE(1);
      if (have < end) return;
      const all = Buffer.concat(parts);
      parts = all.length > end ? [all.subarray(end)] : [];
      have = all.length - end;
      onMessage(all.subarray(5, end));
    }
  };
}

const CALL_MS = 5_000;

export interface GrpcStream {
  /** Resolves when it was stopped here, rejects when it ended by itself. */
  ended: Promise<void>;
  stop(): void;
}

export class Grpc {
  readonly #session: http2.ClientHttp2Session;
  readonly #service: string;
  readonly #token: string | null;
  /** Resolves when the other side is gone, or this one closed. */
  readonly closed: Promise<void>;

  constructor(port: number, service: string, token: string | null) {
    this.#service = service;
    this.#token = token;
    this.#session = http2.connect(`http://127.0.0.1:${port}`);
    this.closed = new Promise((resolve) => {
      this.#session.on("close", resolve);
      this.#session.on("error", () => {
        this.#session.destroy();
        resolve();
      });
      this.#session.on("goaway", () => this.#session.destroy());
    });
  }

  close(): void {
    this.#session.destroy();
  }

  stream(method: string, message: number[], onMessage: (data: Uint8Array) => void): GrpcStream {
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    ended.catch(() => {});
    let status: http2.IncomingHttpHeaders = {};
    const took = (headers: http2.IncomingHttpHeaders) => {
      if (headers["grpc-status"] !== undefined) status = headers;
    };
    if (this.#session.destroyed) {
      reject(new GrpcError(14, "it is gone"));
      return { ended, stop: () => {} };
    }
    const call = this.#session.request({
      ":method": "POST",
      ":path": `/${this.#service}/${method}`,
      "content-type": "application/grpc",
      te: "trailers",
      ...(this.#token === null ? {} : { authorization: `Bearer ${this.#token}` }),
    });
    const over = () => {
      const code = status["grpc-status"] === undefined ? 14 : Number(status["grpc-status"]);
      if (code === 0) resolve();
      else reject(new GrpcError(code, decodeURIComponent(String(status["grpc-message"] ?? "it ended the connection"))));
    };
    call.on("response", took);
    call.on("trailers", took);
    call.on("data", messageReader(onMessage));
    // Its last words can come after the end of its answer.
    call.on("end", () => setTimeout(over, 20));
    call.on("close", over);
    call.on("error", over);
    void this.closed.then(over);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    call.end(Buffer.concat([head, Buffer.from(message)]));
    return {
      ended,
      stop: () => {
        resolve();
        call.close(http2.constants.NGHTTP2_CANCEL);
      },
    };
  }

  async call(method: string, message: number[] = []): Promise<Message> {
    let got: Uint8Array = new Uint8Array();
    const { ended, stop } = this.stream(method, message, (data) => {
      got = data;
    });
    const timer = Promise.withResolvers<never>();
    const late = setTimeout(() => timer.reject(new GrpcError(4, `no answer to ${method}`)), CALL_MS);
    try {
      await Promise.race([ended, timer.promise]);
    } catch (e) {
      stop();
      throw e;
    } finally {
      clearTimeout(late);
    }
    return new Message(got);
  }
}
