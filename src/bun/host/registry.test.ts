// The registry (docs/plans/agent-host-claude-sdk.md §3.2 every row, §3.5, §7.2 "Forced end", P18, §7.1):
// real sockets to a real host started with the fake agent, an injected process table for the rows that
// need a process to look gone, reused or unreadable.

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "reg-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { coreSpawn, childEnv } = await import("../core-spawn.ts");
const { hostPaths } = await import("./paths.ts");
const { readProcId } = await import("./process-tree.ts");
const { parseEndpoint } = await import("./protocol.ts");
const {
  cleanupHostFiles,
  endHostLeftovers,
  endLeftovers,
  findHostsOfTask,
  hostLiveness,
  listHosts,
  probeHost,
  readAgentProcId,
  readHostState,
  setLocalHostLink,
  stopHost,
} = await import("./registry.ts");
const { TestClient, fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readState, startHostProcess, waitUntil, writeLaunchFile } =
  await import("./host-test-util.ts");
type ProcInfo = import("./process-tree.ts").ProcInfo;
type ProcessTable = import("./process-tree.ts").ProcessTable;
type EndVerifiedResult = import("./process-tree.ts").EndVerifiedResult;
type HostState = import("./protocol.ts").HostState;

const dirs: string[] = [ROOT];
const pids: number[] = []; // processes this file started; ended in afterAll by pid only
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

const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
const T0 = "2026-01-01T00:00:00Z";
const unixOnly = process.platform === "win32";

/** An in-memory process table. `procs` can be swapped; SIGKILL removes a process, the other signals only note it. */
function fakeTable(initial: ProcInfo[] | "lookup-failed"): ProcessTable & { procs: ProcInfo[] | "lookup-failed"; signals: Array<[number, string]> } {
  const t = {
    procs: initial,
    signals: [] as Array<[number, string]>,
    async read(pid: number) {
      return t.procs === "lookup-failed" ? ("lookup-failed" as const) : (t.procs.find((p) => p.pid === pid) ?? null);
    },
    async list() {
      return t.procs;
    },
    listSync() {
      return t.procs;
    },
    signal(pid: number, signal: "SIGTERM" | "SIGKILL") {
      t.signals.push([pid, signal]);
      if (signal === "SIGKILL" && t.procs !== "lookup-failed") t.procs = t.procs.filter((p) => p.pid !== pid);
    },
    async killTree(pid: number) {
      t.signals.push([pid, "taskkill"]);
      if (t.procs !== "lookup-failed") t.procs = t.procs.filter((p) => p.pid !== pid);
    },
  };
  return t;
}

const hostProc = (id: string, over: Partial<ProcInfo> = {}): ProcInfo => ({ pid: 4242, ppid: 1, start: T0, cmd: `bun main.ts --data-dir /d --id ${id}`, ...over });
const agentProc = (over: Partial<ProcInfo> = {}): ProcInfo => ({ pid: 4243, ppid: 4242, start: T0, cmd: "claude --agent", ...over });

/** A state file written by hand (0600), as a host would have left it. */
function writeState(dd: string, id: string, over: Partial<HostState> = {}, mode = 0o600): HostState {
  const state: HostState = {
    v: 1,
    id,
    key: `key-${"k".repeat(24)}`,
    mode: "oneshot",
    endpoint: `unix:${path.join(dd, "hosts", `${id}.sock`)}`, // nothing listens there
    taskId: "task-1",
    runId: "run-1",
    host: { pid: 4242, start: T0, cmd: hostProc(id).cmd },
    agent: null,
    driver: { v: 1 },
    ...over,
  };
  const file = hostPaths(dd, id).state;
  writeFileSync(file, JSON.stringify(state), { mode });
  chmodSync(file, mode);
  return state;
}

function ageFile(file: string, secondsAgo: number): void {
  const t = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(file, t, t);
}

async function startRealHost(agentMode: "sleep" | "stubborn" = "sleep"): Promise<{ dd: string; id: string; key: string; hostPid: number; agentPid: number }> {
  const dd = makeDataDir("rh-");
  dirs.push(dd);
  const id = newId();
  const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv(agentMode) });
  writeLaunchFile(dd, launch);
  const host = startHostProcess(dd, id, FAST_ENV);
  pids.push(host.pid);
  await waitUntil(() => existsSync(hostPaths(dd, id).state) && readState(dd, id).agent, 20_000, "the host's state with its agent");
  const st = readState(dd, id);
  pids.push(st.agent!.pid);
  return { dd, id, key: launch.key, hostPid: host.pid, agentPid: st.agent!.pid };
}

describe("§3.2 row 1: connects, key accepted -> alive", () => {
  test.skipIf(unixOnly)("a real host answers its key; a wrong key and a foreign process do not make it alive", async () => {
    const h = await startRealHost();
    const live = await hostLiveness(h.dd, h.id);
    expect(live).toMatchObject({ kind: "alive", reason: "connected", taskId: "task-1", runId: "run-1", mode: "server" });
    const ep = parseEndpoint(readState(h.dd, h.id).endpoint)!;
    expect(await probeHost(ep, h.key)).toBe(true);
    expect(await probeHost(ep, `wrong-${"k".repeat(24)}`, 800)).toBe(false); // the positive signal above is what makes this a real check
    expect(live.reason).toBe("connected");
  }, 60_000);

  test.skipIf(unixOnly)("a probe made while another core holds the connection does not take it (T33: two cores met on a host)", async () => {
    const h = await startRealHost();
    const ep = parseEndpoint(readState(h.dd, h.id).endpoint)!;
    const core = await TestClient.connect(ep);
    core.hello(h.key, 0);
    await waitUntil(() => core.messages.some((m) => m.t === "ready"), 10_000, "the other core to be let in");
    expect(await probeHost(ep, h.key)).toBe(true);
    expect(await probeHost(ep, h.key)).toBe(true);
    await Bun.sleep(200);
    expect(core.closed).toBe(false);
  }, 60_000);

  test("a connection this process holds counts as alive without dialling again (a probe would replace it)", async () => {
    const dd = makeDataDir("rl-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const table = fakeTable([]); // the process is not in the table: only the held connection says alive
    expect((await hostLiveness(dd, id, { table, connectFailed: true })).kind).toBe("dead");
    setLocalHostLink(id, { send: async () => {} });
    try {
      expect(await hostLiveness(dd, id, { table })).toMatchObject({ kind: "alive", reason: "connected" });
    } finally {
      setLocalHostLink(id, null);
    }
    expect((await hostLiveness(dd, id, { table, connectFailed: true })).kind).toBe("dead");
  });
});

describe("§3.2 rows 2 to 4: no connection, the process decides", () => {
  test("pid, start time and command line match -> unknown", async () => {
    const dd = makeDataDir("r2-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const live = await hostLiveness(dd, id, { table: fakeTable([hostProc(id)]), probeTimeoutMs: 300 });
    expect(live).toMatchObject({ kind: "unknown", reason: "process-matches" });
  });

  test("the process is gone -> dead", async () => {
    const dd = makeDataDir("r3-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    expect(await hostLiveness(dd, id, { table: fakeTable([]), probeTimeoutMs: 300 })).toMatchObject({ kind: "dead", reason: "process-gone" });
  });

  test("the pid has another start time -> dead (a reused pid is not our host)", async () => {
    const dd = makeDataDir("r3b-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const live = await hostLiveness(dd, id, { table: fakeTable([hostProc(id, { start: "2026-06-01T00:00:00Z" })]), probeTimeoutMs: 300 });
    expect(live).toMatchObject({ kind: "dead", reason: "process-gone" });
  });

  test("same pid and start time but another command line -> dead", async () => {
    const dd = makeDataDir("r3c-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const live = await hostLiveness(dd, id, { table: fakeTable([hostProc(id, { cmd: "/usr/bin/vim notes.txt" })]), probeTimeoutMs: 300 });
    expect(live).toMatchObject({ kind: "dead", reason: "process-differs" });
  });

  test("the lookup itself failed -> unknown", async () => {
    const dd = makeDataDir("r4-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    expect(await hostLiveness(dd, id, { table: fakeTable("lookup-failed"), probeTimeoutMs: 300 })).toMatchObject({ kind: "unknown", reason: "lookup-failed" });
  });

  test("a client that has just failed to connect skips the probe and decides from the process", async () => {
    const dd = makeDataDir("r4b-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    expect(await hostLiveness(dd, id, { table: fakeTable([hostProc(id)]), connectFailed: true })).toMatchObject({ kind: "unknown", reason: "process-matches" });
  });
});

describe("§3.2 rows 5 to 7: no `.json`", () => {
  test("a launch under 30 s old -> unknown (starting)", async () => {
    const dd = makeDataDir("r5-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    const live = await hostLiveness(dd, id, { table: fakeTable([]) });
    expect(live).toMatchObject({ kind: "unknown", reason: "starting" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(true); // nothing is deleted while it may still be read
  });

  test("30 s or more, a process has the host id in its command line -> unknown", async () => {
    const dd = makeDataDir("r6-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    ageFile(hostPaths(dd, id).launch, 60);
    const live = await hostLiveness(dd, id, { table: fakeTable([hostProc(id)]) });
    expect(live).toMatchObject({ kind: "unknown", reason: "id-in-command-line" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(true);
  });

  test("30 s or more, a process with a longer hex string around the id is not the host -> dead, and the stray `.launch` is deleted", async () => {
    const dd = makeDataDir("r7-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    ageFile(hostPaths(dd, id).launch, 60);
    const other = { pid: 777, ppid: 1, start: T0, cmd: `something --token a${id}f` };
    const live = await hostLiveness(dd, id, { table: fakeTable([other]) });
    expect(live).toMatchObject({ kind: "dead", reason: "no-process" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false);
  });

  test("30 s or more and the process list can't be read -> unknown, nothing deleted", async () => {
    const dd = makeDataDir("r7b-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    ageFile(hostPaths(dd, id).launch, 60);
    expect(await hostLiveness(dd, id, { table: fakeTable("lookup-failed") })).toMatchObject({ kind: "unknown", reason: "lookup-failed" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(true);
  });

  test("nothing at all is there -> dead", async () => {
    const dd = makeDataDir("r7c-");
    dirs.push(dd);
    expect(await hostLiveness(dd, newId(), { table: fakeTable([]) })).toMatchObject({ kind: "dead", reason: "no-process" });
  });

  test("a log that says `fail` is dead at once, even when it is young (the agent never started)", async () => {
    const dd = makeDataDir("r7d-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).log, `${JSON.stringify({ seq: 1, at: 1, k: "fail", message: "no such program" })}\n`, { mode: 0o600 });
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    expect(await hostLiveness(dd, id, { table: fakeTable([]) })).toMatchObject({ kind: "dead", reason: "failed-to-start" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false);
    // and a log of a host that is still starting says nothing of the kind
    const id2 = newId();
    writeFileSync(hostPaths(dd, id2).log, `${JSON.stringify({ seq: 1, at: 1, k: "starting" })}\n`, { mode: 0o600 });
    expect(await hostLiveness(dd, id2, { table: fakeTable([]) })).toMatchObject({ kind: "unknown", reason: "starting" });
  });

  test("a `.json` state file plus a `fail` record is dead even while the host process is still exiting", async () => {
    const dd = makeDataDir("r7e-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    writeFileSync(hostPaths(dd, id).log, `${JSON.stringify({ seq: 1, at: 1, k: "fail", message: "no such program" })}\n`, { mode: 0o600 });
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    const live = await hostLiveness(dd, id, { table: fakeTable([hostProc(id)]), probeTimeoutMs: 300 });
    expect(live).toMatchObject({ kind: "dead", reason: "failed-to-start", taskId: "task-1" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false);
  });
});

describe("reading state without trusting it", () => {
  test.skipIf(unixOnly)("a state file that is a link, readable by others or malformed is never used", () => {
    const dd = makeDataDir("rs-");
    dirs.push(dd);
    const a = newId();
    writeState(dd, a, {}, 0o644);
    expect(readHostState(dd, a)).toEqual({ kind: "unreadable", reason: "mode" });

    const b = newId();
    const real = newId();
    writeState(dd, real);
    symlinkSync(hostPaths(dd, real).state, hostPaths(dd, b).state);
    expect(readHostState(dd, b).kind).toBe("unreadable"); // O_NOFOLLOW: ELOOP
    expect(readHostState(dd, real).kind).toBe("ok"); // the target itself is fine: the refusal is about the link

    const c = newId();
    writeFileSync(hostPaths(dd, c).state, JSON.stringify({ v: 1, id: newId(), key: "k".repeat(24) }), { mode: 0o600 });
    expect(readHostState(dd, c)).toEqual({ kind: "unreadable", reason: "wrong-id" });
    const d = newId();
    writeFileSync(hostPaths(dd, d).state, "not json", { mode: 0o600 });
    expect(readHostState(dd, d)).toEqual({ kind: "unreadable", reason: "not-json" });
    expect(readHostState(dd, newId())).toEqual({ kind: "missing" });
  });

  test("a state file that can't be used is the `no .json` row, and its pid is not looked at", async () => {
    const dd = makeDataDir("rs2-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).state, "not json", { mode: 0o600 });
    const table = fakeTable([hostProc(id, { cmd: "unrelated" })]);
    // young: starting; old: nothing carries the id: dead
    expect((await hostLiveness(dd, id, { table })).reason).toBe("starting");
    ageFile(hostPaths(dd, id).state, 60);
    expect((await hostLiveness(dd, id, { table })).reason).toBe("no-process");
  });

  test("the agent's identity comes from the state file, else from the `launched` record", () => {
    const dd = makeDataDir("ra-");
    dirs.push(dd);
    const a = newId();
    writeState(dd, a, { agent: { pid: 99, start: T0, cmd: "agent" } });
    expect(readAgentProcId(dd, a)).toEqual({ pid: 99, start: T0, cmd: "agent" });
    const b = newId();
    writeFileSync(
      hostPaths(dd, b).log,
      `${JSON.stringify({ seq: 1, at: 1, k: "starting" })}\n${JSON.stringify({ seq: 2, at: 2, k: "launched", agent: { pid: 55, start: T0, cmd: "x" } })}\n`,
      { mode: 0o600 },
    );
    expect(readAgentProcId(dd, b)).toEqual({ pid: 55, start: T0, cmd: "x" });
    expect(readAgentProcId(dd, newId())).toBeNull();
  });
});

describe("listHosts", () => {
  test.skipIf(unixOnly)("lists ids from .json, .launch and .log, and ignores other names, links and folders", async () => {
    const dd = makeDataDir("rlh-");
    dirs.push(dd);
    const [a, b, c, d] = [newId(), newId(), newId(), newId()];
    const hosts = path.join(dd, "hosts");
    writeFileSync(hostPaths(dd, a).state, "{}");
    writeFileSync(hostPaths(dd, a).log, "");
    writeFileSync(hostPaths(dd, b).launch, "{}");
    writeFileSync(hostPaths(dd, c).log, "");
    symlinkSync(hostPaths(dd, a).state, hostPaths(dd, d).state); // a planted link is not a host file
    writeFileSync(path.join(hosts, "notes.txt"), "");
    writeFileSync(path.join(hosts, "xyz.json"), "");
    writeFileSync(path.join(hosts, `${a}.sock`), "");
    writeFileSync(path.join(hosts, `${b}.json.123.tmp`), "");
    const list = await listHosts(dd);
    expect(list).toEqual(
      [
        { id: a, hasState: true, hasLaunch: false, hasLog: true },
        { id: b, hasState: false, hasLaunch: true, hasLog: false },
        { id: c, hasState: false, hasLaunch: false, hasLog: true },
      ].sort((x, y) => x.id.localeCompare(y.id)),
    );
  });

  test.skipIf(unixOnly)("a hosts folder that is itself a link lists nothing", async () => {
    const dd = mkdtempSync(path.join(tmpdir(), "rlk-"));
    dirs.push(dd);
    const elsewhere = makeDataDir("rle-");
    dirs.push(elsewhere);
    writeFileSync(hostPaths(elsewhere, newId()).log, "");
    symlinkSync(path.join(elsewhere, "hosts"), path.join(dd, "hosts"));
    expect(await listHosts(dd)).toEqual([]);
    expect((await listHosts(elsewhere)).length).toBe(1); // positive control: the same files are found without the link
  });
});

describe("stopHost", () => {
  test.skipIf(unixOnly)("sends `stop` over the socket, waits for the answer and for the host to exit; nothing is signalled", async () => {
    const h = await startRealHost();
    const r = await stopHost(h.dd, h.id);
    expect(r).toEqual({ kind: "stopped" });
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 10_000, "host and agent to be gone");
    expect((await hostLiveness(h.dd, h.id, { connectFailed: true })).kind).toBe("dead");
    expect(await stopHost(h.dd, h.id)).toEqual({ kind: "not-running" });
  }, 60_000);

  test.skipIf(unixOnly)("not forced and the host does not answer: it is left alone", async () => {
    const h = await startRealHost();
    process.kill(h.hostPid, "SIGSTOP"); // our own child: it can't answer
    try {
      const r = await stopHost(h.dd, h.id, { answerWaitMs: 300 });
      expect(r).toEqual({ kind: "still-running", answered: false });
      expect(pidAlive(h.hostPid)).toBe(true);
      expect(pidAlive(h.agentPid)).toBe(true);
      expect(existsSync(hostPaths(h.dd, h.id).state)).toBe(true);
    } finally {
      process.kill(h.hostPid, "SIGKILL");
    }
  }, 60_000);

  test.skipIf(unixOnly)("forced, the host does not answer within the wait, all three checks match: host and agent end with SIGKILL and `.json` is deleted", async () => {
    const h = await startRealHost("stubborn"); // an agent that ignores SIGTERM
    process.kill(h.hostPid, "SIGSTOP");
    const started = Date.now();
    const r = await stopHost(h.dd, h.id, { force: true, answerWaitMs: 300, exitWaitMs: 300 });
    expect(r).toEqual({ kind: "ended" });
    expect(Date.now() - started).toBeLessThan(10_000);
    await waitUntil(() => !pidAlive(h.hostPid) && !pidAlive(h.agentPid), 10_000, "host and agent to be gone");
    expect(existsSync(hostPaths(h.dd, h.id).state)).toBe(false);
  }, 60_000);

  test("forced, with a table: pid, start time and command line match -> both are signalled with SIGKILL, then `.json` goes", async () => {
    const dd = makeDataDir("sf-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id, { agent: { pid: 4243, start: T0, cmd: agentProc().cmd } });
    const table = fakeTable([hostProc(id), agentProc()]);
    const r = await stopHost(dd, id, { force: true, table, answerWaitMs: 100, exitWaitMs: 100 });
    expect(r).toEqual({ kind: "ended" });
    // POSIX ends both with SIGKILL; Windows ends each verified pid by its start time (the fake's `killTree`; process-tree.test.ts, S32).
    const kill = process.platform === "win32" ? "taskkill" : "SIGKILL";
    expect(table.signals.filter(([, s]) => s === kill).map(([p]) => p).sort()).toEqual([4242, 4243]);
    expect(existsSync(hostPaths(dd, id).state)).toBe(false);
  });

  test("forced, the command line differs: nothing is signalled, `.json` is deleted so the host ends itself", async () => {
    const dd = makeDataDir("sf2-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const table = fakeTable([hostProc(id, { cmd: "/usr/bin/vim notes.txt" })]);
    const r = await stopHost(dd, id, { force: true, table, answerWaitMs: 100, exitWaitMs: 100 });
    expect(r).toEqual({ kind: "not-running" });
    expect(table.signals).toEqual([]);
    expect(existsSync(hostPaths(dd, id).state)).toBe(false);
  });

  test("forced, the check can't be read: nothing is signalled and `.json` is deleted (released)", async () => {
    const dd = makeDataDir("sf3-");
    dirs.push(dd);
    const id = newId();
    writeState(dd, id);
    const table = fakeTable("lookup-failed");
    const started = Date.now();
    const r = await stopHost(dd, id, { force: true, table, answerWaitMs: 100, exitWaitMs: 100 });
    expect(r).toEqual({ kind: "released" });
    expect(table.signals).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000); // never waits the 90 s of §3.5
    expect(existsSync(hostPaths(dd, id).state)).toBe(false);
  });

  test.skipIf(unixOnly)("a state file naming someone else's pid never signals it", async () => {
    const dd = makeDataDir("sf4-");
    dirs.push(dd);
    const id = newId();
    const bystander = coreSpawn(["/bin/sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(bystander.pid);
    const real = await readProcId(bystander.pid);
    expect(real).not.toBeNull();
    expect(real).not.toBe("lookup-failed");
    // the file says this pid is the host, but with another start time and command line
    writeState(dd, id, {
      host: { pid: bystander.pid, start: T0, cmd: hostProc(id).cmd },
      agent: { pid: bystander.pid, start: T0, cmd: "claude" },
    });
    const r = await stopHost(dd, id, { force: true, answerWaitMs: 100, exitWaitMs: 100 });
    expect(r.kind).toBe("not-running");
    await new Promise((res) => setTimeout(res, 300));
    expect(pidAlive(bystander.pid)).toBe(true);
    // and the same file with the pid's real identity but a different command line (same start time)
    const id2 = newId();
    const r2 = real as { pid: number; start: string; cmd: string };
    writeState(dd, id2, { host: { ...r2, cmd: `${r2.cmd} --id ${id2}` }, agent: null });
    expect((await stopHost(dd, id2, { force: true, answerWaitMs: 100, exitWaitMs: 100 })).kind).toBe("not-running");
    expect(pidAlive(bystander.pid)).toBe(true);
  });

  test("a host with only a young `.launch` is starting: it can't be asked, and the unread launch is removed so it won't start", async () => {
    const dd = makeDataDir("ss-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    expect(await stopHost(dd, id, { table: fakeTable([]) })).toEqual({ kind: "starting" });
    expect(existsSync(hostPaths(dd, id).launch)).toBe(false);
    // and a host that read the launch file already is told not to start the agent
    expect(existsSync(hostPaths(dd, id).cancel)).toBe(true);
  });

  test("a host that read its launch file and has not written `.json` yet gets a cancel marker, for both a plain and a forced stop", async () => {
    for (const force of [false, true]) {
      const dd = makeDataDir("ss2-");
      dirs.push(dd);
      const id = newId();
      // no `.launch` (the host deleted it), no `.json`; its log is a moment old and a process carries its id: starting
      writeFileSync(hostPaths(dd, id).log, `${JSON.stringify({ seq: 1, at: 1, k: "starting" })}\n`, { mode: 0o600 });
      const table = fakeTable([hostProc(id)]);
      expect(await stopHost(dd, id, { table, force })).toEqual({ kind: "starting" });
      expect(existsSync(hostPaths(dd, id).cancel), `force=${force}`).toBe(true);
      expect(statSync(hostPaths(dd, id).cancel).mode & 0o777).toBe(process.platform === "win32" ? statSync(hostPaths(dd, id).cancel).mode & 0o777 : 0o600);
      // a second stop is the same answer, not an error (the marker is there already)
      expect(await stopHost(dd, id, { table, force })).toEqual({ kind: "starting" });
    }
  });

  test("a host that is dead leaves no marker: there is nobody to tell", async () => {
    const dd = makeDataDir("ss3-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).log, `${JSON.stringify({ seq: 1, at: 1, k: "fail", message: "x" })}\n`, { mode: 0o600 });
    expect(await stopHost(dd, id, { table: fakeTable([]), force: true })).toEqual({ kind: "not-running" });
    expect(existsSync(hostPaths(dd, id).cancel)).toBe(false);
  });

  test("a host that wrote `.json` right after the marker is stopped the usual way: the marker is not the last word", async () => {
    // `.json` appears while the marker is being placed: the second look at it finds it, so the stop goes on to the state (here a
    // host whose recorded process is gone: not-running, and `.json` removed by the forced end)
    const dd = makeDataDir("ss4-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).launch, "{}", { mode: 0o600 });
    const hostLookup = await stopHost(dd, id, {
      table: fakeTable([]),
      force: true,
      // the host writes its state between the marker and the second look at `.json`
      afterCancelMarker: () => {
        writeState(dd, id);
      },
    });
    expect(hostLookup.kind).toBe("not-running"); // it got past "starting": the state was read and judged
  });
});

describe("endLeftovers (§3.5)", () => {
  test.skipIf(unixOnly)("all three checks match: the process is ended; a gone process and no agent need nothing", async () => {
    const p = coreSpawn(["/bin/sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(p.pid);
    const id = await readProcId(p.pid);
    expect(id).not.toBe("lookup-failed");
    const result = await endLeftovers(id as { pid: number; start: string; cmd: string }, { termWaitMs: 2000 });
    expect(result.kind).toBe("ended");
    await p.exited;
    expect(pidAlive(p.pid)).toBe(false);
    expect((await endLeftovers(id as { pid: number; start: string; cmd: string })).kind).toBe("gone");
    expect((await endLeftovers(null)).kind).toBe("gone");
  });

  test.skipIf(unixOnly)("a check that fails: nothing is signalled and it waits (bounded) for the pid to go", async () => {
    const p = coreSpawn(["/bin/sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(p.pid);
    const real = (await readProcId(p.pid)) as { pid: number; start: string; cmd: string };
    const started = Date.now();
    const result = await endLeftovers({ ...real, cmd: "claude --resume x" }, { unverifiedWaitMs: 400, pollMs: 50 });
    expect(result).toEqual({ kind: "still-there", reason: "cmd-differs" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(pidAlive(p.pid)).toBe(true);
    // when it does go by itself, that is the answer
    const quick = coreSpawn(["/bin/sleep", "1"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(quick.pid);
    const q = (await readProcId(quick.pid)) as { pid: number; start: string; cmd: string };
    expect((await endLeftovers({ ...q, cmd: "other" }, { unverifiedWaitMs: 6000, pollMs: 100 })).kind).toBe("went-by-itself");
  }, 30_000);
});

describe("an agent whose host died before it wrote `launched` (the `spawned` record)", () => {
  /** A host log with `starting` and `spawned` for `pid` (and no `launched`), as a host killed in the identity read leaves it. */
  function writeSpawnedLog(dd: string, id: string, pid: number, cmd: string, at = Date.now()): void {
    const lines = [{ seq: 1, at, k: "starting" }, { seq: 2, at, k: "spawned", pid, cmd }].map((r) => JSON.stringify(r)).join("\n");
    writeFileSync(hostPaths(dd, id).log, `${lines}\n`, { mode: 0o600 });
  }
  const spawnSleep = async () => {
    const p = coreSpawn(["/bin/sleep", "300"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: childEnv() });
    pids.push(p.pid);
    const real = (await readProcId(p.pid)) as { pid: number; start: string; cmd: string };
    return { p, real };
  };

  test.skipIf(unixOnly)("no `launched`, a `spawned` pid whose process started when the record says and whose command line is the one spawned: it is ended", async () => {
    const dd = makeDataDir("sp1-");
    dirs.push(dd);
    const id = newId();
    const { p, real } = await spawnSleep();
    writeSpawnedLog(dd, id, p.pid, real.cmd);
    expect(readAgentProcId(dd, id)).toBeNull(); // the identity the host records was never written
    expect((await endHostLeftovers(dd, id, { termWaitMs: 2000 })).kind).toBe("ended");
    await p.exited;
    expect(pidAlive(p.pid)).toBe(false);
  });

  test.skipIf(unixOnly)("another command line, or a start time far from the record, is another process that has the number now: not signalled", async () => {
    const dd = makeDataDir("sp2-");
    dirs.push(dd);
    const { p, real } = await spawnSleep();
    const other = newId();
    writeSpawnedLog(dd, other, p.pid, "claude --resume x");
    expect((await endHostLeftovers(dd, other, { unverifiedWaitMs: 100 })).kind).toBe("gone");
    const later = newId();
    writeSpawnedLog(dd, later, p.pid, real.cmd, Date.now() + 60 * 60 * 1000); // the record is an hour after this process started
    expect((await endHostLeftovers(dd, later, { unverifiedWaitMs: 100 })).kind).toBe("gone");
    expect(pidAlive(p.pid)).toBe(true);
  });

  test("with `launched` the recorded identity is used, and with neither record there is nothing to end", async () => {
    const dd = makeDataDir("sp3-");
    dirs.push(dd);
    const id = newId();
    writeFileSync(hostPaths(dd, id).log, `${JSON.stringify({ seq: 1, at: Date.now(), k: "starting" })}\n`, { mode: 0o600 });
    expect((await endHostLeftovers(dd, id, { table: fakeTable([agentProc()]) })).kind).toBe("gone");
  });

  test.skipIf(unixOnly)("a forced stop of a host that has not logged `launched` ends the spawned agent too", async () => {
    const dd = makeDataDir("sp4-");
    dirs.push(dd);
    const id = newId();
    const { p, real } = await spawnSleep();
    writeSpawnedLog(dd, id, p.pid, real.cmd);
    writeState(dd, id, { host: { pid: 4242, start: T0, cmd: "gone" }, agent: null }); // the host's own process is not there
    const r = await stopHost(dd, id, { force: true, answerWaitMs: 100, exitWaitMs: 100 });
    expect(r.kind).toBe("not-running"); // nothing to ask; its agent is the leftovers' (above)
    expect((await endHostLeftovers(dd, id, { termWaitMs: 2000 })).kind).toBe("ended");
    await p.exited;
  });
});

describe("cleanupHostFiles (P18)", () => {
  function leave(dd: string, id: string): void {
    const p = hostPaths(dd, id);
    for (const f of [p.log, p.launch, p.cancel, p.sock, `${p.state}.4242.tmp`]) writeFileSync(f, "x", { mode: 0o600 });
    writeState(dd, id);
  }

  test.skipIf(unixOnly)("refused while the host is alive", async () => {
    const h = await startRealHost();
    const r = await cleanupHostFiles(h.dd, h.id, { allRunsSettled: true });
    expect(r).toEqual({ kind: "refused", reason: "host-alive" });
    expect(existsSync(hostPaths(h.dd, h.id).log)).toBe(true);
    expect(existsSync(hostPaths(h.dd, h.id).state)).toBe(true);
    await stopHost(h.dd, h.id);
  }, 60_000);

  test("refused while the host is unknown", async () => {
    const dd = makeDataDir("rc1-");
    dirs.push(dd);
    const id = newId();
    leave(dd, id);
    const r = await cleanupHostFiles(dd, id, { allRunsSettled: true, table: fakeTable([hostProc(id)]) });
    expect(r).toEqual({ kind: "refused", reason: "host-unknown" });
    expect(existsSync(hostPaths(dd, id).log)).toBe(true);
  });

  test("a dead host whose runs have not all settled keeps its files", async () => {
    const dd = makeDataDir("rc2-");
    dirs.push(dd);
    const id = newId();
    leave(dd, id);
    const r = await cleanupHostFiles(dd, id, { allRunsSettled: false, table: fakeTable([]) });
    expect(r).toEqual({ kind: "refused", reason: "runs-open" });
    expect(existsSync(hostPaths(dd, id).log)).toBe(true);
  });

  test("a dead host whose runs have settled loses .log, .json, .launch, .sock and a cut-off state write", async () => {
    const dd = makeDataDir("rc3-");
    dirs.push(dd);
    const id = newId();
    leave(dd, id);
    const other = newId();
    leave(dd, other); // another host's files are not touched
    const r = await cleanupHostFiles(dd, id, { allRunsSettled: true, table: fakeTable([]) });
    expect(r.kind).toBe("deleted");
    if (r.kind === "deleted") expect(r.removed.sort()).toEqual([`${id}.cancel`, `${id}.json`, `${id}.json.4242.tmp`, `${id}.launch`, `${id}.log`, `${id}.sock`].sort());
    const p = hostPaths(dd, id);
    for (const f of [p.log, p.state, p.launch, p.cancel, p.sock]) expect(existsSync(f)).toBe(false);
    expect(existsSync(hostPaths(dd, other).log)).toBe(true);
  });

  test("review S53: a dead host whose agent may still be working keeps its files, which are what names that agent", async () => {
    const dd = makeDataDir("rc5-");
    dirs.push(dd);
    const id = newId();
    const launched = `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: 4243, start: T0, cmd: "claude --agent" } })}\n`;
    const files = (): void => {
      leave(dd, id);
      writeFileSync(hostPaths(dd, id).log, launched, { mode: 0o600 });
    };
    for (const agent of [agentProc(), agentProc({ cmd: "another-command" })]) {
      files();
      const r = await cleanupHostFiles(dd, id, { allRunsSettled: true, table: fakeTable([agent]) });
      expect(r).toEqual({ kind: "refused", reason: "agent-alive" });
      expect(existsSync(hostPaths(dd, id).log)).toBe(true);
    }
    // Gone, a zombie, or another process that has the number now: the files go.
    for (const table of [[], [agentProc({ cmd: "<defunct>" })], [agentProc({ start: "2026-02-02T00:00:00Z" })]]) {
      files();
      expect((await cleanupHostFiles(dd, id, { allRunsSettled: true, table: fakeTable(table) })).kind).toBe("deleted");
    }
    files();
    expect((await cleanupHostFiles(dd, id, { allRunsSettled: false, withTask: true, table: fakeTable([agentProc()]) })).kind).toBe("deleted");
  });

  test("review N37: a host log that cannot be read does not say that no agent was started", async () => {
    const { hostAgentGone } = await import("./registry.ts");
    const dd = makeDataDir("rc7-");
    dirs.push(dd);
    const [unreadable, none] = [newId(), newId()];
    mkdirSync(hostPaths(dd, unreadable).log, { recursive: true }); // it opens and then fails to read (EISDIR)
    expect(await hostAgentGone(dd, unreadable, fakeTable([]))).toBe(false);
    expect(await hostAgentGone(dd, none, fakeTable([]))).toBe(true); // no log at all: nothing was started
  });

  test("review N37 (rest): a host log that cannot be read is not 'no agent to end' for endHostLeftovers or a forced stopHost", async () => {
    const { endHostLeftovers } = await import("./registry.ts");
    const dd = makeDataDir("rc8-");
    dirs.push(dd);
    const id = newId();
    mkdirSync(hostPaths(dd, id).log, { recursive: true }); // it opens and then fails to read (EISDIR)
    const none = newId(); // no log at all: nothing was started, so there is nothing to end
    expect((await endHostLeftovers(dd, none, { table: fakeTable([]) })).kind).toBe("gone");
    const left = await endHostLeftovers(dd, id, { table: fakeTable([]), unverifiedWaitMs: 0 });
    expect(left).toEqual({ kind: "still-there", reason: "lookup-failed" });
    // A forced end of its host: the host is ended, the agent could not be looked for, so the end is `released`, not `ended`.
    writeState(dd, id);
    const table = fakeTable([hostProc(id)]);
    expect(await stopHost(dd, id, { force: true, table, answerWaitMs: 100, exitWaitMs: 100 })).toEqual({ kind: "released" });
  });

  test("with the task, the runs need not have settled; an alive host is still refused", async () => {
    const dd = makeDataDir("rc4-");
    dirs.push(dd);
    const id = newId();
    leave(dd, id);
    expect(await cleanupHostFiles(dd, id, { allRunsSettled: false, withTask: true, table: fakeTable([hostProc(id)]) })).toEqual({ kind: "refused", reason: "host-unknown" });
    const r = await cleanupHostFiles(dd, id, { allRunsSettled: false, withTask: true, table: fakeTable([]) });
    expect(r.kind).toBe("deleted");
    expect(existsSync(hostPaths(dd, id).log)).toBe(false);
  });
});

// §3.5 rule 4: an agent that cannot be verified is waited for, up to `unverifiedWaitMs` (90 s). A log that cannot be read (an
// EMFILE, a log that is not a file) says nothing about the agent, so it gets the same wait, spent reading the log again, not an
// answer at once: the launcher and a restart that passed a wait would go ahead beside an agent that may still be working.
describe("review N56: endHostLeftovers spends the unverifiedWaitMs wait on a host log it cannot read", () => {
  const startingLog = `${JSON.stringify({ seq: 1, at: Date.now(), k: "starting" })}\n`;
  const launchedLog = `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: 4243, start: T0, cmd: "claude --agent" } })}\n`;

  test("review N56: a host log that stays unreadable is not answered before unverifiedWaitMs is spent, then the answer is still-there", async () => {
    const dd = makeDataDir("n56a-");
    dirs.push(dd);
    const id = newId();
    mkdirSync(hostPaths(dd, id).log, { recursive: true }); // it opens and then fails to read (EISDIR), for the whole wait
    const BUDGET = 800;
    const started = Date.now();
    const left = await endHostLeftovers(dd, id, { table: fakeTable([agentProc()]), unverifiedWaitMs: BUDGET, pollMs: 50 });
    const waited = Date.now() - started;
    // The whole budget (less a timer's granularity) went by before the answer.
    expect(waited).toBeGreaterThanOrEqual(BUDGET * 0.95);
    expect(left).toEqual({ kind: "still-there", reason: "lookup-failed" });
  });

  test("review N56: a host log that becomes readable within unverifiedWaitMs is read again, and the answer follows what it says", async () => {
    const dd = makeDataDir("n56b-");
    dirs.push(dd);
    const cases: Array<{ log: string; answer: EndVerifiedResult; signals: Array<[number, string]> }> = [
      // The host never started an agent: nothing to end.
      { log: startingLog, answer: { kind: "gone" }, signals: [] },
      // Its agent is there and all three checks match: it is ended, which only a read of the log can have said. POSIX: SIGTERM,
      // which the fake ignores, then SIGKILL. Windows: one verified kill, with no SIGKILL step to count (process-tree.test.ts, S32).
      process.platform === "win32"
        ? { log: launchedLog, answer: { kind: "ended", descendants: 0, killed: 0 }, signals: [[4243, "taskkill"]] }
        : { log: launchedLog, answer: { kind: "ended", descendants: 0, killed: 1 }, signals: [[4243, "SIGTERM"], [4243, "SIGKILL"]] },
    ];
    for (const c of cases) {
      const id = newId();
      const file = hostPaths(dd, id).log;
      mkdirSync(file, { recursive: true }); // unreadable (EISDIR) when the call starts
      let readable = false;
      // The wait's own pause (the `sleep` seam of EndLeftoversOptions): the call has found the log unreadable and waits, and
      // the log becomes readable now, the way an EMFILE passes.
      const sleep = async (ms: number): Promise<void> => {
        if (!readable) {
          readable = true;
          rmdirSync(file);
          writeFileSync(file, c.log, { mode: 0o600 });
        }
        await Bun.sleep(Math.min(ms, 20));
      };
      const table = fakeTable([agentProc()]);
      const left = await endHostLeftovers(dd, id, { table, unverifiedWaitMs: 3_000, pollMs: 20, termWaitMs: 100, sleep });
      expect(left).toEqual(c.answer);
      expect(readable).toBe(true); // the answer came after a wait that began on the unreadable log
      expect(table.signals).toEqual(c.signals);
    }
  }, 20_000);
});

describe("findHostsOfTask: hosts whose task can't be told", () => {
  test.skipIf(unixOnly)("owned by state or launch; unreadable state, an unreadable launch and a fresh log with neither are ambiguous; an old log is nobody's", async () => {
    const dd = makeDataDir("rf-");
    dirs.push(dd);
    const [owned, byLaunch, other, badState, badLaunch, freshLog, oldLog] = [newId(), newId(), newId(), newId(), newId(), newId(), newId()];
    writeState(dd, owned, { taskId: "t" });
    writeState(dd, other, { taskId: "someone-else" });
    writeFileSync(hostPaths(dd, byLaunch).launch, JSON.stringify({ taskId: "t" }), { mode: 0o600 });
    writeState(dd, badState, {}, 0o644); // not ours to trust
    writeFileSync(hostPaths(dd, badLaunch).launch, "not json", { mode: 0o600 });
    writeFileSync(hostPaths(dd, freshLog).log, "", { mode: 0o600 }); // the host has deleted .launch and not yet written .json
    writeFileSync(hostPaths(dd, oldLog).log, "", { mode: 0o600 });
    ageFile(hostPaths(dd, oldLog).log, 120);
    const r = await findHostsOfTask(dd, "t");
    expect(r.owned.sort()).toEqual([owned, byLaunch].sort());
    expect(r.ambiguous.sort()).toEqual([badState, badLaunch, freshLog].sort());
  });
});
