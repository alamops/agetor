import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts captures AGETOR_DATA_DIR at first import — set at the top level
// before any import of ./db.ts or ./server.ts (same convention as
// db-events-paging.test.ts / notifications.test.ts).
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-sse-initial-frame-"));
// Unique port, distinct from every other *.test.ts file's AGETOR_API_PORT.
process.env.AGETOR_API_PORT = "4522";

let server: { stop: () => void; port: number };
let token: string;

beforeAll(async () => {
  await import("./db.ts");
  const { startApiServer } = await import("./server.ts");
  const { API_TOKEN } = await import("./api-config.ts");
  server = startApiServer() as unknown as { stop: () => void; port: number };
  token = API_TOKEN;
});

afterAll(() => {
  server?.stop?.();
});

const BASE = () => `http://127.0.0.1:${server.port}`;

/** Reads the FIRST chunk of bytes off an SSE response body, racing a
 *  `timeoutMs` deadline so a route that never writes anything (the bug this
 *  file guards against) fails the test instead of hanging it. Returns the
 *  decoded text of that first chunk, or `null` if nothing arrived in time. */
async function readFirstChunk(url: string, timeoutMs: number): Promise<string | null> {
  const ctrl = new AbortController();
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { authorization: `Bearer ${token}` } });
    const reader = res.body!.getReader();
    try {
      const r = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: true }>((resolve) =>
          setTimeout(() => resolve({ value: undefined, done: true }), timeoutMs)),
      ]);
      if (r.done || !r.value) return null;
      return new TextDecoder().decode(r.value);
    } finally {
      await reader.cancel().catch(() => {});
    }
  } finally {
    ctrl.abort();
  }
}

test("GET /events flushes an initial ': connected' comment frame immediately, before any real event or the 15s ping", async () => {
  const chunk = await readFirstChunk(`${BASE()}/events`, 2000);
  expect(chunk).not.toBeNull();
  expect(chunk).toStartWith(": connected");
});

test("GET /app/events flushes an initial ': connected' comment frame immediately, before any real event or the 15s ping", async () => {
  const chunk = await readFirstChunk(`${BASE()}/app/events`, 2000);
  expect(chunk).not.toBeNull();
  expect(chunk).toStartWith(": connected");
});

/** Reads frames off an SSE response until `done(text)` holds or `timeoutMs`
 *  passes, and returns the text read so far. */
async function readUntil(url: string, done: (text: string) => boolean, timeoutMs: number): Promise<string> {
  const ctrl = new AbortController();
  let text = "";
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { authorization: `Bearer ${token}` } });
    const reader = res.body!.getReader();
    const deadline = Date.now() + timeoutMs;
    try {
      while (!done(text)) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        const r = await Promise.race([
          reader.read(),
          new Promise<{ value: undefined; done: true }>((resolve) =>
            setTimeout(() => resolve({ value: undefined, done: true }), left)),
        ]);
        if (r.done || !r.value) break;
        text += new TextDecoder().decode(r.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  } finally {
    ctrl.abort();
  }
  return text;
}

function dataFrames(text: string): unknown[] {
  const frames = text.split("\n\n");
  frames.pop(); // the last piece is empty or a frame not yet read to its end
  return frames
    .filter((f) => f.startsWith("data: "))
    .map((f) => JSON.parse(f.slice("data: ".length)) as unknown);
}

test("GET /events?beat=1 sends a heartbeat every second carrying the database backlog", async () => {
  const { CORE_HEARTBEAT_MS, isCoreHeartbeatFrame } = await import("../shared/core-heartbeat.ts");
  const { getDbRpc } = await import("./db-rpc.ts");
  const rpc = getDbRpc();
  const real = rpc.backlog;
  let n = 0;
  rpc.backlog = () => { n++; return { requests: n, oldestMs: n * 1000 + 7 }; };
  try {
    const text = await readUntil(
      `${BASE()}/events?beat=1`,
      (t) => dataFrames(t).filter(isCoreHeartbeatFrame).length >= 2,
      CORE_HEARTBEAT_MS * 8,
    );
    // Read afresh for each beat, and sent as it is.
    expect(dataFrames(text).filter(isCoreHeartbeatFrame).slice(0, 2)).toEqual([
      { type: "ping", beat: true, db: { requests: 1, oldestMs: 1007 } },
      { type: "ping", beat: true, db: { requests: 2, oldestMs: 2007 } },
    ]);
  } finally {
    rpc.backlog = real;
  }
});

test("GET /events without beat keeps the 15 s ping: nothing arrives in the first heartbeat window", async () => {
  const { CORE_HEARTBEAT_MS } = await import("../shared/core-heartbeat.ts");
  const text = await readUntil(`${BASE()}/events`, (t) => dataFrames(t).length > 0, CORE_HEARTBEAT_MS * 1.6);
  expect(dataFrames(text)).toEqual([]);
});
