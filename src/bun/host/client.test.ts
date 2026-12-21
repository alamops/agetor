// The core's connection to a host (docs/plans/agent-host-claude-sdk.md §3.1 rules 1 to 3, P3, §7.1):
// ordered records, one delivery per sequence number, commands that survive a lost connection, the
// reconnect backoff, and no way to settle a run from here. A scripted host (a real socket) makes the
// protocol cases exact; a real host with `cat` as its agent shows the same against the real thing.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";
import { rejectionMessage, rejectionOf } from "../rejection-test-util.ts";
import { snapshotDisclaimSwitch } from "../test-disclaim-restore.ts";

// The hosts this file runs in-process set the process-wide disclaim switch.
const restoreDisclaimSwitch = snapshotDisclaimSwitch();

const ROOT = mkdtempSync(path.join(tmpdir(), "cli-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  HostClient,
  HostClientClosedError,
  HostCommandError,
  HostGoneError,
  HostRequestLostError,
  HostRequestTimeoutError,
  HostUnsupportedError,
  backoffDelay,
  HostLogTooLargeError,
  forEachLogFrom,
  forEachLogFromAsync,
  readLogFrom,
} = await import("./client.ts");
const { ExtOpError } = await import("./mode.ts");
const { startHost } = await import("./main.ts");
const { hostPaths } = await import("./paths.ts");
const { hostLiveness } = await import("./registry.ts");
const { fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readState, startHostProcess, waitUntil, writeLaunchFile } =
  await import("./host-test-util.ts");
type HostModeHandle = import("./mode.ts").HostModeHandle;
type HostRecord = import("./protocol.ts").HostRecord;
type HostState = import("./protocol.ts").HostState;
type ProcInfo = import("./process-tree.ts").ProcInfo;
type ProcessTable = import("./process-tree.ts").ProcessTable;

const dirs: string[] = [ROOT];
const pids: number[] = [];
afterAll(() => restoreDisclaimSwitch());
afterAll(() => {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const d of dirs) {
    if (d === ROOT) rmTestRoot(ROOT, path.join(ROOT, "data"));
    else rmSync(d, { recursive: true, force: true });
  }
  restoreEnv();
});

const T0 = "2026-01-01T00:00:00Z";
const KEY = `key-${"k".repeat(24)}`;
const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };

function rec(seq: number, over: Record<string, unknown> = {}): HostRecord {
  return { seq, at: 1000 + seq, k: "out", line: `line ${seq}`, ...over } as HostRecord;
}

function writeState(dd: string, id: string, endpoint: string, over: Partial<HostState> = {}): void {
  const state: HostState = {
    v: 1,
    id,
    key: KEY,
    mode: "oneshot",
    endpoint,
    taskId: "task-1",
    runId: "run-1",
    host: { pid: 4242, start: T0, cmd: `bun main.ts --id ${id}` },
    agent: null,
    driver: { v: 1 },
    ...over,
  };
  const file = hostPaths(dd, id).state;
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function fakeTable(procs: ProcInfo[]): ProcessTable & { procs: ProcInfo[] } {
  const t = {
    procs,
    async read(pid: number) {
      return t.procs.find((p) => p.pid === pid) ?? null;
    },
    async list() {
      return t.procs;
    },
    signal() {},
    async killTree() {},
  };
  return t;
}

type Msg = Record<string, unknown> & { t: string };

/** A host that is only a socket, scripted by the test. */
class ScriptedHost {
  readonly hellos: Msg[] = [];
  readonly cmds: Msg[] = [];
  private conns = new Set<Bun.Socket<{ buf: string }>>();
  private listener: Bun.SocketListener<{ buf: string }>;
  onHello: (c: Bun.Socket<{ buf: string }>, m: Msg) => void = () => {};
  onCmd: (c: Bun.Socket<{ buf: string }>, m: Msg) => void = () => {};

  constructor(readonly dd: string, readonly id: string) {
    const sock = path.join(dd, "hosts", `${id}.sock`);
    this.listener = Bun.listen<{ buf: string }>({
      unix: sock,
      socket: {
        open: (c) => {
          c.data = { buf: "" };
          this.conns.add(c);
        },
        data: (c, d) => {
          c.data.buf += d.toString("utf8");
          for (;;) {
            const nl = c.data.buf.indexOf("\n");
            if (nl < 0) break;
            const m = JSON.parse(c.data.buf.slice(0, nl)) as Msg;
            c.data.buf = c.data.buf.slice(nl + 1);
            if (m.t === "hello") {
              this.hellos.push(m);
              this.onHello(c, m);
            } else if (m.t === "cmd") {
              this.cmds.push(m);
              this.onCmd(c, m);
            }
          }
        },
        close: (c) => {
          this.conns.delete(c);
        },
      },
    });
    writeState(dd, id, `unix:${sock}`);
  }

  send(c: Bun.Socket<{ buf: string }>, m: Msg): void {
    c.write(`${JSON.stringify(m)}\n`);
  }

  ready(c: Bun.Socket<{ buf: string }>, lastSeq: number): void {
    this.send(c, { t: "ready", v: 1, lastSeq });
  }

  drop(c: Bun.Socket<{ buf: string }>): void {
    c.terminate();
  }

  stop(): void {
    this.listener.stop(true);
    for (const c of this.conns) c.terminate();
  }
}

function scripted(prefix = "ch-"): ScriptedHost {
  const dd = makeDataDir(prefix);
  dirs.push(dd);
  return new ScriptedHost(dd, newId());
}

/** Everything a client emits, in order. */
function watch(client: InstanceType<typeof HostClient>): { events: string[]; records: HostRecord[] } {
  const w = { events: [] as string[], records: [] as HostRecord[] };
  client.on("connected", () => w.events.push("connected"));
  client.on("disconnected", () => w.events.push("disconnected"));
  client.on("gone", () => w.events.push("gone"));
  client.on("record", (r) => {
    w.events.push("record");
    w.records.push(r);
  });
  return w;
}

describe("the backoff", () => {
  test("starts at 100 ms, doubles to 5 s, never leaves [100 ms, 5 s] and has jitter", () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      for (const r of [0, 0.25, 0.5, 0.999999]) {
        const d = backoffDelay(attempt, () => r);
        expect(d).toBeGreaterThanOrEqual(BACKOFF_MIN_MS);
        expect(d).toBeLessThanOrEqual(BACKOFF_MAX_MS);
      }
    }
    expect(backoffDelay(0, () => 0)).toBe(100);
    expect(backoffDelay(3, () => 0)).toBeGreaterThanOrEqual(400); // 100 * 2^3 = 800, at least half of it
    expect(backoffDelay(30, () => 0.999999)).toBe(5000);
    expect(backoffDelay(30, () => 0)).toBeGreaterThanOrEqual(2500);
    // jitter: the same attempt gives different delays for different random draws
    expect(new Set([0, 0.3, 0.6, 0.99].map((r) => backoffDelay(5, () => r))).size).toBeGreaterThan(1);
    // and a slow start doubles
    expect(backoffDelay(4, () => 0.5)).toBeGreaterThan(backoffDelay(1, () => 0.5));
  });
});

describe("one connection", () => {
  test("says hello with the key and afterSeq 0, waits for ready, delivers records in order and each seq once", async () => {
    const h = scripted();
    h.onHello = (c, m) => {
      h.ready(c, 3);
      for (const s of [1, 2, 2, 1, 3, 3, 4]) h.send(c, { t: "record", rec: rec(s) as unknown as Record<string, unknown> });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    const w = watch(client);
    try {
      const ready = await client.connect(0);
      expect(ready.lastSeq).toBe(3);
      await waitUntil(() => w.records.some((r) => r.seq === 4), 5000, "the last record, sent after every duplicate");
      expect(w.records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      expect(w.events[0]).toBe("connected");
      expect(h.hellos).toHaveLength(1);
      expect(h.hellos[0]).toEqual({ t: "hello", v: 1, key: KEY, afterSeq: 0 });
      expect(client.lastSeq).toBe(4);
      expect(client.connected).toBe(true);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("close() before connect() does not throw and the client stays closed", async () => {
    const client = new HostClient({ dataDir: "/nonexistent-agetor-data-dir", id: "0123456789ab" });
    expect(() => client.close()).not.toThrow();
    expect(client.connected).toBe(false);
    expect(await rejectionOf(client.send({ id: "c1", type: "stdin-line" } as never))).toBeDefined();
  });

  test("a client started with afterSeq 5 asks for records after 5 and ignores older ones", async () => {
    const h = scripted();
    h.onHello = (c) => {
      h.ready(c, 7);
      for (const s of [4, 5, 6, 7]) h.send(c, { t: "record", rec: rec(s) as unknown as Record<string, unknown> });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    const w = watch(client);
    try {
      await client.connect(5);
      await waitUntil(() => w.records.length >= 2, 5000);
      expect(h.hellos[0]!.afterSeq).toBe(5);
      expect(w.records.map((r) => r.seq)).toEqual([6, 7]);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("send() resolves on the ack of its id; an `error` for the id rejects it; an unrelated ack changes nothing", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => {
      if (m.id === "bad") h.send(c, { t: "error", id: "bad", message: "unknown command type" });
      else {
        h.send(c, { t: "ack", id: "someone-else" });
        if (m.id === "ok") h.send(c, { t: "ack", id: "ok" });
      }
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    try {
      await client.connect(0);
      await client.send({ id: "ok", type: "prompt", text: "hi", msg: "q1" });
      expect(h.cmds[0]).toMatchObject({ t: "cmd", id: "ok", type: "prompt", text: "hi", msg: "q1" });
      const rejected = client.send({ id: "bad", type: "prompt" });
      expect(await rejectionOf(rejected)).toBeInstanceOf(HostCommandError);
      expect(await rejectionMessage(rejected)).toMatch(/unknown command type/);
      // an id that is still pending is the same promise, and is sent once
      const p1 = client.send({ id: "slow", type: "interrupt" });
      const p2 = client.send({ id: "slow", type: "interrupt" });
      expect(p2).toBe(p1);
      await waitUntil(() => h.cmds.some((m) => m.id === "slow"), 5000);
      expect(h.cmds.filter((m) => m.id === "slow")).toHaveLength(1);
      client.close();
      expect(await rejectionOf(p1)).toBeInstanceOf(HostClientClosedError);
    } finally {
      client.close();
      h.stop();
    }
  });
});

describe("a lost connection", () => {
  test("mid-turn it only emits `disconnected`; the client reconnects after the last record and re-sends the unacked command, and nothing else happens", async () => {
    const h = scripted();
    let helloCount = 0;
    h.onHello = (c, m) => {
      helloCount += 1;
      if (helloCount === 1) {
        h.ready(c, 2);
        h.send(c, { t: "record", rec: rec(1, { k: "cmd", id: "p1", type: "prompt" }) as unknown as Record<string, unknown> });
        h.send(c, { t: "record", rec: rec(2) as unknown as Record<string, unknown> });
      } else {
        h.ready(c, 4);
        for (const s of [3, 4]) h.send(c, { t: "record", rec: rec(s) as unknown as Record<string, unknown> });
        expect(m.afterSeq).toBe(2); // a reconnect continues after what was delivered: nothing is delivered twice
      }
    };
    let cmdCount = 0;
    h.onCmd = (c, m) => {
      cmdCount += 1;
      if (cmdCount === 1) h.drop(c); // the connection dies after the command arrived and before its ack
      else h.send(c, { t: "ack", id: m.id as string });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    const w = watch(client);
    try {
      await client.connect(0);
      const sent = client.send({ id: "p1", type: "prompt", text: "work", msg: "p1" });
      await sent; // resolves only after the re-send was acknowledged
      await waitUntil(() => w.records.length >= 4, 5000, "the records after the reconnect");
      expect(h.cmds.map((m) => m.id)).toEqual(["p1", "p1"]); // the same id twice: the host dedupes it
      expect(w.records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      // the whole story is connection events and records: no gone, and nothing that could settle a run
      expect(w.events).toEqual(["connected", "record", "record", "disconnected", "connected", "record", "record"]);
      expect(client.connected).toBe(true);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("a command sent while disconnected waits and goes out after the reconnect", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => h.send(c, { t: "ack", id: m.id as string });
    const client = new HostClient({ dataDir: h.dd, id: h.id, sleep: () => new Promise((r) => setTimeout(r, 150)) });
    try {
      await client.connect(0);
      const first = h.hellos.length;
      // drop the live connection from the host's side, then send before the client has reconnected
      for (const c of [...(h as unknown as { conns: Set<Bun.Socket<{ buf: string }>> }).conns]) h.drop(c);
      await waitUntil(() => !client.connected, 5000, "the client to see the drop");
      const p = client.send({ id: "later", type: "interrupt" });
      expect(h.cmds).toHaveLength(0);
      await p;
      expect(h.hellos.length).toBe(first + 1);
      expect(h.cmds.map((m) => m.id)).toEqual(["later"]);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("repeated immediate post-ready drops back off instead of looping at 100 ms, and surface the server's replace reason", async () => {
    const h = scripted();
    const delays: number[] = [];
    const reasons: string[] = [];
    let clock = 1_000;
    h.onHello = (c) => {
      h.ready(c, 0);
      setTimeout(() => {
        if (delays.length >= 6) return;
        h.send(c, { t: "error", message: "replaced by a newer connection" });
        c.end();
      }, 1);
    };
    const client = new HostClient({
      dataDir: h.dd,
      id: h.id,
      random: () => 0,
      stableConnectionMs: 5_000,
      now: () => clock,
      sleep: async (ms) => {
        delays.push(ms);
        await new Promise((r) => setTimeout(r, 1));
      },
    });
    client.on("disconnected", (e) => reasons.push(e.reason));
    try {
      await client.connect(0);
      await waitUntil(() => delays.length >= 6, 5000, "six reconnect delays");
      // 100, 100->200->400... with random=0: lo = max(100, base * 0.5) => 100, 100, 200, 400, 800, 1600
      expect(delays.slice(0, 6)).toEqual([100, 100, 200, 400, 800, 1600]);
      expect(reasons.every((r) => r === "replaced by a newer connection")).toBe(true);
      // Once the connection stays up past stableConnectionMs, backoff resets to 100 ms.
      await waitUntil(() => client.connected && (h as unknown as { conns: Set<Bun.Socket<{ buf: string }>> }).conns.size > 0, 5000, "seventh connection ready");
      clock += 6_000;
      for (const c of [...(h as unknown as { conns: Set<Bun.Socket<{ buf: string }>> }).conns]) h.drop(c);
      await waitUntil(() => delays.length >= 7, 5000, "seventh delay after stable connection");
      expect(delays[6]).toBe(100);
      expect(reasons[reasons.length - 1]).toBe("socket closed");
    } finally {
      client.close();
      h.stop();
    }
  });

  test("non-fatal host errors (including ones containing 'replaced') are logged and do not mask a later socket close", async () => {
    const h = scripted();
    const reasons: string[] = [];
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    h.onHello = (c) => {
      h.ready(c, 0);
      h.send(c, { t: "error", message: "unknown message foo" });
      h.send(c, { t: "error", message: "the file was replaced" });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id, sleep: () => new Promise((r) => setTimeout(r, 50)) });
    client.on("disconnected", (e) => reasons.push(e.reason));
    try {
      await client.connect(0);
      await waitUntil(() => warnings.some((w) => w.includes("the file was replaced")), 5000, "unrelated replaced error to be warned");
      expect(warnings.some((w) => w.includes("unknown message foo"))).toBe(true);
      for (const c of [...(h as unknown as { conns: Set<Bun.Socket<{ buf: string }>> }).conns]) h.drop(c);
      await waitUntil(() => reasons.length >= 1, 5000, "disconnect reason");
      expect(reasons[0]).toBe("socket closed");
    } finally {
      console.warn = origWarn;
      client.close();
      h.stop();
    }
  });

  test("it keeps retrying with the backoff while the registry says unknown, and says `gone` when it says dead", async () => {
    const dd = makeDataDir("cb-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id, `unix:${path.join(dd, "hosts", `${id}.sock`)}`); // nothing listens
    const table = fakeTable([{ pid: 4242, ppid: 1, start: T0, cmd: `bun main.ts --id ${id}` }]); // the process is there
    const delays: number[] = [];
    const asked: boolean[] = [];
    const client = new HostClient({
      dataDir: dd,
      id,
      liveness: (o) => {
        asked.push(o.connectFailed);
        return hostLiveness(dd, id, { table, ...o });
      },
      sleep: async (ms) => {
        delays.push(ms);
        await new Promise((r) => setTimeout(r, 1));
      },
    });
    const w = watch(client);
    const first = client.connect(0);
    const failed = first.catch((e: unknown) => e);
    try {
      await waitUntil(() => delays.length >= 14, 10_000, "fourteen retries");
      expect(w.events).toEqual([]); // not gone, not connected: unknown keeps the run
      for (const d of delays) {
        expect(d).toBeGreaterThanOrEqual(BACKOFF_MIN_MS);
        expect(d).toBeLessThanOrEqual(BACKOFF_MAX_MS);
      }
      expect(delays[0]).toBeLessThanOrEqual(125);
      expect(Math.max(...delays)).toBeGreaterThanOrEqual(2500); // it grew to the cap range
      expect(asked.every((x) => x === true)).toBe(true); // a client that just failed to connect doesn't probe again
      // the process goes away: dead
      table.procs = [];
      await waitUntil(() => w.events.includes("gone"), 10_000, "gone");
      expect(await failed).toBeInstanceOf(HostGoneError);
      const n = delays.length;
      await new Promise((r) => setTimeout(r, 100));
      expect(delays.length).toBe(n); // and it stopped
      expect(await rejectionOf(client.send({ id: "x", type: "stop" }))).toBeInstanceOf(HostGoneError);
    } finally {
      client.close();
    }
  }, 30_000);

  test("when the host is dead the log is delivered first (what the socket didn't carry), then `gone`; pending commands are rejected", async () => {
    const dd = makeDataDir("cg-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id, `unix:${path.join(dd, "hosts", `${id}.sock`)}`);
    const lines = [1, 2, 3, 4, 5].map((s) => JSON.stringify(rec(s)));
    writeFileSync(hostPaths(dd, id).log, `${lines.join("\n")}\n{"seq":6,"at":1,"k":"ou`, { mode: 0o600 }); // the last line is torn
    const table = fakeTable([]); // the host process is gone
    const client = new HostClient({ dataDir: dd, id, liveness: (o) => hostLiveness(dd, id, { table, ...o }) });
    const w = watch(client);
    const connecting = client.connect(2).catch((e: unknown) => e);
    const pending = client.send({ id: "p", type: "prompt" }).catch((e: unknown) => e);
    expect(await connecting).toBeInstanceOf(HostGoneError);
    expect(await pending).toBeInstanceOf(HostGoneError);
    expect(w.records.map((r) => r.seq)).toEqual([3, 4, 5]);
    expect(w.events).toEqual(["record", "record", "record", "gone"]);
    client.close();
  });

  test("a dead host with a big log is replayed in slices: the event loop keeps running, the order holds, and `gone` is the last event", async () => {
    const dd = makeDataDir("cbig-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id, `unix:${path.join(dd, "hosts", `${id}.sock`)}`);
    const total = 600;
    const lines: string[] = [];
    for (let i = 1; i <= total; i += 1) lines.push(JSON.stringify(rec(i)));
    writeFileSync(hostPaths(dd, id).log, `${lines.join("\n")}\n`, { mode: 0o600 });
    const table = fakeTable([]);
    const client = new HostClient({ dataDir: dd, id, liveness: (o) => hostLiveness(dd, id, { table, ...o }) });
    const order: number[] = [];
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 1);
    let gone = false;
    client.on("record", (r) => {
      expect(gone).toBe(false); // no record after `gone`
      order.push(r.seq);
      const end = performance.now() + 0.5; // a listener with real work to do
      while (performance.now() < end) {
        /* busy */
      }
    });
    client.on("gone", () => {
      gone = true;
    });
    try {
      const failed = await client.connect(100).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(HostGoneError);
      expect(order).toEqual(Array.from({ length: total - 100 }, (_, i) => i + 101)); // from afterSeq, in order, once
      expect(gone).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(3); // 250 ms of listener work did not hold the loop
    } finally {
      clearInterval(timer);
      client.close();
    }
  });

  test("close() ends the loop and rejects what is pending; connect() after close rejects", async () => {
    const dd = makeDataDir("cc-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id, `unix:${path.join(dd, "hosts", `${id}.sock`)}`);
    const table = fakeTable([{ pid: 4242, ppid: 1, start: T0, cmd: `bun main.ts --id ${id}` }]);
    let asked = 0;
    const client = new HostClient({
      dataDir: dd,
      id,
      liveness: (o) => {
        asked += 1;
        return hostLiveness(dd, id, { table, ...o });
      },
    });
    const connecting = client.connect(0).catch((e: unknown) => e);
    const pending = client.send({ id: "p", type: "prompt" }).catch((e: unknown) => e);
    await waitUntil(() => asked >= 1, 5000, "a first attempt");
    client.close();
    expect(await connecting).toBeInstanceOf(HostClientClosedError);
    expect(await pending).toBeInstanceOf(HostClientClosedError);
    const n = asked;
    await new Promise((r) => setTimeout(r, 400));
    expect(asked).toBeLessThanOrEqual(n + 1);
    expect(await rejectionOf(client.connect(0))).toBeInstanceOf(HostClientClosedError);
  });
});

describe("§7.1: no way to settle a run from here", () => {
  test("the client's surface is connect, send, request, close, on and two getters; the events are connection events and records", () => {
    const publicNames = ["connect", "send", "request", "close", "on", "connected", "lastSeq", "constructor"];
    const names = Object.getOwnPropertyNames(HostClient.prototype);
    for (const n of names) {
      expect(/settle|cancel|orphan|complete|abort|finishRun|markDone/i.test(n), `HostClient.${n}`).toBe(false);
    }
    for (const n of publicNames) expect(names).toContain(n);
  });

  test("client.ts mentions no settle, cancel, orphan or run state, and imports nothing of the orchestrator or database", () => {
    const code = readFileSync(path.join(import.meta.dir, "client.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      // A Windows checkout has CRLF endings, and `.` stops at the `\r`: split on either, or no line comment is ever dropped.
      .split(/\r?\n/)
      .map((l) => l.replace(/\s*\/\/.*$/, ""))
      .join("\n");
    expect(/settle|orphan|attachDoneHandler|cancelRun|orchestrator|from "\.\.\/db/i.test(code)).toBe(false);
    expect(code.length).toBeGreaterThan(5000); // the scan read the real file
  });
});

describe("with a real host", () => {
  test.skipIf(process.platform === "win32")(
    "a command id sent again by a second client is acknowledged and not run twice; both clients see the same records",
    async () => {
      const dd = makeDataDir("cr-");
      dirs.push(dd);
      const id = newId();
      const launch = makeLaunch(id, { mode: "acp", argv: ["/bin/cat"], acp: { autoReply: { kind: "none" }, redact: [] } });
      const lineA = JSON.stringify({ jsonrpc: "2.0", method: "note", params: { n: "a" } });
      const lineB = JSON.stringify({ jsonrpc: "2.0", method: "note", params: { n: "b" } });
      writeLaunchFile(dd, launch);
      const host = startHostProcess(dd, id, FAST_ENV);
      pids.push(host.pid);
      await waitUntil(() => existsSync(hostPaths(dd, id).state) && readState(dd, id).agent, 20_000, "host state");
      pids.push(readState(dd, id).agent!.pid);

      const c1 = new HostClient({ dataDir: dd, id });
      const w1 = watch(c1);
      await c1.connect(0);
      await c1.send({ id: "echo-1", type: "stdin-line", line: lineA, msg: "echo-1" });
      await waitUntil(() => w1.records.some((r) => r.k === "out" && r.line === lineA), 10_000, "cat's echo");
      c1.close(); // the core goes away

      // a new core: replays from record 1 and sends the same command id again
      const c2 = new HostClient({ dataDir: dd, id });
      const w2 = watch(c2);
      await c2.connect(0);
      await c2.send({ id: "echo-1", type: "stdin-line", line: lineA, msg: "echo-1" }); // acknowledged, not run
      await c2.send({ id: "echo-2", type: "stdin-line", line: lineB, msg: "echo-2" });
      await waitUntil(() => w2.records.some((r) => r.k === "out" && r.line === lineB), 10_000, "second echo");
      const outs = w2.records.filter((r) => r.k === "out").map((r) => (r as { line: string }).line);
      expect(outs).toEqual([lineA, lineB]); // the first line once
      // the replay is the same prefix the first client saw
      expect(w2.records.slice(0, w1.records.length).map((r) => r.seq)).toEqual(w1.records.map((r) => r.seq));
      expect(w2.records.map((r) => r.seq)).toEqual(w2.records.map((_, i) => i + 1));
      await c2.send({ id: "bye", type: "stop" });
      await waitUntil(() => w2.records.some((r) => r.k === "exit"), 15_000, "exit record");
      await waitUntil(() => !pidAlive(host.pid), 15_000, "host to exit");
      // the host is gone and the log is whole: replay without a socket gives the same records
      const fromLog = readLogFrom(dd, id, 0);
      expect(fromLog.records.map((r) => r.seq)).toEqual(w2.records.map((r) => r.seq));
      const streamed: number[] = [];
      forEachLogFrom(dd, id, 3, (r) => streamed.push(r.seq));
      expect(streamed).toEqual(fromLog.records.map((r) => r.seq).filter((s) => s > 3));
      c2.close();
    },
    60_000,
  );
});

describe("request()", () => {
  test("sends the op once under a fresh id and resolves with the reply's data; a reply for an id nobody waits for is ignored", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => {
      h.send(c, { t: "reply", id: "someone-else", ok: true, data: "not yours" });
      h.send(c, { t: "reply", id: m.id, ok: true, data: { op: m.op, args: m.args ?? null } });
      h.send(c, { t: "reply", id: m.id, ok: true, data: "twice" });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    try {
      await client.connect(0);
      const args = { name: "docs", enabled: true };
      expect(await client.request("toggle", args, { timeoutMs: 5000 })).toEqual({ op: "toggle", args });
      expect(await client.request("status", undefined, { timeoutMs: 5000 })).toEqual({ op: "status", args: null });
      expect(h.cmds).toHaveLength(2);
      expect(h.cmds[0]).toEqual({ t: "cmd", id: h.cmds[0]!.id as string, type: "request", op: "toggle", args });
      expect(h.cmds[0]!.id).not.toBe(h.cmds[1]!.id);
      expect(client.connected).toBe(true);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("a refusal rejects with ExtOpError and its code; a code this build does not know is `failed`", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => h.send(c, { t: "reply", id: m.id, ok: false, code: m.op === "status" ? "no-session" : "constructor", message: "why" });
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    try {
      await client.connect(0);
      const known = await rejectionOf(client.request("status", undefined, { timeoutMs: 5000 }));
      expect(known).toBeInstanceOf(ExtOpError);
      expect(known).toMatchObject({ code: "no-session", message: "why" });
      expect(await rejectionOf(client.request("rules", undefined, { timeoutMs: 5000 }))).toMatchObject({ name: "ExtOpError", code: "failed" });
    } finally {
      client.close();
      h.stop();
    }
  });

  test("a host from an older build answers `error` with the id: HostUnsupportedError, and commands still work", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => {
      if (m.type === "request") h.send(c, { t: "error", id: m.id, message: 'unknown command type "request"' });
      else h.send(c, { t: "ack", id: m.id });
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    try {
      await client.connect(0);
      const e = await rejectionOf(client.request("status", undefined, { timeoutMs: 5000 }));
      expect(e).toBeInstanceOf(HostUnsupportedError);
      await client.send({ id: "after", type: "interrupt" });
    } finally {
      client.close();
      h.stop();
    }
  });

  test("when the connection ends first every open request is lost, and none is sent again after the reconnect", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => {
      if (m.type !== "request") h.send(c, { t: "ack", id: m.id });
      else if (h.cmds.length === 2) h.drop(c);
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    try {
      await client.connect(0);
      const open = [client.request("toggle", { name: "a", enabled: true }, { timeoutMs: 60_000 }), client.request("status", undefined, { timeoutMs: 60_000 })];
      for (const e of await Promise.all(open.map((p) => rejectionOf(p)))) expect(e).toBeInstanceOf(HostRequestLostError);
      await client.send({ id: "after", type: "interrupt" }); // acknowledged on the new connection
      expect(h.hellos).toHaveLength(2);
      expect(h.cmds.map((m) => m.type)).toEqual(["request", "request", "interrupt"]);
    } finally {
      client.close();
      h.stop();
    }
  });

  test("with no connection it is refused at once and never written: before connect, between two connections, after gone and after close", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    h.onCmd = (c, m) => h.send(c, { t: "ack", id: m.id });
    const reconnect = Promise.withResolvers<void>();
    const client = new HostClient({ dataDir: h.dd, id: h.id, sleep: () => reconnect.promise });
    const ask = (c: InstanceType<typeof HostClient>) => rejectionOf(c.request("status", undefined, { timeoutMs: 60_000 }));
    try {
      expect(await ask(client)).toBeInstanceOf(HostRequestLostError);
      await client.connect(0);
      const down = new Promise<void>((r) => client.on("disconnected", () => r()));
      for (const c of [...(h as unknown as { conns: Set<Bun.Socket<{ buf: string }>> }).conns]) h.drop(c);
      await down;
      expect(await ask(client)).toBeInstanceOf(HostRequestLostError);
      reconnect.resolve();
      await client.send({ id: "after", type: "interrupt" });
      expect(h.cmds.map((m) => m.type)).toEqual(["interrupt"]);
      const open = client.request("login-wait", undefined, { timeoutMs: 60_000 });
      client.close();
      expect(await rejectionOf(open)).toBeInstanceOf(HostRequestLostError);
      expect(await ask(client)).toBeInstanceOf(HostRequestLostError);
    } finally {
      client.close();
      h.stop();
    }
    const dead = new HostClient({ dataDir: h.dd, id: h.id, liveness: (o) => hostLiveness(h.dd, h.id, { table: fakeTable([]), ...o }) });
    expect(await rejectionOf(dead.connect(0))).toBeInstanceOf(HostGoneError);
    expect(await ask(dead)).toBeInstanceOf(HostRequestLostError);
    dead.close();
  });

  test("no answer in time: HostRequestTimeoutError, the connection stays, the late answer is ignored and the next request is answered", async () => {
    const h = scripted();
    h.onHello = (c) => h.ready(c, 0);
    let late: (() => void) | null = null;
    h.onCmd = (c, m) => {
      if (m.op === "status") late = () => h.send(c, { t: "reply", id: m.id, ok: true, data: "late" });
      else {
        late?.();
        h.send(c, { t: "reply", id: m.id, ok: true, data: "in time" });
      }
    };
    const client = new HostClient({ dataDir: h.dd, id: h.id });
    const w = watch(client);
    try {
      await client.connect(0);
      const e = await rejectionOf(client.request("status", undefined, { timeoutMs: 50 }));
      expect(e).toBeInstanceOf(HostRequestTimeoutError);
      expect(e).toMatchObject({ timeoutMs: 50 });
      await waitUntil(() => late, 5000, "the host to have the request");
      expect(await client.request("rules", undefined, { timeoutMs: 5000 })).toBe("in time");
      expect(w.events).toEqual(["connected"]);
      expect(h.cmds).toHaveLength(2);
    } finally {
      client.close();
      h.stop();
    }
  });
});

describe("request() against the host itself (main.ts), with a mode of the test's own", () => {
  const FAST_CONFIG = { stateCheckMs: 60_000, exitFlushMs: 300 };

  async function hostWith(mode: "claude-sdk" | "acp" | "oneshot" | "server", handle: Partial<HostModeHandle>) {
    const dd = makeDataDir("crq-");
    dirs.push(dd);
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode }));
    const over = Promise.withResolvers<void>();
    const full: HostModeHandle = { command: () => {}, isBusy: () => false, stop: async () => over.resolve(), done: over.promise, ...handle };
    const host = await startHost({ dataDir: dd, id, config: FAST_CONFIG, modes: { [mode]: () => full } });
    const client = new HostClient({ dataDir: dd, id });
    await client.connect(0);
    return { dd, id, host, client, over };
  }

  test("a request reaches the mode with its op and arguments, twenty of them leave the log as it was, and an answer comes while a command runs", async () => {
    const release = Promise.withResolvers<void>();
    const asked: unknown[] = [];
    const { dd, id, host, client } = await hostWith("claude-sdk", {
      command: () => release.promise,
      request: async (op, args) => {
        asked.push([op, args]);
        return { url: "https://mcp.example.test" };
      },
    });
    try {
      await client.send({ id: "m1", type: "prompt", text: "x", msg: "m1" }); // acked, and now it holds the command queue
      const before = readLogFrom(dd, id, 0).records;
      for (let i = 0; i < 20; i += 1) {
        expect(await client.request("toggle", { name: `s${i}`, enabled: true }, { timeoutMs: 5000 })).toEqual({ url: "https://mcp.example.test" });
      }
      expect(asked).toHaveLength(20);
      expect(asked[19]).toEqual(["toggle", { name: "s19", enabled: true }]);
      expect(readLogFrom(dd, id, 0).records).toEqual(before);
      expect(before.at(-1)).toMatchObject({ k: "cmd", id: "m1" });
    } finally {
      release.resolve();
      client.close();
      await host.requestStop();
      await host.done;
    }
  });

  test("a mode with no `request` (acp, oneshot, server) answers `unsupported`", async () => {
    for (const mode of ["acp", "oneshot", "server"] as const) {
      const { host, client } = await hostWith(mode, {});
      try {
        const e = await rejectionOf(client.request("status", undefined, { timeoutMs: 5000 }));
        expect(e, mode).toBeInstanceOf(ExtOpError);
        expect(e, mode).toMatchObject({ code: "unsupported" });
      } finally {
        client.close();
        await host.requestStop();
        await host.done;
      }
    }
  });

  test("once a stop has begun a new request is `no-session`, and one still open is lost when the host leaves", async () => {
    const asked: string[] = [];
    const stopping = Promise.withResolvers<void>();
    const { host, client, over } = await hostWith("claude-sdk", {
      stop: async () => stopping.resolve(), // the agent takes its time to go
      request: (op) => {
        asked.push(op);
        return new Promise(() => {});
      },
    });
    const open = rejectionOf(client.request("login-wait", undefined, { timeoutMs: 60_000 }));
    await waitUntil(() => asked.length === 1, 5000, "the open request to reach the mode");
    await client.send({ id: "bye", type: "stop" });
    await stopping.promise;
    expect(await rejectionOf(client.request("status", undefined, { timeoutMs: 5000 }))).toMatchObject({ name: "ExtOpError", code: "no-session" });
    expect(asked).toEqual(["login-wait"]);
    over.resolve();
    expect(await open).toBeInstanceOf(HostRequestLostError);
    await host.done;
    client.close();
  });
});

describe("replay with no socket, and the size limit of the synchronous readers", () => {
  test("a log over the limit is refused by readLogFrom and forEachLogFrom (typed), and read in full by the async reader", async () => {
    const dd = makeDataDir("crl-");
    dirs.push(dd);
    const id = newId();
    const lines: string[] = [];
    for (let i = 1; i <= 200; i += 1) lines.push(JSON.stringify(rec(i)));
    writeFileSync(hostPaths(dd, id).log, `${lines.join("\n")}\n`, { mode: 0o600 });
    const size = readFileSync(hostPaths(dd, id).log).length;
    expect(readLogFrom(dd, id, 0, size).records).toHaveLength(200); // exactly at the limit: allowed
    expect(() => readLogFrom(dd, id, 0, size - 1)).toThrow(HostLogTooLargeError);
    expect(() => forEachLogFrom(dd, id, 0, () => {}, size - 1)).toThrow(/forEachLogFromAsync/);
    const seen: number[] = [];
    const r = await forEachLogFromAsync(dd, id, 150, (x) => seen.push(x.seq));
    expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => i + 151));
    expect(r.lastSeq).toBe(200);
  });
});
