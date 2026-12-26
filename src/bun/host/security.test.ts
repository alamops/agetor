// T84: the host's security refusals, each proved with the host's real code (a real host, a real socket, real files
// and real processes where the refusal needs them) and each asserting the positive signal the system waited for:
// the closed connection, the `fail` record, the typed result, the errno of the refused open, the control that does
// work beside the one that does not. A refusal is never "something failed".
//
//   (a) a wrong key is refused and nothing runs
//   (b) a replayed command id is acknowledged and never delivered twice
//   (c) a link planted for `.json`, `.log`, `.sock` or `.launch` (or `hosts/` itself) is never followed
//   (d) a state file that names someone else's pid is never trusted and the pid never signalled
//   (e) a secret (a pipeline step token, the key) is in no error line, log line, file, argv or environment dump
//   (f) the 0600 launch file is deleted after a launch, after a failed launch, and swept at boot when stale
//
// Plan: docs/plans/agent-host-claude-sdk.md §3.1 rules 2, 3, 8; §3.2; §3.5; §7.1; P18; T84.

import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { snapshotDisclaimSwitch } from "../test-disclaim-restore.ts";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rejectionMessage, rejectionOf } from "../rejection-test-util.ts";

// The hosts this file runs in-process set the process-wide disclaim switch.
const restoreDisclaimSwitch = snapshotDisclaimSwitch();

const { rmTestRoot, snapshotTestEnv } = await import("../test-data-dir.ts");
const PINNED_ENV = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "AGETOR_API_TOKEN", "AGETOR_LAUNCHED_BY", "AGETOR_LOGIN_ITEM_LABEL"] as const;
const restoreEnv = snapshotTestEnv(PINNED_ENV);
const ROOT = mkdtempSync(path.join(tmpdir(), "sec-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { childEnv, coreSpawn } = await import("../core-spawn.ts");
const { HostCommandNotFoundError, HostLaunchRefusedError, launchHost, writeLaunchFile: writeLaunchFileExclusive } = await import("./launcher.ts");
const { HOST_MODES, parseLaunch, startHost } = await import("./main.ts");
const { openHostLog, readHostLog } = await import("./log.ts");
const { ensureHostsDir, ensureSocketDir, hostPaths, socketPathFor } = await import("./paths.ts");
const { endVerified, readProcIdRetry, systemProcessTable } = await import("./process-tree.ts");
const { cleanupHostFiles, endLeftovers, hostLiveness, listHosts, probeHost, readHostState, stopHost } = await import("./registry.ts");
const { TestClient, fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readRecords, readState, sleeperArgv, waitUntil, writeLaunchFile } = await import("./host-test-util.ts");
type HostLaunch = import("./protocol.ts").HostLaunch;
type HostState = import("./protocol.ts").HostState;
type LaunchHostOptions = import("./launcher.ts").LaunchHostOptions;
type ProcId = import("./protocol.ts").ProcId;
type RunningHost = Awaited<ReturnType<typeof startHost>>;

const POSIX = process.platform !== "win32"; // Windows reports no owner or mode bits (F24), and has no symlink rights by default

const dirs: string[] = [];
const pids: number[] = []; // processes this file started; ended in afterAll by the pid recorded at spawn, never by name
const hosts: RunningHost[] = [];
afterAll(async () => {
  for (const h of hosts) {
    try {
      await h.requestStop();
      await h.done;
    } catch {
      /* ending */
    }
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

const FAST = { stateCheckMs: 60_000, idlePollMs: 20, termWaitMs: 300, stdinCloseGraceMs: 300, pipeDrainMs: 300, exitFlushMs: 300, handshakeMs: 2_000 };
const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const T0 = "2026-01-01T00:00:00Z";

// Recognisable fake secrets. Nothing here is a real credential.
const FAKE_STEP_TOKEN = "sec-fake-step-token-7f3a9c1e5b2d4a60";
const FAKE_MASTER_TOKEN = "sec-fake-master-token-0c8e2d6a9b1f4357";
const WRONG_KEY = `wrong-${"w".repeat(40)}`;

function dataDir(prefix = "sec-"): string {
  const d = makeDataDir(prefix);
  dirs.push(d);
  return d;
}

function secretKey(): string {
  return `sec-key-${crypto.randomUUID().replaceAll("-", "")}`;
}

/** A host of acp mode over the fake agent, in process (the real socket, the real log, the real files). */
async function acpHost(over: Partial<HostLaunch> = {}, cfg: Record<string, unknown> = {}) {
  const dd = dataDir();
  const id = newId();
  const launch = makeLaunch(id, { mode: "acp", argv: fakeAgentArgv("acp"), key: secretKey(), acp: { autoReply: { kind: "none" }, redact: [] }, ...over });
  writeLaunchFile(dd, launch);
  const host = await startHost({ dataDir: dd, id, config: { ...FAST, ...cfg } });
  hosts.push(host);
  return { dd, id, launch, host };
}

async function stopped(host: RunningHost): Promise<void> {
  await host.requestStop();
  await host.done;
}

/** A process that is not ours to touch as far as the host code is concerned: started here, ended here, by pid. */
async function bystander(argv: string[] = sleeperArgv(300)): Promise<{ pid: number; id: ProcId }> {
  const p = coreSpawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv({}) });
  pids.push(p.pid);
  // Right after the spawn the table can show the forked child as "(sh)", before its exec: wait for the real command line.
  let id: ProcId | null = null;
  for (let i = 0; i < 100 && id === null; i += 1) {
    const got = await readProcIdRetry(p.pid, undefined, 5, 20);
    if (got !== null && got !== "lookup-failed" && got.cmd !== "" && !got.cmd.startsWith("(")) id = got;
    else await new Promise((r) => setTimeout(r, 30));
  }
  if (id === null) throw new Error("could not read the bystander's identity");
  return { pid: p.pid, id };
}

function writeState(dd: string, id: string, over: Partial<HostState> = {}, mode = 0o600): HostState {
  const state: HostState = {
    v: 1,
    id,
    key: secretKey(),
    mode: "oneshot",
    endpoint: `unix:${path.join(dd, "hosts", `${id}.sock`)}`, // nothing listens there
    taskId: "task-sec",
    runId: "run-sec",
    host: { pid: 4242, start: T0, cmd: `bun main.ts --data-dir ${dd} --id ${id}` },
    agent: null,
    driver: { v: 1 },
    ...over,
  };
  const file = hostPaths(dd, id).state;
  writeFileSync(file, JSON.stringify(state), { mode });
  chmodSync(file, mode);
  return state;
}

function age(file: string, secondsAgo: number): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(file, t, t);
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) out.push(...filesUnder(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

/** Every regular file under `dir` that holds `needle`. A host at work puts a new state file in place of its old one: then it is looked at again. */
function filesHolding(dir: string, needle: string): string[] {
  for (let tries = 0; ; tries++) {
    try {
      return filesUnder(dir).filter((f) => readFileSync(f).includes(needle));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || tries === 20) throw e;
    }
  }
}

// =====================================================================================================================
// (a) a wrong key
// =====================================================================================================================

describe("(a) a command with the wrong key is refused and nothing runs", () => {
  const initialize = (id: number): string => JSON.stringify({ jsonrpc: "2.0", id, method: "initialize" });

  for (const transport of POSIX ? (["unix", "tcp"] as const) : (["tcp"] as const)) {
    test(
      `over ${transport}: a hello with a wrong, truncated, extended, empty or non-string key is closed with nothing said, and the command behind it never reaches the agent`,
      async () => {
        const { dd, id, launch, host } = await acpHost({}, { transport });
        const attempts: Array<[string, unknown]> = [
          ["a wrong key", WRONG_KEY],
          ["the key cut short", launch.key.slice(0, -1)],
          ["the key with one more character", `${launch.key}x`],
          ["an empty key", ""],
          ["a number for a key", 12345],
          ["a null key", null],
        ];
        for (const [what, key] of attempts) {
          const bad = await TestClient.connect(host.endpoint!);
          // hello and command in one write: the command must not be read once the hello is refused
          bad.sendRaw(
            `${JSON.stringify({ t: "hello", v: 1, key, afterSeq: 0 })}\n${JSON.stringify({ t: "cmd", id: `smuggled-${what}`, type: "stdin-line", line: initialize(111) })}\n`,
          );
          await waitUntil(() => bad.closed, 5000, `${what} to be closed`);
          expect(bad.messages, `${what}: the host said something to a connection that never proved the key`).toEqual([]);
        }
        // a hello with no key field at all
        const noKey = await TestClient.connect(host.endpoint!);
        noKey.sendRaw(`${JSON.stringify({ t: "hello", v: 1, afterSeq: 0 })}\n`);
        await waitUntil(() => noKey.closed, 5000, "a hello with no key to be closed");
        expect(noKey.messages).toEqual([]);

        // positive control: the same host, the right key, the same kind of command, runs
        const good = await TestClient.connect(host.endpoint!);
        good.hello(launch.key, 0);
        await good.waitRecord((r) => r.k === "launched");
        expect(good.messages[0]).toMatchObject({ t: "ready" });
        good.cmd("control-ok", "stdin-line", { line: initialize(222) });
        await waitUntil(() => good.acks().includes("control-ok"), 5000, "the control's ack");
        await good.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"id":222'), 15_000, "the agent's answer to the control");

        const recs = readRecords(dd, id);
        // only the control was ever recorded as a command, and only it was sent to the agent
        expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { id: string }).id)).toEqual(["control-ok"]);
        expect(recs.some((r) => r.k === "sent" && (r as { rpc?: number }).rpc === 111)).toBe(false);
        expect(recs.some((r) => r.k === "out" && (r as { line: string }).line.includes('"id":111'))).toBe(false);
        // and the refusal wrote no line that names a key
        expect(readFileSync(hostPaths(dd, id).log).includes(launch.key)).toBe(false);
        expect(readFileSync(hostPaths(dd, id).log).includes(WRONG_KEY)).toBe(false);
        good.close();
        await stopped(host);
      },
      60_000,
    );
  }

  test("a command with no hello at all is closed too, and the core's own check agrees: a probe with the wrong key says no, the right key says yes", async () => {
    const { dd, id, launch, host } = await acpHost();
    const noHello = await TestClient.connect(host.endpoint!);
    noHello.cmd("no-hello", "stdin-line", { line: initialize(333) });
    await waitUntil(() => noHello.closed, 5000, "a command before any hello to be closed");
    expect(noHello.messages).toEqual([]);

    const { parseEndpoint } = await import("./protocol.ts");
    const ep = parseEndpoint(host.endpoint)!;
    expect(await probeHost(ep, WRONG_KEY, 3000)).toBe(false);
    expect(await probeHost(ep, launch.key, 3000)).toBe(true); // positive control: the probe can say yes

    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "launched"), 15_000, "launched");
    expect(readRecords(dd, id).some((r) => r.k === "cmd")).toBe(false);

    // §3.2: a state file with a wrong key aims at this live host, but the host does not accept it: not "connected"
    const forgedId = newId();
    const by = await bystander();
    writeState(dd, forgedId, { key: WRONG_KEY, endpoint: host.endpoint!, host: { ...by.id, start: T0 } });
    const forged = await hostLiveness(dd, forgedId, { probeTimeoutMs: 3000 });
    expect(forged).toMatchObject({ kind: "dead", reason: "process-gone" }); // not "connected": the key was refused
    // the same forged file with the key the host accepts reads as alive: the check above can say "connected"
    writeState(dd, forgedId, { key: launch.key, endpoint: host.endpoint!, host: { ...by.id, start: T0 } });
    expect(await hostLiveness(dd, forgedId, { probeTimeoutMs: 3000 })).toMatchObject({ kind: "alive", reason: "connected" });
    await stopped(host);
  }, 60_000);
});

// =====================================================================================================================
// (b) a replayed command id
// =====================================================================================================================

describe("(b) a replayed command id is acknowledged and never delivered twice", () => {
  test("the same id again, with a different body, on the same connection and on a newer one: acked each time, recorded once, sent to the agent once", async () => {
    const { dd, id, launch, host } = await acpHost();
    const first = await TestClient.connect(host.endpoint!);
    first.hello(launch.key, 0);
    await first.waitRecord((r) => r.k === "launched");
    const line = (n: number) => JSON.stringify({ jsonrpc: "2.0", id: n, method: "initialize" });
    first.cmd("replayed", "stdin-line", { line: line(7), msg: "q1" });
    await waitUntil(() => first.acks().includes("replayed"), 5000, "the first ack");
    await first.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"id":7'), 15_000, "the delivery");

    // the same id on the same connection, carrying another line: acked, not delivered
    first.cmd("replayed", "stdin-line", { line: line(8) });
    await waitUntil(() => first.acks().filter((a) => a === "replayed").length === 2, 5000, "the second ack");

    // a core that reconnected (the newest valid connection replaces the older one) sends it again: same answer
    const second = await TestClient.connect(host.endpoint!);
    second.hello(launch.key, 0);
    await second.waitRecord((r) => r.k === "launched");
    second.cmd("replayed", "stdin-line", { line: line(9) });
    await waitUntil(() => second.acks().includes("replayed"), 5000, "the ack on the newer connection");
    // an id nobody has sent runs: the replay checks above are not just a host that stopped listening
    second.cmd("fresh", "stdin-line", { line: line(10) });
    await waitUntil(() => second.acks().includes("fresh"), 5000, "the fresh id's ack");
    await second.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"id":10'), 15_000, "the fresh delivery");

    const recs = readRecords(dd, id);
    expect(recs.filter((r) => r.k === "cmd" && (r as { id: string }).id === "replayed")).toHaveLength(1);
    expect(recs.filter((r) => r.k === "sent").map((r) => (r as { rpc?: number }).rpc)).toEqual([7, 10]);
    expect(recs.some((r) => r.k === "out" && /"id":(8|9)\b/.test((r as { line: string }).line))).toBe(false);
    second.close();
    await stopped(host);
  }, 60_000);

  test("the first prompt's id is seen from the start: sending it again is acked and the mode never runs it", async () => {
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep"), key: secretKey(), first: { msg: "first-sec", text: "hello" } });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    hosts.push(host);
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("first-sec", "prompt", { msg: "first-sec", text: "again" });
    await waitUntil(() => c.acks().includes("first-sec"), 5000, "the replay's ack");
    // a fresh id is logged and acked, which also gives the log time to show a second record if the first had run
    c.cmd("sec-after", "stdin-line", { line: "x" });
    await waitUntil(() => c.acks().includes("sec-after"), 5000, "the fresh ack");
    const recs = readRecords(dd, id);
    expect(recs.filter((r) => r.k === "cmd").map((r) => (r as { id: string }).id)).toEqual(["first-sec", "sec-after"]);
    // a server host records each command it is handed and ignores: only the fresh one reached it, the replayed prompt did not
    await waitUntil(() => readRecords(dd, id).some((r) => r.k === "err"), 5000, "the mode's note on the fresh command");
    expect(readRecords(dd, id).filter((r) => r.k === "err").map((r) => (r as { line: string }).line)).toEqual(["[host] server mode ignores the command stdin-line"]);
    c.close();
    await stopped(host);
  }, 60_000);

  test("an id that is too long or missing is answered with an error naming the check, and is neither recorded nor acked", async () => {
    const { dd, id, launch, host } = await acpHost();
    const c = await TestClient.connect(host.endpoint!);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("x".repeat(257), "stdin-line", { line: "x" });
    c.send({ t: "cmd", type: "stop" });
    await waitUntil(() => c.messages.filter((m) => m.t === "error").length === 2, 5000, "two errors");
    expect(c.messages.filter((m) => m.t === "error").map((m) => m.message)).toEqual(["cmd needs a string id", "cmd needs a string id"]);
    expect(c.acks()).toEqual([]);
    expect(readRecords(dd, id).some((r) => r.k === "cmd")).toBe(false);
    c.close();
    await stopped(host);
  }, 60_000);
});

// =====================================================================================================================
// (c) planted links in hosts/
// =====================================================================================================================

describe.skipIf(!POSIX)("(c) a link planted in hosts/ is never followed", () => {
  function victimIn(dd: string, name = "victim.txt", text = "precious", mode = 0o644): string {
    const file = path.join(dd, name);
    writeFileSync(file, text, { mode });
    chmodSync(file, mode);
    return file;
  }

  describe(".launch", () => {
    test("the host refuses a link at the launch file with a `fail` record that names the open's own errno, removes the link and leaves its target alone", async () => {
      const dd = dataDir();
      const id = newId();
      const planted = makeLaunch(id, { env: { TARGET_ONLY_SECRET: FAKE_STEP_TOKEN } });
      const victim = victimIn(dd, "target-launch.json", JSON.stringify(planted), 0o600);
      symlinkSync(victim, hostPaths(dd, id).launch);
      const host = await startHost({ dataDir: dd, id, config: FAST });
      expect(host.endpoint).toBeNull();
      await host.done;
      const recs = readRecords(dd, id);
      expect(recs.map((r) => r.k)).toEqual(["fail"]);
      expect((recs[0] as { message: string }).message).toMatch(/could not read the launch file: .*ELOOP/);
      expect(existsSync(hostPaths(dd, id).launch)).toBe(false); // the link is gone (unlinking never follows it)
      expect(readFileSync(victim, "utf8")).toBe(JSON.stringify(planted)); // the target was neither read into the log nor deleted
      expect(filesHolding(path.join(dd, "hosts"), FAKE_STEP_TOKEN)).toEqual([]);
    });

    test("the launcher's writer creates the file exclusively and without following: a link or a file already at the name is EEXIST, nothing is written through it", async () => {
      const dd = dataDir();
      const victim = victimIn(dd);
      const idLink = newId();
      const link = hostPaths(dd, idLink).launch;
      symlinkSync(victim, link);
      expect(await rejectionOf(writeLaunchFileExclusive(link, makeLaunch(idLink, { env: { SECRET: FAKE_STEP_TOKEN } })))).toMatchObject({ code: "EEXIST" });
      expect(readFileSync(victim, "utf8")).toBe("precious");
      expect(lstatSync(link).isSymbolicLink()).toBe(true); // left as found

      // a dangling link must not make the launcher create its target
      const idDangling = newId();
      const outside = path.join(dd, "created-through-link.txt");
      symlinkSync(outside, hostPaths(dd, idDangling).launch);
      expect(await rejectionOf(writeLaunchFileExclusive(hostPaths(dd, idDangling).launch, makeLaunch(idDangling)))).toMatchObject({ code: "EEXIST" });
      expect(existsSync(outside)).toBe(false);

      // a file somebody pre-created with loose permissions is not reused for the secret handoff
      const idFile = newId();
      const pre = hostPaths(dd, idFile).launch;
      writeFileSync(pre, "mine", { mode: 0o666 });
      chmodSync(pre, 0o666);
      expect(await rejectionOf(writeLaunchFileExclusive(pre, makeLaunch(idFile, { env: { SECRET: FAKE_STEP_TOKEN } })))).toMatchObject({ code: "EEXIST" });
      expect(readFileSync(pre, "utf8")).toBe("mine");
      expect(statSync(pre).mode & 0o777).toBe(0o666);
      // positive control: a free name is written, 0600
      const idFree = newId();
      await writeLaunchFileExclusive(hostPaths(dd, idFree).launch, makeLaunch(idFree));
      expect(statSync(hostPaths(dd, idFree).launch).mode & 0o777).toBe(0o600);
    });

    test("the `hosts` folder itself as a link: launchHost refuses it by name before it writes anything, and listHosts lists nothing through it", async () => {
      const dd = mkdtempSync(path.join(tmpdir(), "sec-hl-"));
      dirs.push(dd);
      const elsewhere = mkdtempSync(path.join(tmpdir(), "sec-he-"));
      dirs.push(elsewhere);
      const hid = newId();
      writeFileSync(path.join(elsewhere, `${hid}.log`), "x", { mode: 0o600 });
      symlinkSync(elsewhere, path.join(dd, "hosts"));
      const calls: unknown[] = [];
      const spawn = ((...a: unknown[]) => {
        calls.push(a);
        throw new Error("must not spawn");
      }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
      expect(await rejectionMessage(launchHost(baseOptions(dd, { spawn, taskId: "sec-hosts-link" })))).toContain("the hosts folder is not a real directory");
      expect(calls).toHaveLength(0);
      expect(readdirSync(elsewhere)).toEqual([`${hid}.log`]); // nothing was written through the link
      expect(await listHosts(dd)).toEqual([]);
    });
  });

  describe(".json", () => {
    test("a link where the state file should be is `unreadable: ELOOP`, even when its target is a perfect state file for a live process; liveness ignores it", async () => {
      const dd = dataDir();
      const id = newId();
      const by = await bystander();
      const real = path.join(dd, "elsewhere.json");
      const state = writeState(dd, id, { host: by.id });
      renameLike(hostPaths(dd, id).state, real);
      symlinkSync(real, hostPaths(dd, id).state);
      expect(readHostState(dd, id)).toEqual({ kind: "unreadable", reason: "ELOOP" });
      // the process it names matches exactly, and is not looked at: the no-`.json` row decides, and nothing holds the id
      const live = await hostLiveness(dd, id, { connectFailed: true, startingGraceMs: 0 });
      expect(live).toMatchObject({ kind: "dead", reason: "no-process", taskId: null });
      // a stop does not signal the process the linked file names
      expect(await stopHost(dd, id, { force: true })).toEqual({ kind: "not-running" });
      expect(pidAlive(by.pid)).toBe(true);
      expect(readFileSync(real, "utf8")).toContain(state.key); // the target is as it was
      expect((await listHosts(dd)).find((h) => h.id === id)?.hasState ?? false).toBe(false); // listed as no state file
    });

    test("a host that starts over a planted link replaces the link by rename and writes nothing through it", async () => {
      const dd = dataDir();
      const id = newId();
      const victim = victimIn(dd);
      symlinkSync(victim, hostPaths(dd, id).state);
      writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep"), key: secretKey() }));
      const host = await startHost({ dataDir: dd, id, config: FAST });
      hosts.push(host);
      expect(readFileSync(victim, "utf8")).toBe("precious");
      expect(statSync(victim).mode & 0o777).toBe(0o644);
      const st = lstatSync(hostPaths(dd, id).state);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.mode & 0o777).toBe(0o600);
      expect(readState(dd, id).id).toBe(id);
      await stopped(host);
      expect(readFileSync(victim, "utf8")).toBe("precious");
    });
  });

  describe(".log", () => {
    test("the host never opens a log through a link: it fails with ELOOP and the target gets no record", async () => {
      const dd = dataDir();
      const id = newId();
      const victim = victimIn(dd, "log-target.txt", "keep");
      symlinkSync(victim, hostPaths(dd, id).log);
      writeLaunchFile(dd, makeLaunch(id, { env: { SECRET: FAKE_STEP_TOKEN } }));
      expect(await rejectionOf(startHost({ dataDir: dd, id, config: FAST }))).toMatchObject({ code: "ELOOP" });
      expect(readFileSync(victim, "utf8")).toBe("keep");
      expect(() => openHostLog(hostPaths(dd, id).log)).toThrow(/ELOOP|symbolic/i);

      // a dangling link: opening the log with O_CREAT must not create what the link points at
      const id2 = newId();
      const outside = path.join(dd, "created-by-log.txt");
      symlinkSync(outside, hostPaths(dd, id2).log);
      writeLaunchFile(dd, makeLaunch(id2));
      expect(await rejectionOf(startHost({ dataDir: dd, id: id2, config: FAST }))).toMatchObject({ code: "ELOOP" });
      expect(existsSync(outside)).toBe(false);
    });

    test("the core never reads a log through a link: the reader throws ELOOP, and launchHost does not take a `launched` record from it", async () => {
      const dd = dataDir();
      const forged = path.join(dd, "forged.log");
      const fl = openHostLog(forged);
      fl.append({ k: "starting" });
      fl.append({ k: "launched", agent: { pid: 31_000, start: T0, cmd: "agent" } });
      fl.close();
      const spawned: string[] = [];
      let exit!: (n: number) => void;
      const exited = new Promise<number>((r) => {
        exit = r;
      });
      const spawn = ((argv: string[]) => {
        const hid = argv[argv.indexOf("--id") + 1]!;
        spawned.push(hid);
        symlinkSync(forged, hostPaths(dd, hid).log); // the planted link, there before the host could write its own log
        exit(1);
        return { pid: 2_147_000_001, unref() {}, exited };
      }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
      const r = await launchHost(baseOptions(dd, { spawn, taskId: "sec-log-link" }));
      expect(r).toMatchObject({ outcome: "failed", message: "the agent host exited with code 1 before it started the agent" });
      expect(() => readHostLog(hostPaths(dd, spawned[0]!).log)).toThrow(/ELOOP|symbolic/i);
      expect(existsSync(hostPaths(dd, spawned[0]!).launch)).toBe(false);
    });
  });

  describe(".sock", () => {
    test("a link where the socket goes is removed, never followed: the host listens at the path, and the target (existing or not) is untouched", async () => {
      for (const kind of ["existing", "dangling"] as const) {
        const dd = dataDir();
        const id = newId();
        const sockPath = socketPathFor(dd, id, process.getuid!());
        ensureSocketDir(dd, sockPath, process.getuid!());
        const target = kind === "existing" ? victimIn(dd) : path.join(dd, "never-created.txt");
        symlinkSync(target, sockPath);
        writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("sleep"), key: secretKey() }));
        const host = await startHost({ dataDir: dd, id, config: FAST });
        hosts.push(host);
        expect(host.endpoint, kind).toBe(`unix:${sockPath}`);
        const st = lstatSync(sockPath);
        expect(st.isSocket(), `${kind}: the path is now the host's own socket`).toBe(true);
        expect(st.mode & 0o777).toBe(0o600);
        if (kind === "existing") {
          expect(readFileSync(target, "utf8")).toBe("precious");
          expect(statSync(target).mode & 0o777).toBe(0o644); // chmod 0600 went to the socket, not to the link's target
        } else {
          expect(existsSync(target)).toBe(false); // binding did not create what the link pointed at
        }
        const c = await TestClient.connect(host.endpoint!);
        c.hello(readState(dd, id).key, 0);
        await waitUntil(() => c.messages.some((m) => m.t === "ready"), 5000, "ready on the replaced path");
        c.close();
        await stopped(host);
      }
    });

    test("the fallback socket folder is refused when it is a link or has another mode, and the host says so in its `fail` record", async () => {
      const base = mkdtempSync(path.join(tmpdir(), "sec-fb-"));
      dirs.push(base);
      const deep = path.join(base, "x".repeat(60), "y".repeat(40));
      mkdirSync(deep, { recursive: true });
      ensureHostsDir(deep);
      const uid = process.getuid!();

      // a link planted at /tmp/agetor-<uid>
      const tmpLink = mkdtempSync(path.join(tmpdir(), "sec-tl-"));
      dirs.push(tmpLink);
      const attackerDir = mkdtempSync(path.join(tmpdir(), "sec-ad-"));
      dirs.push(attackerDir);
      symlinkSync(attackerDir, path.join(tmpLink, `agetor-${uid}`));
      const id1 = newId();
      writeLaunchFile(deep, makeLaunch(id1, { mode: "server", argv: fakeAgentArgv("sleep") }));
      const h1 = await startHost({ dataDir: deep, id: id1, config: { ...FAST, tmpBase: tmpLink } });
      expect(h1.endpoint).toBeNull();
      await h1.done;
      expect((readRecords(deep, id1)[0] as { message: string }).message).toMatch(/could not start the host: .*is not a real directory/);
      expect(readdirSync(attackerDir)).toEqual([]); // no socket in the attacker's folder

      // a real folder that is ours but open to others: refused, not repaired
      const tmpMode = mkdtempSync(path.join(tmpdir(), "sec-tm-"));
      dirs.push(tmpMode);
      mkdirSync(path.join(tmpMode, `agetor-${uid}`), { mode: 0o755 });
      chmodSync(path.join(tmpMode, `agetor-${uid}`), 0o755);
      const id2 = newId();
      writeLaunchFile(deep, makeLaunch(id2, { mode: "server", argv: fakeAgentArgv("sleep") }));
      const h2 = await startHost({ dataDir: deep, id: id2, config: { ...FAST, tmpBase: tmpMode } });
      expect(h2.endpoint).toBeNull();
      await h2.done;
      expect((readRecords(deep, id2)[0] as { message: string }).message).toMatch(/has mode 755, not 700/);
      expect(statSync(path.join(tmpMode, `agetor-${uid}`)).mode & 0o777).toBe(0o755); // not repaired: someone else made it
    });
  });
});

/** Move a file (a rename keeps its mode and owner). */
function renameLike(from: string, to: string): void {
  writeFileSync(to, readFileSync(from), { mode: 0o600 });
  rmSync(from);
}

// =====================================================================================================================
// (d) a state file that names someone else's pid
// =====================================================================================================================

describe.skipIf(!POSIX)("(d) a state file that names someone else's pid is never trusted and the pid never signalled", () => {
  test("pid right, start time wrong: the host is dead for liveness, a forced stop signals nothing, a launch for its task goes ahead, and the bystander lives", async () => {
    const dd = dataDir();
    const by = await bystander();
    const id = newId();
    // the state names the bystander as both the host and the agent, with a start time that is not its own
    writeState(dd, id, { host: { ...by.id, start: T0 }, agent: { ...by.id, start: T0 }, taskId: "sec-task-d1" });
    expect(await hostLiveness(dd, id, { connectFailed: true })).toMatchObject({ kind: "dead", reason: "process-gone", taskId: "sec-task-d1" });
    expect(await stopHost(dd, id, { force: true })).toEqual({ kind: "not-running" });
    expect(pidAlive(by.pid)).toBe(true);

    // a launch for the same task ends the "leftovers" of that dead host (§3.5): the agent's identity does not match, so nothing is signalled
    writeState(dd, id, { host: { ...by.id, start: T0 }, agent: { ...by.id, start: T0 }, taskId: "sec-task-d1" });
    const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "starting" }, { k: "launched", agent: by.id }]));
    const r = await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "sec-task-d1" }));
    expect(r.outcome).toBe("launched");
    expect(pidAlive(by.pid)).toBe(true);
  }, 60_000);

  test("pid and start time right, command line different: not our process (`process-differs`); waiting for it to go signals nothing and ends as `still-there`", async () => {
    const dd = dataDir();
    const by = await bystander();
    const id = newId();
    writeState(dd, id, { host: { ...by.id, cmd: `bun main.ts --id ${id}` }, agent: { ...by.id, cmd: "claude --not-this" } });
    expect(await hostLiveness(dd, id, { connectFailed: true })).toMatchObject({ kind: "dead", reason: "process-differs" });
    expect(await stopHost(dd, id, { force: true })).toEqual({ kind: "not-running" });
    expect(pidAlive(by.pid)).toBe(true);

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = await endLeftovers({ ...by.id, cmd: "claude --not-this" }, { unverifiedWaitMs: 400, pollMs: 20 });
      expect(r).toEqual({ kind: "still-there", reason: "cmd-differs" });
      expect(pidAlive(by.pid)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    // the wrong start time of the agent: the pid is "another process", so there is nothing to wait for or signal
    expect(await endLeftovers({ ...by.id, start: T0 })).toEqual({ kind: "gone" });
    expect(pidAlive(by.pid)).toBe(true);
  }, 60_000);

  test("positive control: all three checks matching ends the process, so the lines above can tell a signal from none", async () => {
    const by = await bystander();
    const r = await endVerified(by.id, { termWaitMs: 2000, pollMs: 20 });
    expect(r).toMatchObject({ kind: "ended" });
    await waitUntil(() => !pidAlive(by.pid), 10_000, "the verified process to be gone");
  }, 30_000);

  test("pid 1, pid 0, a negative pid, a fraction and this very process are refused as `unsafe-pid` and nothing is signalled", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const pid of [1, 0, -5, 3.5, process.pid]) {
        expect(await endLeftovers({ pid, start: T0, cmd: "x" }), `pid ${pid}`).toEqual({ kind: "refused", reason: "unsafe-pid" });
      }
    } finally {
      warn.mockRestore();
    }
    expect(pidAlive(process.pid)).toBe(true);
    // and a state naming this process (or pid 1) as the host is not stopped through
    const dd = dataDir();
    const id = newId();
    writeState(dd, id, { host: { pid: process.pid, start: T0, cmd: "x" }, agent: { pid: 1, start: T0, cmd: "launchd" } });
    expect(await stopHost(dd, id, { force: true })).toEqual({ kind: "not-running" });
    expect(pidAlive(process.pid)).toBe(true);
  });

  test("a state file that others can read or that names another host is not read at all: its pid is not looked at", async () => {
    const dd = dataDir();
    const by = await bystander();
    const idLoose = newId();
    writeState(dd, idLoose, { host: by.id }, 0o644);
    expect(readHostState(dd, idLoose)).toEqual({ kind: "unreadable", reason: "mode" });
    const live = await hostLiveness(dd, idLoose, { connectFailed: true, startingGraceMs: 0 });
    expect(live.reason).not.toBe("process-matches"); // the matching, live process was never consulted
    expect(live).toMatchObject({ kind: "dead", reason: "no-process" });
    // a forced stop has no state to ask through and no process it may signal: it reports `starting` and signals nothing
    expect(await stopHost(dd, idLoose, { force: true })).toEqual({ kind: "starting" });
    expect(pidAlive(by.pid)).toBe(true);

    const idWrong = newId();
    const other = newId();
    writeState(dd, idWrong, { id: other, host: by.id });
    expect(readHostState(dd, idWrong)).toEqual({ kind: "unreadable", reason: "wrong-id" });
    expect(pidAlive(by.pid)).toBe(true);
  }, 60_000);

  test("a state file with a pid that is not a positive integer is not a state file", () => {
    const dd = dataDir();
    for (const [i, pid] of [0, -4, 2.5, "123", null].entries()) {
      const id = newId();
      writeState(dd, id, { host: { pid: pid as number, start: T0, cmd: "x" } });
      expect(readHostState(dd, id), `case ${i}`).toEqual({ kind: "unreadable", reason: "host-id" });
    }
  });
});

// =====================================================================================================================
// (e) secrets in no error line, log line, file, argv or environment dump
// =====================================================================================================================

function baseOptions(dd: string, over: Partial<LaunchHostOptions> = {}): LaunchHostOptions {
  return {
    dataDir: dd,
    mode: "server",
    taskId: "task-sec",
    runId: "run-sec",
    argv: fakeAgentArgv("sleep"),
    cwd: dd,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    driver: { v: 1 },
    idleMs: null,
    hostEnv: { ...FAST_ENV, AGETOR_HOST_TMP_BASE: dd },
    ...over,
  };
}

interface SpawnCall {
  argv: string[];
  opts: Record<string, unknown>;
  launchText: string | null;
  launchMode: number | null;
  dirMode: number | null;
  id: string;
}

/** A spawn that starts nothing: it notes what the launcher did and lets the test script the host's log. */
function spy(dd: string, script: (call: SpawnCall) => void | Promise<void> = () => {}, exit?: Promise<number>) {
  const calls: SpawnCall[] = [];
  const fn = ((argv: string[], opts: Record<string, unknown>) => {
    const id = argv[argv.indexOf("--id") + 1]!;
    const p = hostPaths(dd, id);
    let launchText: string | null = null;
    let launchMode: number | null = null;
    try {
      launchText = readFileSync(p.launch, "utf8");
      launchMode = statSync(p.launch).mode & 0o777;
    } catch {
      /* no launch file */
    }
    const call: SpawnCall = { argv, opts, launchText, launchMode, dirMode: statSync(p.dir).mode & 0o777, id };
    calls.push(call);
    void Promise.resolve(script(call));
    return { pid: 2_147_000_000 + calls.length, unref() {}, exited: exit ?? new Promise<number>(() => {}) };
  }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
  return { fn, calls };
}

function writeRecords(dd: string, id: string, recs: Array<Record<string, unknown>>): void {
  const log = openHostLog(hostPaths(dd, id).log);
  try {
    for (const r of recs) log.append(r as never);
  } finally {
    log.close();
  }
}

/** The environment of a running process as the operating system reports it (the dump an attacker would take). */
async function envDump(pid: number): Promise<string> {
  if (process.platform === "linux") return readFileSync(`/proc/${pid}/environ`, "utf8").replaceAll("\0", "\n");
  const p = coreSpawn(["/bin/ps", "eww", "-o", "command=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", stdin: "ignore", env: childEnv({}) });
  const text = await new Response(p.stdout as ReadableStream<Uint8Array>).text();
  await p.exited;
  return text;
}

describe.skipIf(!POSIX)("(e) a secret is in no error line, log line, file, argv or environment dump", () => {
  test("a real host: the step token and the master token go nowhere the core or an attacker can read, and the redaction of the agent's own echo is the positive signal", async () => {
    const dd = dataDir();
    const prev = { master: process.env.AGETOR_API_TOKEN, by: process.env.AGETOR_LAUNCHED_BY };
    process.env.AGETOR_API_TOKEN = FAKE_MASTER_TOKEN;
    process.env.AGETOR_LAUNCHED_BY = "login-item";
    let result: Awaited<ReturnType<typeof launchHost>>;
    try {
      result = await launchHost(
        baseOptions(dd, {
          taskId: "sec-e1",
          mode: "acp",
          argv: fakeAgentArgv("acp"),
          // the step token is handed to the agent in its environment (the launch file), and is a `redact` string
          env: { PATH: process.env.PATH, HOME: process.env.HOME, AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN, AGETOR_API_TOKEN: FAKE_MASTER_TOKEN, SEC_PLAIN_MARKER: "plain-marker-1" },
          acp: { autoReply: { kind: "none" }, redact: [FAKE_STEP_TOKEN] },
          hostEnv: { ...FAST_ENV, AGETOR_HOST_TMP_BASE: dd, SEC_HOST_MARKER: "host-marker-1" },
        }),
      );
    } finally {
      for (const [k, v] of [["AGETOR_API_TOKEN", prev.master], ["AGETOR_LAUNCHED_BY", prev.by]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    pids.push(result.pid!);
    expect(result.outcome).toBe("launched");
    if (result.outcome !== "launched") throw new Error("not launched");
    pids.push(result.agent.pid);
    await waitUntil(() => existsSync(hostPaths(dd, result.id).state), 20_000, "the state file");
    const state = readState(dd, result.id);

    // the host's own environment and argv, as the system shows them
    const hostEnv = await envDump(result.pid!);
    expect(hostEnv, "positive control: the dump shows the host's environment").toContain("host-marker-1");
    for (const secret of [FAKE_STEP_TOKEN, FAKE_MASTER_TOKEN, state.key]) expect(hostEnv.includes(secret), "the host's environment holds a secret").toBe(false);
    expect(hostEnv).not.toContain("AGETOR_LAUNCHED_BY"); // rule 8
    const agentEnvDump = await envDump(result.agent.pid);
    expect(agentEnvDump, "positive control: the dump shows the agent's environment").toContain("plain-marker-1");
    expect(agentEnvDump.includes(FAKE_MASTER_TOKEN), "the agent got Agetor's master token").toBe(false);
    const procs = await systemProcessTable().list();
    if (procs === "lookup-failed") throw new Error("could not list processes");
    expect(procs.some((p) => p.cmd.includes(result.id)), "positive control: the host is in the listing by its id").toBe(true);
    for (const secret of [FAKE_STEP_TOKEN, FAKE_MASTER_TOKEN, state.key]) {
      expect(procs.filter((p) => p.cmd.includes(secret)).map((p) => p.pid), "a secret is in a process's argv").toEqual([]);
    }

    // what the agent itself prints about its environment: the token comes back redacted
    const c = await TestClient.connect(state.endpoint);
    c.hello(state.key, 0);
    await c.waitRecord((r) => r.k === "launched");
    c.cmd("env-1", "stdin-line", { line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "debug/env" }) });
    const rec = (await c.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes('"env"'), 20_000, "the agent's environment")) as { line: string };
    const got = (JSON.parse(rec.line) as { result: { env: Record<string, string> } }).result.env;
    expect(got.AGETOR_STEP_TOKEN).toBe("[redacted]");
    expect(got.SEC_PLAIN_MARKER).toBe("plain-marker-1");
    expect(got).not.toHaveProperty("AGETOR_API_TOKEN");
    expect(got).not.toHaveProperty("AGETOR_LAUNCHED_BY");
    // what the core reads over the socket
    expect(JSON.stringify(c.messages).includes(FAKE_STEP_TOKEN)).toBe(false);
    c.cmd("end", "stop");
    await c.waitRecord((r) => r.k === "exit", 20_000, "the exit record");
    c.close();
    await waitUntil(() => !pidAlive(result.pid!), 20_000, "the host to exit");

    // every file the system wrote: the log, the state, anything else in the data dir
    const all = filesUnder(dd);
    expect(all.some((f) => f.endsWith(".log")), "positive control: the scan covers the log").toBe(true);
    expect(filesHolding(dd, FAKE_STEP_TOKEN)).toEqual([]);
    expect(filesHolding(dd, FAKE_MASTER_TOKEN)).toEqual([]);
    // positive control for the scan: a value that is not secret and was echoed by the agent IS found, in the log
    expect(filesHolding(dd, "plain-marker-1").map((f) => path.basename(f))).toEqual([`${result.id}.log`]);
    expect(filesHolding(dd, "[redacted]").map((f) => path.basename(f))).toEqual([`${result.id}.log`]);
    // the key lives in the state file only
    expect(filesHolding(dd, state.key).map((f) => path.basename(f))).toEqual([`${result.id}.json`]);
  }, 90_000);

  test("the launcher's thrown errors carry no secret: validation, a missing host program, a refused second launch, a throwing spawn", async () => {
    const dd = dataDir();
    const secretEnv = { PATH: process.env.PATH, AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN };
    const secretOpts = { env: secretEnv, first: { msg: "m-1", text: `use ${FAKE_STEP_TOKEN}` }, driver: { v: 1, token: FAKE_STEP_TOKEN } };
    const messages: string[] = [];
    const attempt = async (what: string, over: Partial<LaunchHostOptions>, expectClass?: abstract new (...a: never[]) => Error): Promise<void> => {
      try {
        await launchHost(baseOptions(dd, { ...secretOpts, ...over }));
      } catch (e) {
        if (expectClass) expect(e, what).toBeInstanceOf(expectClass);
        messages.push(`${what}: ${(e as Error).name}: ${(e as Error).message}`);
        return;
      }
      throw new Error(`${what}: launchHost did not throw`);
    };
    await attempt("bad mode", { taskId: null, mode: "nope" as never }, TypeError);
    await attempt("no argv", { taskId: null, argv: [] }, TypeError);
    await attempt("no cwd", { taskId: null, cwd: "" }, TypeError);
    await attempt("bad idle", { taskId: null, idleMs: -1 }, TypeError);
    await attempt("relative data dir", { taskId: null, dataDir: "relative/dir" }, TypeError);
    await attempt(
      "no host program",
      { taskId: null, hostCommandOptions: { exists: () => false, execPath: "/nowhere/bun", mainPath: "/nowhere/main.js", moduleDir: "/nowhere" } },
      HostCommandNotFoundError,
    );
    const boom = (() => {
      throw new Error("spawn failed: ENOENT");
    }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
    await attempt("spawn throws", { taskId: null, spawn: boom });
    // a second launch for a task whose host is alive: refused with a reason, not with a dump of the files
    const by = await bystander();
    const id = newId();
    writeState(dd, id, { host: by.id, taskId: "sec-e2-task" });
    await attempt("second launch", { taskId: "sec-e2-task" }, HostLaunchRefusedError);
    expect(messages.find((m) => m.startsWith("second launch"))).toContain("not verified dead"); // the positive signal: the refusal's own reason

    expect(messages).toHaveLength(8);
    const text = messages.join("\n");
    expect(text.includes(FAKE_STEP_TOKEN), `an error line holds the token:\n${text}`).toBe(false);
    // every launch that failed before the spawn left no launch file (and so no copy of the token) behind
    expect(filesHolding(path.join(dd, "hosts"), FAKE_STEP_TOKEN)).toEqual([]);
  }, 60_000);

  test("the host's `fail` records and a refused launch carry no secret: an agent that cannot start, a launch file open to others, a log that already exists", async () => {
    // an agent that cannot be started (its environment holds the token)
    const dd = dataDir();
    const id = newId();
    const launch = makeLaunch(id, { mode: "oneshot", argv: ["/definitely/not/here"], key: secretKey(), env: { PATH: "/usr/bin:/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN }, acp: { autoReply: { kind: "none" }, redact: [FAKE_STEP_TOKEN] } });
    writeLaunchFile(dd, launch);
    const host = await startHost({ dataDir: dd, id, config: FAST });
    await host.done;
    const failed = readRecords(dd, id);
    expect(failed.some((r) => r.k === "fail"), "positive signal: a `fail` record says why").toBe(true);
    expect(JSON.stringify(failed)).not.toContain(FAKE_STEP_TOKEN);
    expect(JSON.stringify(failed)).not.toContain(launch.key);

    // a launch file open to others: refused by name, the contents (token, key) never read into a message
    const id2 = newId();
    const loose = makeLaunch(id2, { key: secretKey(), env: { PATH: "/usr/bin:/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } });
    writeLaunchFile(dd, loose, 0o644);
    const h2 = await startHost({ dataDir: dd, id: id2, config: FAST });
    await h2.done;
    const refused = readRecords(dd, id2);
    expect(refused).toHaveLength(1);
    expect((refused[0] as { message: string }).message).toBe("could not read the launch file: the launch file is readable by others");
    expect(existsSync(hostPaths(dd, id2).launch)).toBe(false);
    expect(filesHolding(path.join(dd, "hosts"), FAKE_STEP_TOKEN)).toEqual([]);
    expect(filesHolding(path.join(dd, "hosts"), loose.key)).toEqual([]);

    // every message `parseLaunch` can return, for a launch that has the token in each place a secret goes
    const base = makeLaunch(newId(), { key: secretKey(), env: { AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN }, driver: { token: FAKE_STEP_TOKEN }, first: { msg: "m", text: FAKE_STEP_TOKEN } });
    const broken: Array<Record<string, unknown>> = [
      { ...base, v: 2 },
      { ...base, id: "aaaaaaaaaaaa" },
      { ...base, key: "short" },
      { ...base, mode: "x" },
      { ...base, argv: [] },
      { ...base, cwd: "" },
      { ...base, env: { AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN, BAD: 1 } },
      { ...base, disclaim: null },
      { ...base, idleMs: -3 },
      { ...base, first: { msg: 1, text: FAKE_STEP_TOKEN } },
      { ...base, acp: { redact: [FAKE_STEP_TOKEN, 5] } },
    ];
    for (const [i, l] of broken.entries()) {
      const r = parseLaunch(JSON.stringify(l), base.id);
      expect(typeof r, `case ${i} should be refused`).toBe("string");
      expect(r as string, `case ${i}`).not.toContain(FAKE_STEP_TOKEN);
      expect(r as string, `case ${i}`).not.toContain(base.key);
    }
    expect(parseLaunch("{ not json " + FAKE_STEP_TOKEN, base.id)).toBe("the launch file is not JSON");
    expect(typeof parseLaunch(JSON.stringify(base), base.id)).toBe("object"); // positive control: the unbroken one is accepted
  }, 60_000);

  test("the core's own log lines and results about a process name no command line and no token: a leftover it cannot verify, a refused pid, a liveness answer", async () => {
    const dd = dataDir();
    // a bystander whose command line carries the token (as an unwise argv would)
    const by = await bystander(["/bin/sh", "-c", "while :; do sleep 1; done", FAKE_STEP_TOKEN]);
    expect(by.id.cmd).toContain(FAKE_STEP_TOKEN); // positive control: the process table does show it
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const logged: string[] = [];
    try {
      const results = [
        await endLeftovers({ ...by.id, cmd: "recorded something else" }, { unverifiedWaitMs: 300, pollMs: 20 }),
        await endLeftovers({ pid: 1, start: T0, cmd: by.id.cmd }),
      ];
      expect(results).toEqual([{ kind: "still-there", reason: "cmd-differs" }, { kind: "refused", reason: "unsafe-pid" }]);
      expect(warn).toHaveBeenCalledTimes(2); // the positive signal: both outcomes were logged
      for (const c of warn.mock.calls) logged.push(c.map(String).join(" "));
      // and the state-file side: a state whose recorded command line holds the token
      const id = newId();
      writeState(dd, id, { host: { ...by.id }, agent: null, key: secretKey() });
      const live = await hostLiveness(dd, id, { connectFailed: true });
      expect(live).toMatchObject({ kind: "unknown", reason: "process-matches" });
      logged.push(JSON.stringify(live));
    } finally {
      warn.mockRestore();
    }
    expect(logged.join("\n")).not.toContain(FAKE_STEP_TOKEN);
    expect(logged.join("\n")).not.toContain("recorded something else");
    expect(pidAlive(by.pid)).toBe(true);
  }, 60_000);
});

// =====================================================================================================================
// (f) the launch file
// =====================================================================================================================

describe.skipIf(!POSIX)("(f) the 0600 launch file is gone after a launch, after a failed launch, and swept when stale", () => {
  const agentId: ProcId = { pid: 31_000, start: T0, cmd: "agent" };

  test("at the moment of the spawn the file is 0600 and its folder 0700, whatever the umask or the folder was before", async () => {
    const dd = mkdtempSync(path.join(tmpdir(), "sec-pm-"));
    dirs.push(dd);
    mkdirSync(path.join(dd, "hosts"), { mode: 0o755 });
    chmodSync(path.join(dd, "hosts"), 0o755); // a folder that was open to others
    const old = process.umask(0); // the loosest umask: a mode that relied on it would be 0666
    try {
      const s = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "launched", agent: agentId }]));
      const r = await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "sec-f1", env: { PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN, AGETOR_API_TOKEN: FAKE_MASTER_TOKEN } }));
      expect(r.outcome).toBe("launched");
      // the master token is removed before it reaches the file (and so the agent), the step token is the one thing the file carries
      expect((JSON.parse(s.calls[0]!.launchText!) as HostLaunch).env).toEqual({ PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN });
      expect(s.calls[0]!.launchText!.includes(FAKE_MASTER_TOKEN)).toBe(false);
      expect(s.calls[0]!.launchMode).toBe(0o600);
      expect(s.calls[0]!.dirMode).toBe(0o700);
      expect(s.calls[0]!.launchText).toContain(FAKE_STEP_TOKEN); // positive control: this is the file that holds the secret
      expect(s.calls[0]!.argv.join(" ")).not.toContain(FAKE_STEP_TOKEN);
    } finally {
      process.umask(old);
    }
  });

  test("a real host reads and deletes it at once: it is gone by the time `launched` is reported, and the state file that replaces it is 0600", async () => {
    const dd = dataDir();
    const r = await launchHost(baseOptions(dd, { taskId: "sec-f2", env: { PATH: process.env.PATH, AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } }));
    pids.push(r.pid!);
    expect(r.outcome).toBe("launched");
    if (r.outcome !== "launched") throw new Error("not launched");
    pids.push(r.agent.pid);
    expect(existsSync(hostPaths(dd, r.id).launch)).toBe(false);
    await waitUntil(() => existsSync(hostPaths(dd, r.id).state), 20_000, "the state file");
    expect(statSync(hostPaths(dd, r.id).state).mode & 0o777).toBe(0o600);
    expect(filesHolding(dd, FAKE_STEP_TOKEN)).toEqual([]); // nothing the host wrote keeps the launch file's contents
    const st = readState(dd, r.id);
    const c = await TestClient.connect(st.endpoint);
    c.hello(st.key, 0);
    await c.waitRecord((x) => x.k === "launched");
    c.cmd("end", "stop");
    await c.waitRecord((x) => x.k === "exit", 20_000, "the exit record");
    c.close();
    await waitUntil(() => !pidAlive(r.pid!), 20_000, "the host to exit");
  }, 90_000);

  test("after a failed launch it is gone: the agent that cannot start, a host that dies before it writes, a spawn that throws", async () => {
    const dd = dataDir();
    // (1) the host's own `fail` record, from a real host whose agent is not there
    const real = await launchHost(baseOptions(dd, { taskId: "sec-f3a", mode: "oneshot", argv: ["/definitely/not/here"], env: { PATH: "/usr/bin:/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } }));
    pids.push(real.pid!);
    expect(real.outcome).toBe("failed");
    expect(existsSync(hostPaths(dd, real.id).launch)).toBe(false);

    // (2) the host process ends before it writes anything: the launcher removes the file it wrote
    const s = spy(dd, () => {}, Promise.resolve(3));
    const dead = await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "sec-f3b", env: { PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } }));
    expect(dead).toMatchObject({ outcome: "failed", message: "the agent host exited with code 3 before it started the agent" });
    expect(s.calls[0]!.launchText, "positive control: the file existed at the spawn").toContain(FAKE_STEP_TOKEN);
    expect(existsSync(hostPaths(dd, dead.id).launch)).toBe(false);

    // (2b) the host wrote `fail` while the file was still there (a host that failed before it read it)
    const sf = spy(dd, (c) => writeRecords(dd, c.id, [{ k: "fail", message: "the agent never started" }]));
    const failedEarly = await launchHost(baseOptions(dd, { spawn: sf.fn, taskId: "sec-f3d", env: { PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } }));
    expect(failedEarly).toMatchObject({ outcome: "failed", message: "the agent never started" });
    expect(sf.calls[0]!.launchText, "positive control: the file existed at the spawn").toContain(FAKE_STEP_TOKEN);
    expect(existsSync(hostPaths(dd, failedEarly.id).launch)).toBe(false);

    // (3) a spawn that throws
    const boom = (() => {
      throw new Error("posix_spawn: ENOENT");
    }) as unknown as NonNullable<LaunchHostOptions["spawn"]>;
    expect(await rejectionMessage(launchHost(baseOptions(dd, { spawn: boom, taskId: "sec-f3c", env: { PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } })))).toContain("posix_spawn: ENOENT");
    expect(filesUnder(path.join(dd, "hosts")).filter((f) => f.endsWith(".launch"))).toEqual([]);
  }, 60_000);

  test("a host that is started over an id that already has a log never reads the launch file, and removes it", async () => {
    const dd = dataDir();
    const id = newId();
    writeRecords(dd, id, [{ k: "starting" }]);
    writeLaunchFile(dd, makeLaunch(id, { env: { SECRET: FAKE_STEP_TOKEN } }));
    expect(await rejectionMessage(startHost({ dataDir: dd, id, config: FAST }))).toContain(`host ${id} already has a log; it will not start again`);
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false);
    expect(readRecords(dd, id).map((r) => r.k)).toEqual(["starting"]); // nothing was recorded, no agent started
  });

  test("a launch whose host never read it is swept once it is 30 s old and no process holds its id: and only then", async () => {
    const dd = dataDir();
    // `unknown` after the wait: the host process exists as far as the launcher knows but wrote nothing
    const s = spy(dd);
    const r = await launchHost(baseOptions(dd, { spawn: s.fn, taskId: "sec-f4", launchWaitMs: 150, pollMs: 20, env: { PATH: "/bin", AGETOR_STEP_TOKEN: FAKE_STEP_TOKEN } }));
    expect(r.outcome).toBe("unknown");
    const file = hostPaths(dd, r.id).launch;
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // young: it may be a host that is still starting: left alone
    expect(await hostLiveness(dd, r.id)).toMatchObject({ kind: "unknown", reason: "starting" });
    expect(existsSync(file)).toBe(true);

    // old, and the process list cannot be read: nothing is evidence of death
    age(file, 120);
    const failing = { list: async () => "lookup-failed" as const, read: async () => "lookup-failed" as const, signal: () => {}, killTree: async () => {} };
    expect(await hostLiveness(dd, r.id, { table: failing as never })).toMatchObject({ kind: "unknown", reason: "lookup-failed" });
    expect(existsSync(file)).toBe(true);

    // old, and a process has the host id in its command line: it may be the host, left alone
    const holder = await bystander(["/bin/sh", "-c", "while :; do sleep 1; done", `agent-host --id ${r.id}`]);
    expect(await hostLiveness(dd, r.id)).toMatchObject({ kind: "unknown", reason: "id-in-command-line" });
    expect(existsSync(file)).toBe(true);
    process.kill(holder.pid, "SIGKILL"); // our own child, by the pid recorded at spawn
    await waitUntil(async () => !pidAlive(holder.pid), 10_000, "the holder to be gone");
    // the zombie of a killed child can linger until it is reaped: wait for the table to stop showing the id
    await waitUntil(
      async () => {
        const procs = await systemProcessTable().list();
        return procs !== "lookup-failed" && !procs.some((p) => p.cmd.includes(`--id ${r.id}`));
      },
      15_000,
      "the process list to stop showing the holder",
    );

    // old and nothing holds the id: dead, and the file with the secrets is deleted
    expect(await hostLiveness(dd, r.id)).toMatchObject({ kind: "dead", reason: "no-process" });
    expect(existsSync(file)).toBe(false);
    expect(filesHolding(path.join(dd, "hosts"), FAKE_STEP_TOKEN)).toEqual([]);
  }, 60_000);

  test("the sweep unlinks a planted link and never its target, and `cleanupHostFiles` clears launch, log and socket of a dead host", async () => {
    const dd = dataDir();
    const id = newId();
    const victim = path.join(dd, "victim.txt");
    writeFileSync(victim, "precious");
    symlinkSync(victim, hostPaths(dd, id).launch);
    expect(await hostLiveness(dd, id, { startingGraceMs: 0 })).toMatchObject({ kind: "dead", reason: "no-process" });
    expect(() => lstatSync(hostPaths(dd, id).launch)).toThrow(); // the link is gone
    expect(readFileSync(victim, "utf8")).toBe("precious");

    const id2 = newId();
    writeFileSync(hostPaths(dd, id2).launch, "{}", { mode: 0o600 });
    writeRecords(dd, id2, [{ k: "starting" }, { k: "fail", message: "never started" }]);
    expect(await cleanupHostFiles(dd, id2, { allRunsSettled: true })).toMatchObject({ kind: "deleted" });
    expect(readdirSync(path.join(dd, "hosts")).filter((n) => n.startsWith(id2))).toEqual([]);
  });

  test("the boot pass that sweeps a stray `.launch` for the orchestrator is claude-sdk-driver-boot.test.ts \"second pass: a stray .launch file with no state and no log is deleted\"", () => {
    // Not run again here: it needs a whole core. This file pins the primitive (hostLiveness's no-process row and
    // cleanupHostFiles) with the real files; that test pins the call from `reconcileSdkHostFiles`.
    expect(typeof cleanupHostFiles).toBe("function");
    expect(Object.keys(HOST_MODES).sort()).toEqual(["acp", "claude-sdk", "oneshot", "server"]);
  });
});

afterAll(() => restoreDisclaimSwitch());
