// The socket server on its own, with a log it can be made to fail.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openHostLog, type HostLog } from "./log.ts";
import { ExtOpError } from "./mode.ts";
import { MAX_FRAME_BYTES, REPLACED_BY_NEWER_CONNECTION, type HostCommand } from "./protocol.ts";
import { startHostServer, type HostServerOptions } from "./socket-server.ts";
import { TestClient, waitUntil } from "./host-test-util.ts";

const root = mkdtempSync(path.join(tmpdir(), "ass-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const KEY = `key-${"k".repeat(24)}`;

interface ServerOverrides {
  log?: (log: HostLog) => HostLog;
  maxPreAuthConnections?: number;
  handshakeMs?: number;
  onCommand?: HostServerOptions["onCommand"];
  onRequest?: HostServerOptions["onRequest"];
}

function server(over: ServerOverrides = {}) {
  n += 1;
  const real = openHostLog(path.join(root, `s${n}.log`));
  const log = over.log ? over.log(real) : real;
  const ran: HostCommand[] = [];
  const errors: unknown[] = [];
  const drops: Array<{ reason: string; authed: boolean }> = [];
  const srv = startHostServer({
    key: KEY,
    log,
    endpoint: { kind: "unix", path: path.join(root, `s${n}.sock`) },
    config: { maxPreAuthConnections: over.maxPreAuthConnections ?? 16, handshakeMs: over.handshakeMs ?? 30_000 },
    onCommand: (c) => {
      ran.push(c);
      return over.onCommand?.(c);
    },
    onRequest: over.onRequest ?? (() => Promise.reject(new Error("no request was expected"))),
    onCommandError: (_c, e) => void errors.push(e),
    onConnectionChange: () => {},
    onDrop: (reason, authed) => void drops.push({ reason, authed }),
  });
  return { srv, log: real, ran, errors, drops };
}

describe("pre-auth connection cap", () => {
  test("at the cap the oldest silent connection is dropped and the new one is let in, so a squatter can't lock the core out", async () => {
    const { srv } = server({ maxPreAuthConnections: 3 });
    const squatters = [] as TestClient[];
    for (let i = 0; i < 3; i += 1) squatters.push(await TestClient.connect(srv.endpoint));
    const real = await TestClient.connect(srv.endpoint); // the 4th: over the cap
    real.hello(KEY, 0);
    await waitUntil(() => real.messages.some((m) => m.t === "ready"), 5000, "the real core to be let in");
    await waitUntil(() => squatters[0]!.closed, 5000, "the oldest squatter to be dropped");
    expect(real.closed).toBe(false);
    expect(squatters[2]!.closed).toBe(false); // the newest squatters stay until they time out or the next arrives
    await srv.close(0);
  });

  test("with the default cap of 16, a 17th connection is admitted and the first is dropped", async () => {
    const { srv } = server();
    const first = await TestClient.connect(srv.endpoint);
    const rest: TestClient[] = [];
    for (let i = 0; i < 15; i += 1) rest.push(await TestClient.connect(srv.endpoint));
    const seventeenth = await TestClient.connect(srv.endpoint);
    seventeenth.hello(KEY, 0);
    await waitUntil(() => seventeenth.messages.some((m) => m.t === "ready"), 5000, "17th to be let in");
    await waitUntil(() => first.closed, 5000, "first to be dropped");
    await srv.close(0);
  });

  test("an authenticated connection doesn't count against the cap", async () => {
    const { srv } = server({ maxPreAuthConnections: 2 });
    const good = await TestClient.connect(srv.endpoint);
    good.hello(KEY, 0);
    await waitUntil(() => good.messages.some((m) => m.t === "ready"), 5000, "ready");
    const a = await TestClient.connect(srv.endpoint);
    const b = await TestClient.connect(srv.endpoint);
    await new Promise((r) => setTimeout(r, 100));
    expect(good.closed).toBe(false); // never the one dropped to make room
    expect(a.closed).toBe(false);
    expect(b.closed).toBe(false);
    await srv.close(0);
  });
});

describe("a log that fails", () => {
  function flaky(failures: number) {
    let left = failures;
    return (log: HostLog): HostLog =>
      Object.create(log, {
        append: {
          value(rec: Parameters<HostLog["append"]>[0]) {
            if (rec.k === "cmd" && left > 0) {
              left -= 1;
              throw new Error("no space left on device");
            }
            return log.append(rec);
          },
        },
      });
  }

  test("a command that could not be logged is not acked, not run and not marked seen: the same id works when sent again", async () => {
    const { srv, ran, log } = server({ log: flaky(1) });
    const c = await TestClient.connect(srv.endpoint);
    c.hello(KEY, 0);
    await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready");
    c.cmd("x1", "stdin-line", { line: "a" });
    await waitUntil(() => c.messages.some((m) => m.t === "error" && m.id === "x1"), 5000, "an error for x1");
    expect(c.acks()).toEqual([]);
    expect(ran).toEqual([]);
    expect(c.closed).toBe(false); // the failure did not escape the data handler or end the connection
    c.cmd("x1", "stdin-line", { line: "a" }); // the core sends it again
    await waitUntil(() => c.acks().includes("x1"), 5000, "ack on the second try");
    await waitUntil(() => ran.length === 1, 5000, "the command to run once");
    expect(log.lastSeq).toBe(1);
    c.cmd("x1", "stdin-line", { line: "a" }); // and now it IS seen
    await waitUntil(() => c.acks().length === 2, 5000, "ack again");
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toHaveLength(1);
    await srv.close(0);
  });
});

describe("a probe", () => {
  test("is answered ready and closed, and it never replaces the connection a core holds (T33: two cores meeting)", async () => {
    const { srv } = server();
    const core = await TestClient.connect(srv.endpoint);
    core.hello(KEY, 0);
    await waitUntil(() => core.messages.some((m) => m.t === "ready"), 5000, "the core to be let in");
    const probe = await TestClient.connect(srv.endpoint);
    probe.send({ t: "hello", v: 1, key: KEY, afterSeq: Number.MAX_SAFE_INTEGER, probe: true });
    await waitUntil(() => probe.messages.some((m) => m.t === "ready"), 5000, "the probe to be answered");
    await waitUntil(() => probe.closed, 5000, "the probe to be closed");
    await new Promise((r) => setTimeout(r, 100));
    expect(core.closed).toBe(false); // still the host's connection
    core.cmd("c1", "stdin-line", { line: "x" });
    await waitUntil(() => core.acks().includes("c1"), 5000, "the core's command to be acked after the probe");
    await srv.close(0);
  });

  test("with a wrong key is refused like any hello", async () => {
    const { srv, drops } = server();
    const probe = await TestClient.connect(srv.endpoint);
    probe.send({ t: "hello", v: 1, key: "wrong", afterSeq: 0, probe: true });
    await waitUntil(() => probe.closed, 5000, "the probe to be dropped");
    expect(probe.messages.some((m) => m.t === "ready")).toBe(false);
    expect(drops).toContainEqual({ reason: "bad-key", authed: false });
    await srv.close(0);
  });
});

describe("disconnect reasons", () => {
  test("a newer non-probe connection tells the older one it was replaced and reports reason 'replaced'", async () => {
    const { srv, drops } = server();
    const first = await TestClient.connect(srv.endpoint);
    first.hello(KEY, 0);
    await waitUntil(() => first.messages.some((m) => m.t === "ready"), 5000, "first ready");

    const second = await TestClient.connect(srv.endpoint);
    second.hello(KEY, 0);
    await waitUntil(() => second.messages.some((m) => m.t === "ready"), 5000, "second ready");
    await waitUntil(() => first.closed, 5000, "first closed");

    expect(first.messages).toContainEqual({ t: "error", message: REPLACED_BY_NEWER_CONNECTION });
    expect(drops).toContainEqual({ reason: "replaced", authed: true });
    await srv.close(0);
  });

  test("replacing a connection under replay backpressure still delivers a valid replaced error frame", async () => {
    const { srv, log, drops } = server();
    const payload = "x".repeat(64 * 1024);
    for (let i = 0; i < 64; i += 1) log.append({ k: "out", line: payload });

    const first = await TestClient.connect(srv.endpoint);
    first.hello(KEY, 0);
    await waitUntil(() => first.messages.some((m) => m.t === "ready"), 5000, "first ready");

    // Immediately replace while the 4 MB replay is queued/writing.
    const second = await TestClient.connect(srv.endpoint);
    second.hello(KEY, 0);
    await waitUntil(() => second.messages.some((m) => m.t === "ready"), 5000, "second ready");
    await waitUntil(() => first.closed, 5000, "first closed");

    expect(first.messages).toContainEqual({ t: "error", message: REPLACED_BY_NEWER_CONNECTION });
    expect(drops).toContainEqual({ reason: "replaced", authed: true });
    await srv.close(0);
  });
});

describe("a request (docs/plans/claude-mcp-plugins-parity.md §3.3)", () => {
  type Reply = { t: "reply"; id: string; ok: boolean; data?: unknown; code?: string; message?: string };
  const replies = (c: TestClient): Reply[] => c.messages.filter((m) => m.t === "reply") as unknown as Reply[];

  async function core(srv: { endpoint: Parameters<typeof TestClient.connect>[0] }): Promise<TestClient> {
    const c = await TestClient.connect(srv.endpoint);
    c.hello(KEY, 0);
    await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready");
    return c;
  }

  async function replyTo(c: TestClient, id: string, nth = 1): Promise<Reply> {
    await waitUntil(() => replies(c).filter((r) => r.id === id).length >= nth, 5000, `reply ${nth} to ${id}`);
    return replies(c).filter((r) => r.id === id)[nth - 1]!;
  }

  test("is answered with a reply, writes no log record, gets no ack, and the same id sent twice runs twice", async () => {
    const asked: unknown[] = [];
    const { srv, log, ran } = server({
      onRequest: async (op, args) => {
        asked.push([op, args]);
        return { n: asked.length };
      },
    });
    const c = await core(srv);
    c.cmd("before", "stdin-line");
    await waitUntil(() => c.acks().includes("before"), 5000, "the command's ack");
    const seq = log.lastSeq;
    c.cmd("r1", "request", { op: "toggle", args: { name: "docs", enabled: false } });
    expect(await replyTo(c, "r1")).toEqual({ t: "reply", id: "r1", ok: true, data: { n: 1 } });
    c.cmd("r1", "request", { op: "toggle", args: { name: "docs", enabled: false } });
    expect(await replyTo(c, "r1", 2)).toEqual({ t: "reply", id: "r1", ok: true, data: { n: 2 } });
    expect(asked).toEqual([["toggle", { name: "docs", enabled: false }], ["toggle", { name: "docs", enabled: false }]]);
    expect(log.lastSeq).toBe(seq);
    // its id was not remembered either: a command with the same id still runs
    c.cmd("r1", "stdin-line");
    await waitUntil(() => ran.length === 2, 5000, "the command with the request's id");
    expect(c.acks()).toEqual(["before", "r1"]); // the one ack of r1 is the command's
    expect(log.lastSeq).toBe(seq + 1);
    await srv.close(0);
  });

  test("with a bad id it gets `error` with no id, and is not run", async () => {
    const asked: string[] = [];
    const { srv } = server({ onRequest: async (op) => asked.push(op) });
    const c = await core(srv);
    c.send({ t: "cmd", id: "", type: "request", op: "status" });
    c.send({ t: "cmd", id: 7, type: "request", op: "status" });
    c.cmd("good", "request", { op: "rules" });
    await replyTo(c, "good");
    expect(c.messages.filter((m) => m.t === "error")).toEqual([
      { t: "error", message: "cmd needs a string id" },
      { t: "error", message: "cmd needs a string id" },
    ]);
    expect(asked).toEqual(["rules"]);
    await srv.close(0);
  });

  test("is answered while a slow command holds the queue, and a slow request holds neither a command nor another request", async () => {
    const releaseCommand = Promise.withResolvers<void>();
    const releaseRequest = Promise.withResolvers<void>();
    let commandsDone = 0;
    const { srv, ran } = server({
      onCommand: async () => {
        await releaseCommand.promise;
        commandsDone += 1;
      },
      onRequest: async (op) => {
        if (op === "dynamic-add") await releaseRequest.promise;
        return op;
      },
    });
    const c = await core(srv);
    c.cmd("slow", "prompt", { text: "x" });
    await waitUntil(() => ran.length === 1, 5000, "the slow command to start");
    c.cmd("slow-r", "request", { op: "dynamic-add" });
    c.cmd("r", "request", { op: "status" });
    expect((await replyTo(c, "r")).data).toBe("status");
    expect(commandsDone).toBe(0);
    expect(replies(c).map((r) => r.id)).toEqual(["r"]);
    c.cmd("next", "prompt", { text: "y" });
    releaseCommand.resolve();
    await waitUntil(() => commandsDone === 2, 5000, "both commands, with a request still open");
    releaseRequest.resolve();
    expect((await replyTo(c, "slow-r")).data).toBe("dynamic-add");
    await srv.close(0);
  });

  test("a reply that is ready after the connection was replaced goes to the new one; with no connection it is dropped", async () => {
    const gates = new Map<string, PromiseWithResolvers<string>>();
    const { srv } = server({
      onRequest: (op) => {
        const g = Promise.withResolvers<string>();
        gates.set(op, g);
        return g.promise;
      },
    });
    const first = await core(srv);
    first.cmd("moved", "request", { op: "status" });
    first.cmd("dropped", "request", { op: "rules" });
    await waitUntil(() => gates.size === 2, 5000, "both requests to start");
    const second = await core(srv);
    await waitUntil(() => first.closed, 5000, "the older connection to be replaced");
    gates.get("status")!.resolve("late");
    expect((await replyTo(second, "moved")).data).toBe("late");
    expect(replies(first)).toEqual([]);
    second.close();
    await waitUntil(() => !srv.connected(), 5000, "the host to see no core");
    gates.get("rules")!.resolve("nobody");
    const third = await core(srv);
    third.cmd("alive", "request", { op: "hooks" });
    await waitUntil(() => gates.has("hooks"), 5000, "the third core's request");
    gates.get("hooks")!.resolve("here");
    expect((await replyTo(third, "alive")).data).toBe("here");
    expect(replies(third).map((r) => r.id)).toEqual(["alive"]);
    await srv.close(0);
  });

  test("every failure is a reply: a coded one, any other (its message, never its stack), a synchronous throw, an op nobody knows", async () => {
    const asked: string[] = [];
    const { srv, errors } = server({
      onRequest: (op) => {
        asked.push(op);
        if (op === "reload-plugins") return Promise.reject(new ExtOpError("busy", "a turn runs"));
        if (op === "reconnect") throw new Error("thrown before any promise");
        if (op === "info") return Promise.reject("just a text");
        if (op === "skills") return Promise.resolve(undefined);
        return Promise.reject(new Error("Server not found: docs"));
      },
    });
    const c = await core(srv);
    c.cmd("a", "request", { op: "reload-plugins" });
    c.cmd("b", "request", { op: "toggle" });
    c.cmd("c", "request", { op: "reconnect" });
    c.cmd("d", "request", { op: "info" });
    c.cmd("e", "request", { op: "from-a-newer-core" });
    c.cmd("f", "request");
    c.cmd("g", "request", { op: "skills" });
    expect(await replyTo(c, "a")).toEqual({ t: "reply", id: "a", ok: false, code: "busy", message: "a turn runs" });
    expect(await replyTo(c, "b")).toEqual({ t: "reply", id: "b", ok: false, code: "failed", message: "Server not found: docs" });
    expect(await replyTo(c, "c")).toEqual({ t: "reply", id: "c", ok: false, code: "failed", message: "thrown before any promise" });
    expect(await replyTo(c, "d")).toEqual({ t: "reply", id: "d", ok: false, code: "failed", message: "just a text" });
    expect(await replyTo(c, "e")).toMatchObject({ ok: false, code: "unsupported" });
    expect(await replyTo(c, "f")).toMatchObject({ ok: false, code: "unsupported" });
    expect(await replyTo(c, "g")).toEqual({ t: "reply", id: "g", ok: true, data: null }); // nothing to say is `null`, not a missing field
    expect(asked).toEqual(["reload-plugins", "toggle", "reconnect", "info", "skills"]);
    expect(errors).toEqual([]);
    expect(c.messages.some((m) => m.t === "error")).toBe(false);
    await srv.close(0);
  });

  test("an answer over the frame limit, or one that is not JSON, is `failed` and the connection lives on; the largest one that fits arrives whole, and so do the records behind it", async () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const envelope = JSON.stringify({ t: "reply", id: "max", ok: true, data: "" }).length;
    const { srv, log } = server({
      onRequest: async (op) => {
        if (op === "status") return "x".repeat(MAX_FRAME_BYTES - envelope + 1);
        if (op === "rules") return "x".repeat(MAX_FRAME_BYTES - envelope);
        return loop;
      },
    });
    const c = await core(srv);
    c.cmd("big", "request", { op: "status" });
    expect(await replyTo(c, "big")).toEqual({ t: "reply", id: "big", ok: false, code: "failed", message: "the answer is too large to send" });
    c.cmd("loop", "request", { op: "info" });
    expect(await replyTo(c, "loop")).toMatchObject({ ok: false, code: "failed" });
    c.cmd("max", "request", { op: "rules" });
    await waitUntil(() => replies(c).some((r) => r.id === "max"), 20_000, "the largest reply");
    expect((replies(c).find((r) => r.id === "max")!.data as string).length).toBe(MAX_FRAME_BYTES - envelope);
    for (let i = 0; i < 3; i += 1) log.append({ k: "out", line: `after ${i}` });
    await waitUntil(() => c.records().length === 3, 5000, "the records written after it");
    expect(c.closed).toBe(false);
    await srv.close(0);
  }, 60_000);

  test("records written while a large reply is still going out follow it, in order", async () => {
    const { srv, log } = server({ onRequest: async () => "x".repeat(8 * 1024 * 1024) });
    const c = await core(srv);
    c.cmd("big", "request", { op: "status" });
    // The reply is far over a socket buffer, so it is still queued when these are written.
    const appended = setInterval(() => void log.append({ k: "out", line: "during" }), 1);
    try {
      await waitUntil(() => replies(c).length === 1, 10_000, "the large reply");
    } finally {
      clearInterval(appended);
    }
    log.append({ k: "out", line: "last" });
    await c.waitRecord((r) => r.k === "out" && r.line === "last", 5000, "the last record");
    expect(c.records().map((r) => r.seq)).toEqual(Array.from({ length: log.lastSeq }, (_, i) => i + 1));
    await srv.close(0);
  });

  test("the host closing with a request open ends the connection, and the answer that comes afterwards goes nowhere", async () => {
    const gate = Promise.withResolvers<string>();
    let started = false;
    const { srv } = server({
      onRequest: () => {
        started = true;
        return gate.promise;
      },
    });
    const c = await core(srv);
    c.cmd("open", "request", { op: "login-wait" });
    await waitUntil(() => started, 5000, "the request to start");
    await srv.close(1000);
    await waitUntil(() => c.closed, 5000, "the connection to end");
    gate.resolve("too late");
    await gate.promise;
    expect(replies(c)).toEqual([]);
  });
});
