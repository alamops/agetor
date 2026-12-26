// The host as a real process (detached, through coreSpawn): its memory with output nobody reads, a
// 32 MB line, a reader that is slow or late, and survival of its launcher being killed
// (docs/plans/agent-host-claude-sdk.md §3.1 rules 1 and 5, F1, T11 acceptance).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "ahp-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { coreSpawn, childEnv } = await import("../core-spawn.ts");
const { forEachHostRecord, readHostLog } = await import("./log.ts");
const { hostPaths } = await import("./paths.ts");
const { parseEndpoint } = await import("./protocol.ts");
const { TestClient, catArgv, fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readState, rssMb, startRssSampler, startHostProcess, waitUntil, writeLaunchFile, HOST_MAIN } =
  await import("./host-test-util.ts");

const dirs: string[] = [ROOT];
const pids: number[] = []; // processes this file started, ended in afterAll by pid only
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

function logSize(dd: string, id: string): number {
  try {
    return statSync(hostPaths(dd, id).log).size;
  } catch {
    return 0;
  }
}

describe("a host as a real process", () => {
  test("40 MB of output with no reader adds less than 60 MB to the host, and every line is in the log", async () => {
    const dd = makeDataDir("ahm-");
    dirs.push(dd);
    const id = newId();
    const TOTAL = 40 * 1024 * 1024;
    // The agent writes nothing until `go` exists and stays until `may-exit` does, so the sampler runs from before the first byte to
    // after the last, however long it takes to start (a PowerShell on a Windows runner) or the output takes to flow. The gate also
    // keeps the host's start-up out of the measure: on Windows the host reads the agent's identity through a PowerShell (about
    // 600 ms) before it starts reading the agent's stdout, and a pipe there has no back-pressure, so an agent that writes 20 MB at
    // once has it held in the host's memory meanwhile (measured: a jump to about 108 MB before the first line is in the log).
    const go = path.join(dd, "go");
    const mayExit = path.join(dd, "may-exit");
    writeLaunchFile(dd, makeLaunch(id, { mode: "server", argv: fakeAgentArgv("spam", String(TOTAL), "100", mayExit, go) }));
    const host = startHostProcess(dd, id, FAST_ENV);
    pids.push(host.pid);
    // The host reads the agent's stdout from the moment `launched` is in the log. The append-only log is watched, not the state
    // file: on a Windows runner the state file once never named the agent within 30 s (its rewrite is a rename over a file this
    // test was polling), while the log always has the record.
    const launched = (): boolean => {
      let seen = false;
      try {
        forEachHostRecord(hostPaths(dd, id).log, (rec) => {
          if (rec.k === "launched") seen = true;
        });
      } catch {
        /* no log yet */
      }
      return seen;
    };
    await waitUntil(() => existsSync(hostPaths(dd, id).state) && launched(), 30_000, "the agent's `launched` record");
    const sampler = startRssSampler(host.pid, 40);
    await sampler.ready;
    await new Promise((r) => setTimeout(r, 400));
    const idle = sampler.now();
    writeFileSync(go, "");
    // 40 MB of 99-character lines makes a log bigger than 40 MB (each record wraps its line in JSON).
    await waitUntil(() => logSize(dd, id) > TOTAL, 60_000, "the output in the log");
    await waitUntil(() => sampler.now().samples - idle.samples > 5, 30_000, "six samples after the start");
    writeFileSync(mayExit, "");
    await host.exited;
    const { peakMb: peak, samples } = await sampler.done;
    expect(samples - idle.samples).toBeGreaterThan(5); // the sampler really sampled while output was flowing
    expect(idle.peakMb).toBeGreaterThan(10);
    // What it grew by, not what it is: the runtime alone is 47 MB on Linux and Windows and up to 80 MB on a Mac. It grows by about
    // 15 MB, and one that held all the output by more than that output.
    expect({ grewBelow60: peak - idle.peakMb < 60, idle: idle.peakMb, peak }).toMatchObject({ grewBelow60: true });
    // nothing was lost: 40 MB of 'x' lines (99 x + newline each) is in the log, ending with the exit record
    let bytes = 0;
    let lines = 0;
    let last = "";
    const r = forEachHostRecord(hostPaths(dd, id).log, (rec) => {
      last = rec.k;
      if (rec.k === "out") {
        bytes += rec.line.length + 1;
        lines += 1;
      }
    });
    expect(r.torn).toBe(false);
    expect(r.corrupt).toBe(0);
    expect(last).toBe("exit");
    expect(bytes).toBe(TOTAL);
    expect(lines).toBe(Math.ceil(TOTAL / 100));
  }, 120_000);

  test("a claude-sdk host carries the Agent SDK and has its own bound: it is the only kind that does", async () => {
    // acp, oneshot and server hosts never load the SDK (the test above holds what they grow by); this one loads it at start and is measured with a turn through the Claude stub.
    const { buildClaudeLaunch } = await import("../claude-sdk-options.ts");
    const { claudeStubEnv, claudeStubPath } = await import("../fixtures/claude/index.ts");
    const { makeStubDirs } = await import("../fixtures/claude/claude-stub-test-util.ts");
    const dd = makeDataDir("ahk-");
    dirs.push(dd);
    const stub = makeStubDirs(dd, "stub");
    const id = newId();
    const sessionId = crypto.randomUUID();
    const launch = makeLaunch(id, {
      mode: "claude-sdk",
      argv: [claudeStubPath()],
      cwd: stub.cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...claudeStubEnv({ configDir: stub.configDir, log: stub.logFile }) },
      claude: buildClaudeLaunch({ mode: "ask", model: "claude-haiku-stub", effort: null, session: { id: sessionId, resume: false }, configDir: stub.configDir, claudeBin: claudeStubPath(), claudeVersion: "2.1.339" }),
      first: { msg: crypto.randomUUID(), text: "hello" },
    });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, FAST_ENV);
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 30_000, "state file");
    const atStart = await rssMb(host.pid);
    let peak = atStart;
    const c = await TestClient.connect(readState(dd, id).endpoint);
    c.hello(launch.key, 0);
    while (!c.records().some((r) => r.k === "turn")) {
      peak = Math.max(peak, await rssMb(host.pid));
      await new Promise((r) => setTimeout(r, 40));
    }
    peak = Math.max(peak, await rssMb(host.pid));
    c.cmd("end", "stop");
    await c.waitRecord((r) => r.k === "exit", 20_000, "the agent's exit record");
    await host.exited;
    c.close();
    expect(atStart).toBeGreaterThan(10);
    // measured: about 68 MB at start, about 146 MB at the peak once the SDK is loaded and a turn has run
    expect(atStart).toBeLessThan(150);
    expect(peak).toBeLessThan(220);
  }, 120_000);

  test("a reader that connects late is fed the whole log from the file, in order, with no gaps", async () => {
    const dd = makeDataDir("ahl-");
    dirs.push(dd);
    const id = newId();
    // The agent stays until the reader has the output: a host whose agent has exited flushes only a reader that already said hello, so a
    // connection made too late for that gets nothing (the core then reads the log file itself).
    const gate = path.join(dd, "agent-may-exit");
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("spam", String(3 * 1024 * 1024), "200", gate) });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, { ...FAST_ENV, AGETOR_HOST_EXIT_FLUSH_MS: "20000" });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const state = readState(dd, id);
    // late: the output is in the log file before the reader says hello
    const outLines = Math.ceil((3 * 1024 * 1024) / 200);
    await waitUntil(() => readHostLog(hostPaths(dd, id).log).records.filter((r) => r.k === "out").length >= outLines, 60_000, "the output in the log");
    const c = await TestClient.connect(state.endpoint);
    c.hello(launch.key, 0);
    await waitUntil(() => c.records().filter((r) => r.k === "out").length >= outLines, 60_000, "the output over the socket");
    writeFileSync(gate, "");
    await c.waitRecord((r) => r.k === "exit", 60_000, "exit record over the socket");
    const seqs = c.records().map((r) => r.seq);
    expect(seqs.length).toBeGreaterThan(10_000);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    await host.exited;
    expect(seqs.length).toBe(readHostLog(hostPaths(dd, id).log).records.length);
    c.close();
  }, 120_000);

  test("a connected reader that has stopped reading never stalls the log or the agent", async () => {
    const dd = makeDataDir("ahs-");
    dirs.push(dd);
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("spam", String(8 * 1024 * 1024), "100") });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, FAST_ENV);
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const state = readState(dd, id);
    // a raw client that says hello and then never reads (its receive buffer fills up)
    let stuck: Bun.Socket<undefined> | null = null;
    // The state's endpoint: a unix socket, or loopback TCP on Windows.
    const ep = parseEndpoint(state.endpoint)!;
    const handlers = { data() {}, open() {} };
    stuck = ep.kind === "unix" ? await Bun.connect({ unix: ep.path, socket: handlers }) : await Bun.connect({ hostname: ep.host, port: ep.port, socket: handlers });
    stuck.pause?.();
    stuck.write(`${JSON.stringify({ t: "hello", v: 1, key: launch.key, afterSeq: 0 })}\n`);
    await host.exited; // the host finished: it did not wait for the reader
    const recs = readHostLog(hostPaths(dd, id).log).records;
    expect(recs.at(-1)).toMatchObject({ k: "exit", code: 0 });
    expect(recs.filter((r) => r.k === "out")).toHaveLength(Math.ceil((8 * 1024 * 1024) / 100));
    stuck.end();
  }, 120_000);

  test("a 32 MB single line is accepted, recorded whole, and delivered whole to a reader", async () => {
    const dd = makeDataDir("ahb-");
    dirs.push(dd);
    const id = newId();
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("bigline", String(32 * 1024 * 1024)) });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, { ...FAST_ENV, AGETOR_HOST_EXIT_FLUSH_MS: "20000" });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const c = await TestClient.connect(readState(dd, id).endpoint);
    c.hello(launch.key, 0);
    const big = await c.waitRecord((r) => r.k === "out", 60_000, "the 32 MB record over the socket");
    expect((big as { line: string }).line.length).toBe(32 * 1024 * 1024);
    await c.waitRecord((r) => r.k === "exit", 20_000);
    await host.exited;
    const recs = readHostLog(hostPaths(dd, id).log).records.filter((r) => r.k === "out");
    expect(recs).toHaveLength(1);
    expect((recs[0] as { line: string }).line.length).toBe(32 * 1024 * 1024);
    c.close();
  }, 120_000);

  test("a 70M-character line of quotes (140 MB once escaped) is cut into records that fit, and a reader gets all of it and the records after it", async () => {
    const dd = makeDataDir("ahq-");
    dirs.push(dd);
    const id = newId();
    const N = 70 * 1024 * 1024;
    const launch = makeLaunch(id, { mode: "server", argv: fakeAgentArgv("bigline", String(N), '"', "tail") });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, { ...FAST_ENV, AGETOR_HOST_EXIT_FLUSH_MS: "60000" });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const c = await TestClient.connect(readState(dd, id).endpoint);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "exit", 100_000, "the exit record, after the big line, over the socket");
    const outs = c.records().filter((r) => r.k === "out") as Array<{ line: string }>;
    const quotes = outs.filter((r) => r.line !== "after");
    expect(quotes.length).toBeGreaterThanOrEqual(6); // 70M chars in pieces of at most 12M
    expect(Math.max(...quotes.map((r) => r.line.length))).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(quotes.reduce((n, r) => n + r.line.length, 0)).toBe(N);
    expect(quotes.every((r) => /^"+$/.test(r.line))).toBe(true);
    expect(outs.at(-1)!.line).toBe("after"); // the record after the long line was not held back
    // and the seq numbers are whole: nothing was skipped while feeding from the file
    const seqs = c.records().map((r) => r.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    await host.exited;
    c.close();
  }, 170_000);

  test("a 32 MB command line to the agent is accepted too (acp)", async () => {
    const dd = makeDataDir("ahc-");
    dirs.push(dd);
    const id = newId();
    const launch = makeLaunch(id, { mode: "acp", argv: catArgv(), acp: { autoReply: { kind: "none" }, redact: [] } });
    writeLaunchFile(dd, launch);
    const host = startHostProcess(dd, id, { ...FAST_ENV, AGETOR_HOST_EXIT_FLUSH_MS: "20000" });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const c = await TestClient.connect(readState(dd, id).endpoint);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "launched", 20_000);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "s", text: "z".repeat(32 * 1024 * 1024) } });
    c.cmd("big", "stdin-line", { line });
    const echoed = await c.waitRecord((r) => r.k === "out", 60_000, "cat's echo of the 32 MB line");
    expect((echoed as { line: string }).line.length).toBe(line.length);
    const sent = await c.waitRecord((r) => r.k === "sent", 20_000);
    expect(sent).toMatchObject({ rpc: 1, method: "session/prompt", session: "s" });
    expect(JSON.stringify(sent).length).toBeLessThan(300); // no body
    c.cmd("stop", "stop");
    await host.exited;
    c.close();
  }, 120_000);
});

describe("the host outlives its launcher", () => {
  test("SIGKILL of the launcher leaves the host and its agent running; a new connection continues and the agent's exit is recorded", async () => {
    if (process.platform === "win32") return;
    const dd = makeDataDir("ahk-");
    dirs.push(dd);
    const id = newId();
    const launch = makeLaunch(id, {
      mode: "server",
      argv: ["/bin/bash", "-c", 'echo up; sleep 2; echo down; exit 5'],
    });
    writeLaunchFile(dd, launch);
    // A throwaway launcher: a bun process that starts the host detached and then idles, like the
    // core that launched it. The test records its pid and kills it by that pid.
    const helper = path.join(dd, "launcher.ts");
    writeFileSync(
      helper,
      `import { childEnv, coreSpawn } from ${JSON.stringify(path.resolve(import.meta.dir, "../core-spawn.ts"))};
const host = coreSpawn([process.execPath, ${JSON.stringify(HOST_MAIN)}, "--data-dir", ${JSON.stringify(dd)}, "--id", ${JSON.stringify(id)}], {
  stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, cwd: ${JSON.stringify(dd)},
  env: childEnv({ AGETOR_HOST_TMP_BASE: ${JSON.stringify(dd)}, AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" }),
});
host.unref();
console.log("host:" + host.pid);
setInterval(() => {}, 1000);
`,
    );
    const launcher = coreSpawn([process.execPath, helper], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: childEnv() });
    pids.push(launcher.pid);
    const reader = (launcher.stdout as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!/host:\d+/.test(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const hostPid = Number(/host:(\d+)/.exec(text)![1]);
    pids.push(hostPid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 20_000, "state file");
    const state = readState(dd, id);
    expect(state.host.pid).toBe(hostPid);
    await waitUntil(() => readState(dd, id).agent, 10_000, "agent in the state file");
    const agentPid = readState(dd, id).agent!.pid;
    expect(pidAlive(agentPid)).toBe(true);

    // kill the launcher (our own helper, by its recorded pid)
    process.kill(launcher.pid, "SIGKILL");
    await launcher.exited;
    expect(pidAlive(launcher.pid)).toBe(false);

    // the host and its agent are still there, and the host takes a new connection
    expect(pidAlive(hostPid)).toBe(true);
    expect(pidAlive(agentPid)).toBe(true);
    const c = await TestClient.connect(state.endpoint);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "launched", 10_000);
    c.cmd("after-kill", "stdin-line", { line: "x" });
    await waitUntil(() => c.acks().includes("after-kill"), 10_000, "ack after the launcher died");
    const exit = await c.waitRecord((r) => r.k === "exit", 20_000, "the agent's exit record");
    expect(exit).toMatchObject({ code: 5, signal: null });
    const outs = c.records().filter((r) => r.k === "out").map((r) => (r as { line: string }).line);
    expect(outs).toEqual(["up", "down"]);
    // and the host goes after the exit record is written
    await waitUntil(() => !pidAlive(hostPid), 10_000, "host to exit");
    c.close();
  }, 120_000);
});
