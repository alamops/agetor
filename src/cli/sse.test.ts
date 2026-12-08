// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeCoreCreds } from "../bun/core-creds.ts";
import { streamSse, type SseHandle, type SseOptions } from "./sse.ts";

/**
 * `streamSse` against a local stub core: `discoverCore` reads the creds file,
 * checks the pid, `/health` and an authed `/info`, then the SSE route is served
 * by the same stub. The stub records the request it saw on the stream route.
 */
const TOKEN = "t0k3n-for-sse-test";

let dir: string;
let server: ReturnType<typeof Bun.serve>;
let handle: SseHandle | null = null;
let seen: {
  url: string;
  authorization: string | null;
  accept: string | null;
  lastEventId: string | null;
}[];
let body: string[];
// Per-connection bodies for reconnect tests (the last one repeats); when unset
// every connection gets `body`.
let bodies: string[][] | null;

function startStub() {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health") return Response.json({ app: "agetor" });
      if (url.pathname === "/info") {
        return req.headers.get("authorization") === `Bearer ${TOKEN}`
          ? Response.json({})
          : new Response("no", { status: 401 });
      }
      seen.push({
        url: req.url,
        authorization: req.headers.get("authorization"),
        accept: req.headers.get("accept"),
        lastEventId: req.headers.get("last-event-id"),
      });
      const connBody = bodies ? bodies[Math.min(seen.length - 1, bodies.length - 1)]! : body;
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          for (const c of connBody) controller.enqueue(enc.encode(c));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  writeCoreCreds(
    {
      port: server.port as number,
      token: TOKEN,
      pid: process.pid,
      kind: "cli-daemon",
      version: "test",
      startedAt: Date.now(),
    },
    dir,
  );
}

if (!AGETOR_WINDOWS_SKIP) beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agetor-sse-"));
  seen = [];
  body = [];
  bodies = null;
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  handle?.close();
  handle = null;
  void server?.stop(true);
});

/** Resolve once `n` events arrived (or fail after a bounded wait). */
function collect<T>(n: number, pathname: string, extra: Partial<SseOptions> = {}): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const got: T[] = [];
    const timer = setTimeout(
      () => reject(new Error(`timed out with ${JSON.stringify(got)}`)),
      5000,
    );
    handle = streamSse<T>(
      pathname,
      (e) => {
        got.push(e);
        if (got.length >= n) {
          clearTimeout(timer);
          resolve(got);
        }
      },
      { dataDir: dir, ...extra },
    );
  });
}

test.skipIf(AGETOR_WINDOWS_SKIP)("sends the token in an Authorization header, never in the URL", async () => {
  body = ['data: {"n":1}\n\n'];
  startStub();
  await collect<{ n: number }>(1, "/app/events");
  expect(seen.length).toBeGreaterThanOrEqual(1);
  const req = seen[0]!;
  expect(req.authorization).toBe(`Bearer ${TOKEN}`);
  expect(req.accept).toBe("text/event-stream");
  expect(req.url).not.toContain("token=");
  expect(req.url).not.toContain(TOKEN);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("keeps an existing query string untouched and adds no token", async () => {
  body = ['data: {"n":1}\n\n'];
  startStub();
  await collect(1, "/tasks/abc/events?anchor=0");
  const url = new URL(seen[0]!.url);
  expect(url.pathname).toBe("/tasks/abc/events");
  expect(url.search).toBe("?anchor=0");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drops pings, comments and named events; delivers message frames", async () => {
  body = [
    ": keepalive\n\n",
    'data: {"type":"ping"}\n\n',
    'event: task\ndata: {"named":true}\n\n',
    'retry: 100\n\n',
    'data: {"n":1}\n\n',
    "data: not json\n\n",
    'data: {"n":2}\n\n',
  ];
  startStub();
  const got = await collect<{ n: number }>(2, "/events");
  expect(got).toEqual([{ n: 1 }, { n: 2 }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reassembles frames and CRLF endings split across chunks", async () => {
  body = ['da', 'ta: {"n"', ':1}\r', '\n\r', '\ndata: {"n":2}\r\n\r\n'];
  startStub();
  const got = await collect<{ n: number }>(2, "/events");
  expect(got).toEqual([{ n: 1 }, { n: 2 }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("joins multi-line data before decoding JSON", async () => {
  body = ['data: {"a":\ndata: 1}\n\n'];
  startStub();
  const got = await collect<{ a: number }>(1, "/events");
  expect(got).toEqual([{ a: 1 }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a reconnect carries the last event id; the first connect sends none", async () => {
  bodies = [['id: 5\ndata: {"n":1}\n\n'], ['id: 6\ndata: {"n":2}\n\n']];
  startStub();
  const got = await collect<{ n: number }>(2, "/tasks/abc/events");
  expect(got).toEqual([{ n: 1 }, { n: 2 }]);
  expect(seen[0]!.lastEventId).toBeNull();
  expect(seen[1]!.lastEventId).toBe("5");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an empty id: resets the remembered id; a control frame's id counts", async () => {
  bodies = [
    ['id: 5\ndata: {"n":1}\n\n', 'id:\ndata: {"n":2}\n\n'],
    ['id: 9\n\n', 'data: {"n":3}\n\n'],
    ['data: {"n":4}\n\n'],
  ];
  startStub();
  await collect<{ n: number }>(4, "/tasks/abc/events");
  expect(seen[1]!.lastEventId).toBeNull(); // reset by the empty id
  expect(seen[2]!.lastEventId).toBe("9"); // id carried by a data-less frame
});

test.skipIf(AGETOR_WINDOWS_SKIP)("onNamedEvent receives named frames (replay_meta) and not control frames", async () => {
  body = [
    'event: replay_meta\ndata: {"earliestId":1,"hasMore":false}\n\n',
    "retry: 100\n\n",
    'data: {"n":1}\n\n',
  ];
  startStub();
  const named: [string, string][] = [];
  const got = await collect<{ n: number }>(1, "/tasks/abc/events", {
    onNamedEvent: (event, data) => named.push([event, data]),
  });
  expect(got).toEqual([{ n: 1 }]);
  expect(named).toEqual([["replay_meta", '{"earliestId":1,"hasMore":false}']]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("streams without ids (/events style) never send last-event-id", async () => {
  body = ['data: {"n":1}\n\n'];
  startStub();
  await collect(2, "/events"); // two connections: the stub closes after each body
  expect(seen.length).toBeGreaterThanOrEqual(2);
  for (const req of seen) expect(req.lastEventId).toBeNull();
});
