// The line to a Chrome this core started: Chrome's debugging protocol over
// two pipes only the two of them hold. No port is open, and Chrome ends by
// itself when the core does (docs/architecture/browser.md#the-chrome-behind-it).

export interface CdpEvent {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

export interface CdpAnswer {
  id: number;
  result?: unknown;
  error?: { code?: number; message: string };
}

export class CdpError extends Error {}

/** Cuts a stream of bytes into the messages in it, which end in a zero byte. */
export function messageSplitter(onMessage: (text: string) => void): (chunk: Uint8Array) => void {
  let parts: Uint8Array[] = [];
  return (chunk) => {
    let from = 0;
    for (;;) {
      const end = chunk.indexOf(0, from);
      if (end < 0) break;
      parts.push(chunk.subarray(from, end));
      onMessage(Buffer.concat(parts).toString("utf8"));
      parts = [];
      from = end + 1;
    }
    if (from < chunk.length) parts.push(chunk.slice(from));
  };
}

type Pending = { method: string; sessionId?: string; resolve: (v: never) => void; reject: (e: Error, answer?: CdpAnswer["error"]) => void };

export class CdpConnection {
  #next = 0;
  #pending = new Map<number, Pending>();
  #write: ((text: string) => void) | null;
  readonly #onEvent: (e: CdpEvent) => void;

  constructor(write: (text: string) => void, onEvent: (e: CdpEvent) => void) {
    this.#write = write;
    this.#onEvent = onEvent;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const write = this.#write;
    if (!write) return Promise.reject(new CdpError("the browser is closed"));
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { method, sessionId, resolve, reject });
      write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  /** Ask for somebody else, who gets Chrome's answer as it is. */
  relay(method: string, params: Record<string, unknown> | undefined, sessionId: string): Promise<Omit<CdpAnswer, "id">> {
    const write = this.#write;
    if (!write) return Promise.resolve({ error: { message: "the browser is closed" } });
    const id = ++this.#next;
    return new Promise((resolve) => {
      this.#pending.set(id, { method, sessionId, resolve: (result: unknown) => resolve({ result }), reject: (e, answer) => resolve({ error: answer ?? { message: e.message } }) });
      write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  receive(text: string): void {
    const message = JSON.parse(text) as CdpEvent | CdpAnswer;
    if (!("id" in message)) return this.#onEvent(message);
    const waiting = this.#pending.get(message.id);
    if (!waiting) return;
    this.#pending.delete(message.id);
    if (message.error) waiting.reject(new CdpError(`${waiting.method}: ${message.error.message}`), message.error);
    else waiting.resolve(message.result as never);
  }

  /** A page is gone: nothing asked of it will be answered. */
  endSession(sessionId: string): void {
    for (const [id, p] of this.#pending) {
      if (p.sessionId !== sessionId) continue;
      this.#pending.delete(id);
      p.reject(new CdpError(`${p.method}: the page is closed`));
    }
  }

  end(): void {
    this.#write = null;
    for (const p of this.#pending.values()) p.reject(new CdpError(`${p.method}: the browser is closed`));
    this.#pending.clear();
  }
}
