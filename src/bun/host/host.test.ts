// The host process, driven in process with real sockets in a throwaway data dir and a tiny fake agent
// (docs/plans/agent-host-claude-sdk.md §3.1 rules 1-8).

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { snapshotDisclaimSwitch } from "../test-disclaim-restore.ts";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";
import { rejectionMessage } from "../rejection-test-util.ts";

// Pinned before anything else loads (CLAUDE.md): nothing here may touch the real home or data dir.
// The hosts this file runs in-process set the process-wide disclaim switch.
const restoreDisclaimSwitch = snapshotDisclaimSwitch();

const ROOT = mkdtempSync(path.join(tmpdir(), "ahost-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "AGETOR_DISCLAIM_BIN", "NoDefaultCurrentDirectoryInExePath"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { HOST_MODES, installCrashHandlers, scrubHostEnv, startHost, stateFileGone } = await import("./main.ts");
const { ensureHostsDir, hostPaths } = await import("./paths.ts");
const { forEachHostRecord, openHostLog, readHostLog } = await import("./log.ts");
const { STRAGGLER_SWEEP_WINDOW_MS, startPipeAgent } = await import("./pipe-mode.ts");
const { DEFAULT_HOST_CONFIG } = await import("./host-config.ts");
const { FAKE_AGENT, TestClient, fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readRecords, readState, waitUntil, writeLaunchFile } =
  await import("./host-test-util.ts");
const { coreSpawn } = await import("../core-spawn.ts");

// Starting real hosts and spawning their agents can exceed Bun's 5 s default
// on Windows and loaded CI runners.
setDefaultTimeout(30_000);

const dirs: string[] = [ROOT];
function dataDir(): string {
  const d = makeDataDir();
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) {
    if (d === ROOT) rmTestRoot(ROOT, path.join(ROOT, "data"));
    else rmSync(d, { recursive: true, force: true });
  }
  restoreEnv();
});

// Each test starts and stops a real agent, and on Windows every process check is a PowerShell: about 3 s a test on a
// hosted runner, so the 5 s default left tests failing on a slow one. The waits inside each test still have their own bounds.
setDefaultTimeout(30_000);

const FAST = { stateCheckMs: 60_000, idlePollMs: 20, termWaitMs: 300, stdinCloseGraceMs: 300, pipeDrainMs: 300, exitFlushMs: 300 };

async function connectAndHello(host: { endpoint: string | null }, key: string, afterSeq = 0) {
  const c = await TestClient.connect(host.endpoint!);
  c.hello(key, afterSeq);
  return c;
}

describe("oneshot mode", () => {
  test("feeds the first prompt on stdin, records output, exit code, and the first prompt as a cmd record", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { argv: fakeAgentArgv("oneshot", "3"), first: { msg: "m1", text: "hello\nworld" } });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    const code = await host.done;
    expect(code).toBe(0);
    const recs = readRecords(dd, id);
    const kinds = recs.map((r) => r.k);
    expect(kinds[0]).toBe("cmd");
    expect(recs[0]).toMatchObject({ k: "cmd", id: "m1", type: "prompt", msg: "m1" });
    expect(kinds[1]).toBe("starting");
    // The pid is logged the moment the agent is spawned, before its identity is read: a host killed in that window still names it.
    expect(kinds[2]).toBe("spawned");
    expect(kinds[3]).toBe("launched");
    expect((recs[2] as { pid: number }).pid).toBe((recs[3] as { agent: { pid: number } }).agent.pid);
    expect((recs[2] as { cmd: string }).cmd).toBe(launch.argv.join(" "));
    const outs = recs.filter((r) => r.k === "out").map((r) => (r as { line: string }).line);
    expect(outs).toEqual(["got:hello", "world"]);
    expect(recs.filter((r) => r.k === "err").map((r) => (r as { line: string }).line)).toEqual(["warn-line"]);
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 3, signal: null });
    // seq counts from 1 with no gaps, and every record has a time
    expect(recs.map((r) => r.seq)).toEqual(recs.map((_, i) => i + 1));
    expect(recs.every((r) => r.at > 0)).toBe(true);
  });

  test("the launch file is read and deleted at once; state and log are 0600, and the state holds the agent", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") });
    const file = writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    expect(existsSync(file)).toBe(false);
    const p = hostPaths(dd, id);
    if (process.platform !== "win32") {
      expect(statSync(p.state).mode & 0o777).toBe(0o600);
      expect(statSync(p.log).mode & 0o777).toBe(0o600);
      expect(statSync(p.dir).mode & 0o777).toBe(0o700);
    }
    const state = readState(dd, id);
    expect(state).toMatchObject({ v: 1, id, key: launch.key, mode: "server", taskId: "task-1", runId: "run-1" });
    expect(state.host.pid).toBe(process.pid);
    expect(state.endpoint).toBe(host.endpoint!);
    const launched = readRecords(dd, id).find((r) => r.k === "launched") as { agent: { pid: number; start: string; cmd: string } };
    expect(state.agent).toEqual(launched.agent);
    await host.requestStop();
    await host.done;
  });

  test("starts exactly one agent once: a second host for the same id refuses", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const before = readRecords(dd, id).length;
    const stray = writeLaunchFile(dd, makeLaunch(id));
    expect(await rejectionMessage(startHost({ dataDir: dd, id, config: FAST }))).toMatch(/will not start again/);
    expect(readRecords(dd, id).length).toBe(before);
    expect(existsSync(stray)).toBe(false); // the launch file it refused is not left lying around
  });
});

describe("launch refusals", () => {
  test("a planted symlink where <id>.launch should be is refused and never read", async () => {
    const dd = dataDir();
    const id = newId();
    const secret = path.join(dd, "secret.json");
    writeFileSync(secret, JSON.stringify(makeLaunch(id)), { mode: 0o600 });
    symlinkSync(secret, hostPaths(dd, id).launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    expect(host.endpoint).toBeNull();
    await host.done;
    const recs = readRecords(dd, id);
    expect(recs.map((r) => r.k)).toEqual(["fail"]);
    expect((recs[0] as { message: string }).message).toMatch(/launch file/);
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false); // the link is gone
    expect(existsSync(secret)).toBe(true); // its target was untouched
  });

  test.skipIf(process.platform === "win32")("a launch file others can read is refused", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id), 0o644);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    expect(readRecords(dd, id)[0]).toMatchObject({ k: "fail" });
    expect(readRecords(dd, id).some((r) => r.k === "starting")).toBe(false);
  });

  test("a missing launch file, a bad launch and an unknown mode each fail the launch with a fail record and start nothing", async () => {
    for (const [name, prep, expected] of [
      ["missing", (_dd: string, _id: string) => {}, /launch file/],
      ["bad json", (dd: string, id: string) => writeFileSync(hostPaths(dd, id).launch, "{nope", { mode: 0o600 }), /not JSON/],
      ["wrong id", (dd: string, id: string) => writeFileSync(hostPaths(dd, id).launch, JSON.stringify(makeLaunch(newId())), { mode: 0o600 }), /another host id/],
      ["unknown mode", (dd: string, id: string) => writeLaunchFile(dd, makeLaunch(id, { mode: "no-such-mode" as never })), /unknown host mode/],
      ["claude-sdk with no claude options", (dd: string, id: string) => writeLaunchFile(dd, makeLaunch(id, { mode: "claude-sdk" })), /no usable claude options/],
    ] as const) {
      const dd = dataDir();
      const id = newId();
      prep(dd, id);
      const host = await startHost({ dataDir: dd, id, config: FAST });
      await host.done;
      const recs = readRecords(dd, id);
      expect(recs.map((r) => r.k)).toEqual(["fail"]);
      expect((recs[0] as { message: string }).message, name).toMatch(expected);
    }
  });

  test("a launch the core cancelled while the host was starting (its marker is there) never starts the agent", async () => {
    const dd = dataDir();
    const id = newId();
    const agentRan = path.join(dd, "agent-ran");
    const script = path.join(dd, "marks.ts");
    writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(agentRan)}, "yes");\n`);
    writeLaunchFile(dd, makeLaunch(id, { argv: [process.execPath, script], first: { msg: "m1", text: "go" } }));
    writeFileSync(hostPaths(dd, id).cancel, "", { mode: 0o600 }); // what `stopHost` leaves for a host with no `.json` yet
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const recs = readRecords(dd, id);
    expect(recs.map((r) => r.k)).toEqual(["fail"]); // no `cmd`, no `starting`, no `launched`: nothing was started
    expect((recs[0] as { message: string }).message).toMatch(/cancelled before the agent started/);
    expect(existsSync(agentRan)).toBe(false);
    expect(existsSync(hostPaths(dd, id).cancel)).toBe(false); // the marker is used up
    expect(existsSync(hostPaths(dd, id).state)).toBe(true); // `.json` was written first: that is what the core looks at after its marker
  });

  test("the mode table holds claude-sdk, acp, oneshot and server", () => {
    expect(Object.keys(HOST_MODES).sort()).toEqual(["acp", "claude-sdk", "oneshot", "server"]);
  });

  test("an agent that can't be started records a fail record, after starting", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { argv: ["/nonexistent/agent-binary"] }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const recs = readRecords(dd, id);
    expect(recs.map((r) => r.k)).toEqual(["starting", "fail"]);
    expect((recs[1] as { message: string }).message).toMatch(/could not start the agent/);
  });
});

describe("environment", () => {
  test("the agent's environment is exactly launch.env, and the host's own is the core's minus Agetor's variables", async () => {
    const SCRUBBED = ["AGETOR_API_TOKEN", "AGETOR_LAUNCHED_BY", "AGETOR_LOGIN_ITEM_BUNDLE", "AGETOR_LOGIN_DAEMON_CORE", "AGETOR_HEADLESS", "AGETOR_DAEMON_IDLE_MS"];
    for (const k of SCRUBBED) process.env[k] = "x";
    process.env.AGETOR_KEEP_ME = "kept";
    const out = scrubHostEnv(process.env);
    for (const k of SCRUBBED) expect(out[k]).toBeUndefined();
    expect(out.AGETOR_KEEP_ME).toBe("kept");
    // `process.env` is case-insensitive on Windows, where the key is `Path`; the scrubbed copy is a plain object.
    const pathKey = Object.keys(out).find((k) => k.toUpperCase() === "PATH");
    expect(pathKey ? out[pathKey] : undefined).toBe(process.env.PATH);
    // Windows names are case-insensitive, so a differently cased Agetor variable is scrubbed there too, and kept elsewhere.
    expect(scrubHostEnv({ agetor_api_token: "t", Agetor_Login_Item_Bundle: "b", KEEP: "k" }, "win32")).toEqual({ KEEP: "k" });
    expect(scrubHostEnv({ agetor_api_token: "t", KEEP: "k" }, "darwin")).toEqual({ agetor_api_token: "t", KEEP: "k" });

    const dd = dataDir();
    const id = newId();
    const env = { PATH: process.env.PATH ?? "", ONLY_THIS: "1" };
    writeLaunchFile(dd, makeLaunch(id, { mode: "acp", argv: fakeAgentArgv("acp"), env, cwd: dd, acp: { autoReply: { kind: "none" }, redact: [] } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    for (const k of SCRUBBED) expect(process.env[k]).toBeUndefined(); // the host scrubbed its own
    const state = readState(dd, id);
    const c = await connectAndHello(host, state.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("c1", "stdin-line", { line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "debug/env" }) });
    const rec = await c.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"env"'));
    const got = JSON.parse((rec as { line: string }).line).result as { env: Record<string, string>; cwd: string };
    expect(got.env.ONLY_THIS).toBe("1");
    expect(got.env.AGETOR_KEEP_ME).toBeUndefined();
    for (const k of SCRUBBED) expect(got.env[k]).toBeUndefined();
    expect(realpathSync(got.cwd)).toBe(realpathSync(dd));
    c.close();
    await host.requestStop();
    await host.done;
    delete process.env.AGETOR_KEEP_ME;
  });

  test("the disclaim helper is used when asked for, with the agent's argv behind it (macOS)", async () => {
    if (process.platform !== "darwin") return;
    const dd = dataDir();
    const id = newId();
    const bin = path.join(dd, "fake-disclaim");
    writeFileSync(bin, '#!/bin/sh\necho "disclaimed:$*" >&2\nexec "$@"\n', { mode: 0o700 });
    writeLaunchFile(dd, makeLaunch(id, { argv: fakeAgentArgv("oneshot", "0"), disclaim: { on: true, bin }, first: { msg: "m", text: "x" } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const errs = readRecords(dd, id).filter((r) => r.k === "err").map((r) => (r as { line: string }).line);
    expect(errs.some((l) => l.startsWith("disclaimed:") && l.includes("fake-agent.ts"))).toBe(true);
  });

  test("disclaim asked for but the helper is missing: the agent is not started undisclaimed", async () => {
    if (process.platform !== "darwin") return;
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { disclaim: { on: true, bin: path.join(dd, "nope") } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const recs = readRecords(dd, id);
    expect(recs.map((r) => r.k)).toEqual(["fail"]);
    expect((recs[0] as { message: string }).message).toMatch(/disclaim helper/);
  });
});

describe("the socket", () => {
  async function serverHost(over: Partial<ReturnType<typeof makeLaunch>> = {}, cfg: Record<string, unknown> = {}) {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep"), ...over });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: { ...FAST, ...cfg } });
    return { dd, id, launch, host };
  }

  test("a wrong key closes the connection and gets no records; a wrong protocol too", async () => {
    const { host, launch } = await serverHost();
    const bad = await TestClient.connect(host.endpoint!);
    bad.hello("not-the-key-at-all-not-the-key");
    await waitUntil(() => bad.closed, 5000, "wrong key to be closed");
    expect(bad.messages).toEqual([]);
    const badV = await TestClient.connect(host.endpoint!);
    badV.hello(launch.key, 0, 99);
    await waitUntil(() => badV.closed, 5000, "wrong protocol to be closed");
    expect(badV.messages).toEqual([]);
    const garbage = await TestClient.connect(host.endpoint!);
    garbage.sendRaw("not json\n");
    await waitUntil(() => garbage.closed, 5000, "garbage to be closed");
    const noHello = await TestClient.connect(host.endpoint!);
    noHello.cmd("c0", "stdin-line", { line: "x" });
    await waitUntil(() => noHello.closed, 5000, "cmd before hello to be closed");
    await host.requestStop();
    await host.done;
  });

  test("a good hello is answered with ready and the records after afterSeq, then live ones", async () => {
    const { dd, id, host, launch } = await serverHost();
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    const c = await connectAndHello(host, launch.key, 1);
    await c.waitRecord((r) => r.k === "launched");
    expect(c.messages[0]).toMatchObject({ t: "ready", v: 1 });
    // starting (seq 1) was skipped; a live record (an out line) may already follow under load
    const seqs = c.records().map((r) => r.seq);
    expect(seqs[0]).toBe(2);
    expect(seqs).not.toContain(1);
    // a live record arrives without asking again
    c.cmd("c1", "stdin-line", { line: "x" });
    await c.waitRecord((r) => r.k === "cmd");
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("the newest valid connection replaces the older one", async () => {
    const { host, launch } = await serverHost();
    const a = await connectAndHello(host, launch.key);
    await waitUntil(() => a.messages.some((m) => m.t === "ready"), 5000, "a ready");
    const b = await connectAndHello(host, launch.key);
    await waitUntil(() => b.messages.some((m) => m.t === "ready"), 5000, "b ready");
    await waitUntil(() => a.closed, 5000, "older connection to be closed");
    expect(b.closed).toBe(false);
    b.cmd("cb", "stdin-line", { line: "x" });
    await waitUntil(() => b.acks().includes("cb"), 5000, "b ack");
    await host.requestStop();
    await host.done;
  });

  test("a cmd is logged, then acked, then run; a repeated id is acked again and not run", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "acp", argv: fakeAgentArgv("acp"), acp: { autoReply: { kind: "none" }, redact: [] } });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    const c = await connectAndHello(host, launch.key);
    await c.waitRecord((r) => r.k === "launched");
    const line = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" });
    c.cmd("same", "stdin-line", { line, msg: "q1" });
    await waitUntil(() => c.acks().includes("same"), 5000, "first ack");
    // the cmd record is in the log before the ack could have been sent
    const cmdRec = readRecords(dd, id).find((r) => r.k === "cmd") as { id: string; type: string; msg?: string };
    expect(cmdRec).toMatchObject({ id: "same", type: "stdin-line", msg: "q1" });
    await c.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"id":7'));
    c.cmd("same", "stdin-line", { line, msg: "q1" });
    c.cmd("after", "stdin-line", { line: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "initialize" }) });
    await waitUntil(() => c.acks().filter((a) => a === "same").length === 2 && c.acks().includes("after"), 5000, "second ack");
    await c.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"id":8'));
    const recs = readRecords(dd, id);
    expect(recs.filter((r) => r.k === "cmd" && (r as { id: string }).id === "same")).toHaveLength(1);
    expect(recs.filter((r) => r.k === "sent" && (r as { rpc?: number }).rpc === 7)).toHaveLength(1);
    expect(recs.filter((r) => r.k === "out" && (r as { line: string }).line.includes('"id":7'))).toHaveLength(1);
    c.close();
    await host.requestStop();
    await host.done;
  });

  test("the first prompt's id is already seen: a core that sends it again is acked and nothing runs", async () => {
    const { dd, id, host, launch } = await serverHost({ first: { msg: "first-1", text: "hi" } });
    const c = await connectAndHello(host, launch.key);
    c.cmd("first-1", "prompt", { msg: "first-1", text: "hi" });
    await waitUntil(() => c.acks().includes("first-1"), 5000, "ack");
    const cmds = readRecords(dd, id).filter((r) => r.k === "cmd");
    expect(cmds).toHaveLength(1);
    expect(readRecords(dd, id).some((r) => r.k === "err")).toBe(false); // the server mode never saw it
    await host.requestStop();
    await host.done;
  });

  test("an unknown command type or a missing id is answered with an error, not logged or run", async () => {
    const { dd, id, host, launch } = await serverHost();
    const c = await connectAndHello(host, launch.key);
    await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready");
    c.cmd("bad1", "do-something-else");
    c.send({ t: "cmd", type: "stop" });
    await waitUntil(() => c.messages.filter((m) => m.t === "error").length === 2, 5000, "two errors");
    expect(readRecords(dd, id).some((r) => r.k === "cmd")).toBe(false);
    expect(c.acks()).toEqual([]);
    await host.requestStop();
    await host.done;
  });

  test("a connection that never says hello is closed after the handshake time", async () => {
    const { host } = await serverHost({}, { handshakeMs: 150 });
    const c = await TestClient.connect(host.endpoint!);
    await waitUntil(() => c.closed, 5000, "silent connection to be closed");
    await host.requestStop();
    await host.done;
  });

  test("an over-long line before hello closes the connection", async () => {
    const { host } = await serverHost();
    const c = await TestClient.connect(host.endpoint!);
    c.sendRaw("x".repeat(20_000));
    await waitUntil(() => c.closed, 5000, "oversize pre-auth line to be closed");
    await host.requestStop();
    await host.done;
  });

  test("loopback TCP carries the same protocol, with the endpoint in the state file", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: { ...FAST, transport: "tcp" } });
    expect(host.endpoint).toMatch(/^tcp:127\.0\.0\.1:\d+$/);
    expect(readState(dd, id).endpoint).toBe(host.endpoint!);
    const c = await connectAndHello(host, launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("t1", "stdin-line", { line: "x" });
    await waitUntil(() => c.acks().includes("t1"), 5000, "ack over tcp");
    await host.requestStop();
    await host.done;
  });

  test("a long data dir puts the socket in /tmp/agetor-<uid>-style fallback folder, a real directory with mode 0700", async () => {
    if (process.platform === "win32") return;
    const base = mkdtempSync(path.join(tmpdir(), "ahl-"));
    dirs.push(base);
    const deep = path.join(base, "x".repeat(60), "y".repeat(40));
    mkdirSync(deep, { recursive: true });
    ensureHostsDir(deep);
    const id = newId();
    writeLaunchFile(deep, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    const tmpBase = mkdtempSync(path.join(tmpdir(), "ahtmp-"));
    dirs.push(tmpBase);
    const host = await startHost({ dataDir: deep, id, config: { ...FAST, tmpBase } });
    const ep = readState(deep, id).endpoint;
    expect(ep.startsWith(`unix:${tmpBase}/agetor-${process.getuid!()}/`)).toBe(true);
    const sockDir = path.dirname(ep.slice(5));
    expect(statSync(sockDir).mode & 0o777).toBe(0o700);
    const c = await TestClient.connect(host.endpoint!);
    c.hello(`key-${"k".repeat(24)}`);
    await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready over fallback socket");
    await host.requestStop();
    await host.done;
    expect(existsSync(ep.slice(5))).toBe(false); // the socket file is removed at exit
  });
});

describe("state file", () => {
  function errno(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code });
  }

  test("only ENOENT means the state file is gone: EMFILE, EIO, EACCES and a successful look all mean keep going", () => {
    expect(stateFileGone("/x", () => ({}))).toBe(false);
    for (const code of ["EMFILE", "ENFILE", "EIO", "EACCES", "EPERM", "ENOMEM", "ELOOP"]) {
      expect(stateFileGone("/x", () => { throw errno(code); }), code).toBe(false);
    }
    expect(stateFileGone("/x", () => { throw errno("ENOENT"); })).toBe(true);
    expect(stateFileGone("/x", () => { throw new Error("no code"); })).toBe(false);
  });

  test("a failing look at <id>.json doesn't end a working agent; the file really going does", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    let failure: string | null = "EMFILE";
    const host = await startHost({
      dataDir: dd,
      id,
      config: { ...FAST, stateCheckMs: 40 },
      lstat: () => {
        if (failure) throw errno(failure);
        return {};
      },
    });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    const agent = (readRecords(dd, id).find((r) => r.k === "launched") as { agent: { pid: number } }).agent;
    let exited = false;
    void host.done.then(() => (exited = true));
    await new Promise((r) => setTimeout(r, 1800)); // dozens of checks, every one failing; longer than a stop would take
    expect(exited).toBe(false);
    expect(() => process.kill(agent.pid, 0)).not.toThrow();
    expect(readRecords(dd, id).some((r) => r.k === "exit")).toBe(false);
    failure = "ENOENT";
    await waitUntil(() => exited, 10_000, "the host to end when the file is really gone");
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit" });
  });

  test("the temp file for the atomic write is created exclusively: a link planted at its name is replaced, its target untouched", async () => {
    if (process.platform === "win32") return;
    const dd = dataDir();
    const id = newId();
    const victim = path.join(dd, "victim.txt");
    writeFileSync(victim, "precious");
    symlinkSync(victim, `${hostPaths(dd, id).state}.${process.pid}.tmp`);
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    expect(readFileSync(victim, "utf8")).toBe("precious");
    expect(readState(dd, id).id).toBe(id);
    expect(statSync(hostPaths(dd, id).state).mode & 0o777).toBe(0o600);
    await host.requestStop();
    await host.done;
    expect(readFileSync(victim, "utf8")).toBe("precious");
  });
});

describe("unexpected errors", () => {
  test("reportError records an err record and ends the agent and the host", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    await host.reportError(new Error("boom"));
    await host.done;
    const recs = readRecords(dd, id);
    expect(recs.some((r) => r.k === "err" && (r as { line: string }).line === "[host] unexpected error: boom")).toBe(true);
    expect(recs.at(-1)).toMatchObject({ k: "exit" });
  });

  test("installCrashHandlers routes uncaughtException and unhandledRejection to the running host, or exits 1 before there is one", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    const events = new EventEmitter();
    const exits: number[] = [];
    let current: typeof host | null = null;
    installCrashHandlers(events, () => current, (code) => void exits.push(code));
    events.emit("unhandledRejection", new Error("early"));
    expect(exits).toEqual([1]); // no host yet
    current = host;
    events.emit("uncaughtException", new Error("late"));
    await host.done;
    const lines = readRecords(dd, id).filter((r) => r.k === "err").map((r) => (r as { line: string }).line);
    expect(lines).toContain("[host] unexpected error: late");
    expect(exits).toEqual([1]);
  });
});

describe("host exit rules", () => {
  test("rule 5: exits after the agent's exit record is written, and the core can read it from the file", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { argv: fakeAgentArgv("oneshot", "0"), first: { msg: "m", text: "t" } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", code: 0 });
  });

  test("rule 5: a stop command ends the agent and the host exits; the exit record shows the signal", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    const c = await connectAndHello(host, launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("s1", "stop");
    await waitUntil(() => c.acks().includes("s1"), 5000, "stop ack");
    await host.done;
    const last = readRecords(dd, id).at(-1);
    expect(last).toMatchObject({ k: "exit" });
    // Windows has no SIGTERM: Bun ends the agent with TerminateProcess, so the record carries an exit code and no signal.
    if (process.platform !== "win32") {
      expect((last as { signal: string | null; code: number | null }).signal === "SIGTERM" || (last as { code: number | null }).code === 143).toBe(true);
    }
    const agent = (readRecords(dd, id).find((r) => r.k === "launched") as { agent: { pid: number } }).agent;
    expect(() => process.kill(agent.pid, 0)).toThrow();
  });

  // POSIX only: a Windows process can't ignore the stop (TerminateProcess), so there is no wait and no SIGKILL to see.
  test.skipIf(process.platform === "win32")("rule 5: an agent that ignores SIGTERM is killed after the wait", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("stubborn") }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "out"), 10_000, "stubborn agent ready");
    await host.requestStop();
    await host.done;
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
  });

  test("rule 5: <id>.json gone (checked on a timer) ends the agent first, then the host exits", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep") }));
    const host = await startHost({ dataDir: dd, id, config: { ...FAST, stateCheckMs: 100 } });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    rmSync(hostPaths(dd, id).state);
    await host.done;
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit" });
  });

  test("S8: the launched record does not write <id>.json again when the core has deleted it, and the host then ends itself", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "oneshot", argv: fakeAgentArgv("sleep") }));
    const modes = {
      oneshot: async (ctx: Parameters<typeof HOST_MODES.oneshot & Function>[0]) => {
        rmSync(hostPaths(dd, id).state); // the core's forced end lands before the agent is launched
        return HOST_MODES.oneshot!(ctx);
      },
    };
    const host = await startHost({ dataDir: dd, id, config: { ...FAST, stateCheckMs: 100 }, modes });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 10_000, "launched");
    await host.done; // it saw the file gone and left; had `launched` re-created it, this would wait for good
    expect(existsSync(hostPaths(dd, id).state)).toBe(false);
  });

  test("rule 5: idle for idleMs with nothing busy exits; a busy mode keeps the host alive", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "oneshot", idleMs: 200 }));
    let busy = true;
    const modes = {
      oneshot: async (ctx: Parameters<typeof HOST_MODES.oneshot & Function>[0]) => {
        const base = await HOST_MODES.oneshot!(ctx);
        return { ...base, isBusy: () => busy };
      },
    };
    // an agent that waits for stdin (no `first`, stdin closed immediately would end it), so use the sleeping server argv
    const launchPath = hostPaths(dd, id).launch;
    rmSync(launchPath);
    writeLaunchFile(dd, makeLaunch(id, { mode: "oneshot", argv: fakeAgentArgv("sleep"), idleMs: 200 }));
    const host = await startHost({ dataDir: dd, id, config: FAST, modes });
    await new Promise((r) => setTimeout(r, 700));
    let exited = false;
    void host.done.then(() => {
      exited = true;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(exited).toBe(false); // busy for 700ms > idleMs 200
    busy = false;
    await waitUntil(() => exited, 10_000, "host to exit when idle");
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit" });
  });

  test("a stop with ifIdle is a no-op for a busy mode and ends an idle one; idleForRelease, when the mode has it, decides", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep"), idleMs: null }));
    let busy = true;
    let releasable = false;
    const modes = {
      server: async (ctx: Parameters<typeof HOST_MODES.server & Function>[0]) => {
        const base = await HOST_MODES.server!(ctx);
        return { ...base, isBusy: () => busy, idleForRelease: () => !busy && releasable };
      },
    };
    const host = await startHost({ dataDir: dd, id, config: FAST, modes });
    let exited = false;
    void host.done.then(() => {
      exited = true;
    });
    const c = await connectAndHello(host, makeLaunch(id).key);
    await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready");
    c.cmd("idle-1", "stop", { ifIdle: true });
    await waitUntil(() => c.acks().includes("idle-1"), 5000, "ack of the first stop");
    busy = false; // not busy, but the mode's own check (an ambient task, say) still keeps it
    c.cmd("idle-2", "stop", { ifIdle: true });
    await waitUntil(() => c.acks().includes("idle-2"), 5000, "ack of the second stop");
    await new Promise((r) => setTimeout(r, 300));
    expect(exited).toBe(false);
    releasable = true;
    c.cmd("idle-3", "stop", { ifIdle: true });
    await waitUntil(() => exited, 10_000, "host to end on a stop with ifIdle once idle");
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit" });
    c.close();
  });
});

describe("log files", () => {
  test("a torn last line is dropped on read, and a host log reader checks owner and mode", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { first: { msg: "m", text: "t" } }));
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const p = hostPaths(dd, id).log;
    const before = readHostLog(p);
    appendFileSync(p, '{"seq":99,"at":1,"k":"out","line":"half');
    const after = readHostLog(p);
    expect(after.torn).toBe(true);
    expect(after.records).toEqual(before.records);
    let n = 0;
    forEachHostRecord(p, () => (n += 1));
    expect(n).toBe(before.records.length);
  });
});

// The stop of a `oneshot` agent (T41): SIGINT to the agent's own process group, SIGTERM after `termWaitMs`,
// SIGKILL after another `termWaitMs`, the `exit` record written by the same path as for any exit.
describe.skipIf(process.platform === "win32")("oneshot stop: the agent's process group", () => {
  const STOP_WAIT_MS = 400;
  const STOP_CONFIG = { ...FAST, termWaitMs: STOP_WAIT_MS };

  /** An agent that records every signal it gets, with the time, to `<file>`, and ignores SIGINT and SIGTERM. */
  function writeStubbornScript(dir: string): string {
    const script = path.join(dir, "ignores-int-and-term.ts");
    writeFileSync(
      script,
      [
        'import { appendFileSync } from "node:fs";',
        "const file = process.argv[2]!;",
        'for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => appendFileSync(file, `${s} ${Date.now()}\\n`));',
        'console.log("ready");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    return script;
  }

  /** A parent that starts a child in the SAME group and ends only when the child has: each notes the SIGINT it got. */
  function writeGroupScripts(dir: string): { parent: string; markers: string; pidFile: string } {
    const markers = path.join(dir, "markers.txt");
    const pidFile = path.join(dir, "child.pid");
    const child = path.join(dir, "group-child.ts");
    writeFileSync(
      child,
      [
        'import { appendFileSync, writeFileSync } from "node:fs";',
        "writeFileSync(process.argv[3]!, String(process.pid));",
        'process.on("SIGINT", () => { appendFileSync(process.argv[2]!, "child-int\\n"); process.exit(0); });',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    const parent = path.join(dir, "group-parent.ts");
    writeFileSync(
      parent,
      [
        'import { appendFileSync } from "node:fs";',
        `const kid = Bun.spawn([process.execPath, ${JSON.stringify(child)}, ${JSON.stringify(markers)}, ${JSON.stringify(pidFile)}], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });`,
        'process.on("SIGINT", () => { appendFileSync(' + JSON.stringify(markers) + ', "parent-int\\n"); void kid.exited.then(() => process.exit(0)); });',
        'console.log("ready");',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
    );
    return { parent, markers, pidFile };
  }

  async function psPgid(pid: number): Promise<number> {
    const p = coreSpawn(["/bin/ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const text = await new Response(p.stdout as ReadableStream<Uint8Array>).text();
    await p.exited;
    return Number(text.trim());
  }

  test("the agent is the leader of its own process group, and a stop with SIGINT ends it with that signal", async () => {
    const dd = dataDir();
    const id = newId();
    writeLaunchFile(dd, makeLaunch(id, { argv: fakeAgentArgv("sleep") }));
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    const agent = (await waitUntil(() => readRecords(dd, id).find((r) => r.k === "launched"), 10_000, "launched")) as { agent: { pid: number } };
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "out"), 10_000, "agent ready");
    expect(await psPgid(agent.agent.pid)).toBe(agent.agent.pid); // its own group: a stop reaches all it started
    expect(await psPgid(agent.agent.pid)).not.toBe(await psPgid(process.pid));
    const t0 = Date.now();
    await host.requestStop();
    await host.done;
    expect(Date.now() - t0).toBeLessThan(STOP_WAIT_MS); // SIGINT ended it: no escalation was needed
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(pidAlive(agent.agent.pid)).toBe(false);
  });

  test("an agent that ignores SIGINT gets SIGTERM after termWaitMs and SIGKILL after another termWaitMs", async () => {
    const dd = dataDir();
    const id = newId();
    const log = path.join(dd, "signals.txt");
    const script = writeStubbornScript(dd);
    writeLaunchFile(dd, makeLaunch(id, { argv: [process.execPath, script, log] }));
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "out"), 10_000, "agent ready");
    const t0 = Date.now();
    await host.requestStop();
    await host.done;
    const total = Date.now() - t0;
    const got = readFileSync(log, "utf8").trim().split("\n").map((l) => {
      const [sig, at] = l.split(" ");
      return { sig, at: Number(at) };
    });
    expect(got.map((g) => g.sig)).toEqual(["SIGINT", "SIGTERM"]); // SIGKILL cannot be caught
    const gap = got[1]!.at - got[0]!.at;
    expect(gap).toBeGreaterThanOrEqual(STOP_WAIT_MS - 60);
    expect(gap).toBeLessThan(STOP_WAIT_MS * 3);
    expect(total).toBeGreaterThanOrEqual(2 * STOP_WAIT_MS - 60); // SIGKILL came after the second wait, not before
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", signal: "SIGKILL" });
  });

  test("SIGINT reaches a child of the agent that the agent itself never signals (a real process group)", async () => {
    const dd = dataDir();
    const id = newId();
    const { parent, markers, pidFile } = writeGroupScripts(dd);
    writeLaunchFile(dd, makeLaunch(id, { argv: [process.execPath, parent] }));
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "out"), 10_000, "agent ready");
    const childPid = Number(await waitUntil(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null), 10_000, "child pid"));
    expect(pidAlive(childPid)).toBe(true);
    await host.requestStop();
    await host.done;
    const seen = readFileSync(markers, "utf8").trim().split("\n").sort();
    expect(seen).toEqual(["child-int", "parent-int"]); // the child got SIGINT from the group signal, not from its parent
    expect(pidAlive(childPid)).toBe(false);
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", code: 0 });
  });

  test("what the agent leaves behind in its group is ended once the agent has gone", async () => {
    const dd = dataDir();
    const id = newId();
    const pidFile = path.join(dd, "straggler.pid");
    const straggler = path.join(dd, "straggler.ts");
    writeFileSync(
      straggler,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on("SIGINT", () => {});\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
    );
    const leader = path.join(dd, "leaves.ts");
    writeFileSync(
      leader,
      `Bun.spawn([process.execPath, ${JSON.stringify(straggler)}], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });\nprocess.on("SIGINT", () => process.exit(0));\nconsole.log("ready");\nsetInterval(() => {}, 1000);\n`,
    );
    writeLaunchFile(dd, makeLaunch(id, { argv: [process.execPath, leader] }));
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "out"), 10_000, "agent ready");
    const pid = Number(await waitUntil(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null), 10_000, "straggler pid"));
    expect(pidAlive(pid)).toBe(true);
    await host.requestStop();
    await host.done;
    await waitUntil(() => !pidAlive(pid), 5000, "the straggler to be gone");
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", code: 0 });
  });

  test("a stop for a lingering agent (leaderOnly) ends the agent's own process and leaves what it started running", async () => {
    const dd = dataDir();
    const id = newId();
    const pidFile = path.join(dd, "bg.pid");
    const bg = path.join(dd, "bg.ts");
    writeFileSync(bg, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on("SIGINT", () => {});\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`);
    const leader = path.join(dd, "lingers.ts");
    writeFileSync(leader, `Bun.spawn([process.execPath, ${JSON.stringify(bg)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });\nprocess.on("SIGINT", () => process.exit(0));\nconsole.log("ready");\nsetInterval(() => {}, 1000);\n`);
    const launch = makeLaunch(id, { argv: [process.execPath, leader] });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    let bgPid = 0;
    try {
      const c = await connectAndHello(host, launch.key);
      await c.waitRecord((r) => r.k === "out");
      bgPid = Number(await waitUntil(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null), 10_000, "the background process"));
      c.cmd("s1", "stop", { leaderOnly: true });
      await waitUntil(() => readRecords(dd, id).some((r) => r.k === "exit"), 10_000, "the agent's exit");
      await host.done;
      expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", signal: null, code: 0 }); // SIGINT to the process alone
      expect(pidAlive(bgPid)).toBe(true); // what it started stays: the host has left, and nothing of Agetor's ends it later
      c.close();
    } finally {
      if (bgPid > 1) {
        try {
          process.kill(bgPid, "SIGKILL"); // started by this test's agent: ended by the pid it recorded
        } catch {
          /* gone */
        }
      }
    }
  });

  test("a group seen empty after the agent left is never signalled by the stop that follows", async () => {
    const dd = dataDir();
    const log = openHostLog(path.join(dd, "direct-empty.log"));
    const ctx = {
      launch: makeLaunch(newId(), { argv: fakeAgentArgv("oneshot", "0") }),
      log,
      config: { ...DEFAULT_HOST_CONFIG, ...STOP_CONFIG },
      connected: () => false,
      onConnectionChange: () => {},
    };
    let probes = 0;
    const signalled: string[] = [];
    // The group has a member for two looks, then none: the host's own look after the exit finds it empty and remembers it.
    const groupExists = (): boolean => (probes += 1) <= 2;
    const agent = await startPipeAgent(ctx, {
      stdin: "ignore",
      ownGroup: true,
      groupSeams: { groupExists, signalGroup: (pid, sig) => (signalled.push(`${pid} ${sig}`), true) },
      onOut: () => {},
      onErr: () => {},
    });
    expect(agent).not.toBeNull();
    await agent!.exited;
    await waitUntil(() => probes >= 3, 10_000, "the host to see the group empty");
    const seen = probes;
    await agent!.stopGroup();
    expect(signalled).toEqual([]); // the stop's sweep did not signal a number that may be anyone's now
    expect(probes).toBe(seen); // and did not even look again
    log.close();
  });

  test("a stop command over the socket does the same, and an agent that already left is never signalled", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { argv: fakeAgentArgv("sleep") });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    const c = await connectAndHello(host, launch.key);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("s1", "stop");
    await waitUntil(() => c.acks().includes("s1"), 5000, "stop ack");
    await host.done;
    expect(readRecords(dd, id).at(-1)).toMatchObject({ k: "exit", signal: "SIGINT" });
    expect(readRecords(dd, id).filter((r) => r.k === "cmd").map((r) => (r as { type: string }).type)).toEqual(["stop"]);
    // a second stop, after the agent has gone, changes nothing and does not throw
    await host.requestStop();
    expect(readRecords(dd, id).filter((r) => r.k === "exit")).toHaveLength(1);
  });

  /** A leader that starts a straggler in its group (it ignores SIGINT and SIGTERM, and ends by itself after 6 s), then leaves by itself. */
  function writeLeavesByItself(dir: string): { leader: string; pidFile: string } {
    const pidFile = path.join(dir, "late-straggler.pid");
    const straggler = path.join(dir, "late-straggler.ts");
    writeFileSync(
      straggler,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.on("SIGINT", () => {});\nprocess.on("SIGTERM", () => {});\nsetTimeout(() => process.exit(0), 6000);\n`,
    );
    const leader = path.join(dir, "leaves-by-itself.ts");
    writeFileSync(
      leader,
      `Bun.spawn([process.execPath, ${JSON.stringify(straggler)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });\nconsole.log("ready");\nsetTimeout(() => process.exit(0), 700);\n`,
    );
    return { leader, pidFile };
  }

  test("an agent that left by itself and left a straggler behind: the stop that follows ends the straggler", async () => {
    const dd = dataDir();
    const id = newId();
    const { leader, pidFile } = writeLeavesByItself(dd);
    writeLaunchFile(dd, makeLaunch(id, { argv: [process.execPath, leader] }));
    const host = await startHost({ dataDir: dd, id, config: STOP_CONFIG });
    await waitUntil(() => readRecords(dd, id).find((r) => r.k === "exit"), 10_000, "the agent's own exit");
    const pid = Number(await waitUntil(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null), 10_000, "straggler pid"));
    expect(pidAlive(pid)).toBe(true); // the agent is gone and nothing has ended what it left
    await host.requestStop();
    await waitUntil(() => !pidAlive(pid), 4000, "the straggler to be gone"); // it would end by itself only after 6 s
    await host.done;
  });

  test("a stop that comes long after the agent left signals nothing: its group id may be anyone's by then", async () => {
    const dd = dataDir();
    const id = newId();
    const { leader, pidFile } = writeLeavesByItself(dd);
    let now = 1_000_000;
    const log = openHostLog(path.join(dd, "direct.log"));
    const ctx = {
      launch: makeLaunch(id, { argv: [process.execPath, leader] }),
      log,
      config: { ...DEFAULT_HOST_CONFIG, ...STOP_CONFIG },
      connected: () => false,
      onConnectionChange: () => {},
    };
    const agent = await startPipeAgent(ctx, { stdin: "ignore", ownGroup: true, groupSeams: { now: () => now }, onOut: () => {}, onErr: () => {} });
    expect(agent).not.toBeNull();
    await agent!.exited;
    const pid = Number(await waitUntil(() => (existsSync(pidFile) ? readFileSync(pidFile, "utf8") : null), 10_000, "straggler pid"));
    now += STRAGGLER_SWEEP_WINDOW_MS + 1;
    await agent!.stopGroup();
    await new Promise((r) => setTimeout(r, 600)); // a killed straggler is reaped a moment later
    expect(pidAlive(pid)).toBe(true); // not swept
    await waitUntil(() => !pidAlive(pid), 10_000, "the straggler to end by itself");
    log.close();
  }, 25_000);
});

afterAll(() => restoreDisclaimSwitch());
