// The socket server on its own, with a log it can be made to fail.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openHostLog, type HostLog } from "./log.ts";
import type { HostCommand } from "./protocol.ts";
import { REPLACED_BY_NEWER_CONNECTION } from "./protocol.ts";
import { startHostServer } from "./socket-server.ts";
import { TestClient, waitUntil } from "./host-test-util.ts";

const root = mkdtempSync(path.join(tmpdir(), "ass-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const KEY = `key-${"k".repeat(24)}`;

function server(over: { log?: (log: HostLog) => HostLog; maxPreAuthConnections?: number; handshakeMs?: number } = {}) {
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
    onCommand: (c) => void ran.push(c),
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
