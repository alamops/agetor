// `api.subscribeGlobalEvents` feeds the busy banner's heartbeat channel
// (lib/core-busy.ts). While the stream is open and beating, a slow request is
// judged by the beats and no `/health` probe is sent; once the app closes the
// stream itself the beats stop for good, so the banner must go back to probing
// instead of calling the silence a stalled core.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { api } from "./api.ts";
import { PENDING_THRESHOLD_MS, configureCoreBusy, trackRequest } from "./core-busy.ts";

const realFetch = globalThis.fetch;
const enc = new TextEncoder();
let clock = 0;
let timers: Array<{ fn: () => void; ms: number }> = [];
let probes: string[] = [];

beforeEach(() => {
  clock = 1_000_000;
  timers = [];
  probes = [];
  configureCoreBusy({
    now: () => clock,
    setTimeout: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (h) => { timers = timers.filter((t) => t !== (h as unknown)); },
    fetchImpl: async (url) => { probes.push(url); return new Response("{}", { status: 200 }); },
  });
  globalThis.fetch = (async () => new Response(
    new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(enc.encode(`data: ${JSON.stringify({ type: "ping", beat: true, db: { requests: 0, oldestMs: 0 } })}\n\n`)),
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  configureCoreBusy({
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    fetchImpl: (url, init) => fetch(url, init),
  });
});

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise<void>((r) => setTimeout(r, 0)); };

/** Hold one request past the banner's threshold and report the probes sent. */
async function probesForASlowRequest(): Promise<number> {
  const before = probes.length;
  let finish!: () => void;
  const request = trackRequest(new Promise<void>((r) => { finish = r; }));
  const due = timers.shift()!;
  expect(due.ms).toBe(PENDING_THRESHOLD_MS);
  clock += due.ms;
  due.fn();
  await settle();
  finish();
  await request;
  return probes.length - before;
}

test("an open stream that beats replaces the probe; closing it brings the probe back", async () => {
  const close = api.subscribeGlobalEvents(() => {});
  await settle();
  expect(await probesForASlowRequest()).toBe(0);
  close();
  await settle();
  expect(await probesForASlowRequest()).toBe(1);
});
