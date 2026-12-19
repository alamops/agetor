// POSIX-only test suite (compiled binaries run as hosts, signals by pid, a /bin/bash agent). Windows
// is covered by the injected-seam tests (runtime-copy.test.ts, entry.test.ts) and by the T02 gate script.
//
// The host in every runtime the plan lists (T13, F1, C11): a compiled binary re-run as a detached host
// survives SIGKILL of the launcher that started it and the replacement of its own file, and takes a new
// connection that continues the same child; the compiled CLI serves as the host through `__agent-host`,
// also from a renamed copy; `daemon/agent-host.js` runs from an empty folder.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv, rmTestRoot } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "ahr-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { childEnv, coreSpawn } = await import("../core-spawn.ts");
const { hostPaths } = await import("./paths.ts");
const { prepareHostRuntime, hostRuntimePath, runtimeDiscriminator } = await import("./runtime-copy.ts");
const { resolveHostCommand } = await import("./entry.ts");
const { buildClaudeLaunch } = await import("../claude-sdk-options.ts");
const { claudeStubEnv, claudeStubPath } = await import("../fixtures/claude/index.ts");
const { makeStubDirs } = await import("../fixtures/claude/claude-stub-test-util.ts");
const { TestClient, fakeAgentArgv, makeDataDir, makeLaunch, newId, pidAlive, readState, waitUntil, writeLaunchFile } = await import("./host-test-util.ts");

const WIN = process.platform === "win32";
const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const HOST_MAIN = path.join(import.meta.dir, "main.ts");
const FAST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };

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

async function run(argv: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const proc = coreSpawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd, env: childEnv() });
  const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text()]);
  return { code: await proc.exited, out, err };
}

async function compile(entry: string, outfile: string): Promise<void> {
  const r = await run([process.execPath, "build", "--compile", entry, "--outfile", outfile], path.dirname(outfile));
  if (r.code !== 0) throw new Error(`compile failed: ${r.err}${r.out}`);
}

/** Starts `argv` detached from a throwaway launcher (a bun process that idles afterwards, like the core). Returns both pids. */
async function startFromLauncher(dd: string, argv: string[], env: Record<string, string>): Promise<{ launcherPid: number; hostPid: number; launcherExited: Promise<number | null> }> {
  const helper = path.join(dd, "launcher.ts");
  writeFileSync(
    helper,
    `import { childEnv, coreSpawn } from ${JSON.stringify(path.join(import.meta.dir, "..", "core-spawn.ts"))};
const host = coreSpawn(${JSON.stringify(argv)}, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, cwd: ${JSON.stringify(dd)}, env: childEnv(${JSON.stringify(env)}) });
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
  return { launcherPid: launcher.pid, hostPid, launcherExited: launcher.exited };
}

/** The F1 scenario on a host started by `argv`: SIGKILL the launcher by its pid, then connect and continue the same child. */
async function survivesLauncherKill(dd: string, id: string, argv: string[], between?: () => void): Promise<void> {
  // an ACP agent answers what it is sent, so a request sent after the launcher died shows that the same child still serves
  const launch = makeLaunch(id, { mode: "acp", argv: fakeAgentArgv("acp"), cwd: dd, acp: { autoReply: { kind: "none" }, redact: [] } });
  writeLaunchFile(dd, launch);
  const { launcherPid, hostPid, launcherExited } = await startFromLauncher(dd, argv, { AGETOR_HOST_TMP_BASE: dd, ...FAST_ENV });
  await waitUntil(() => existsSync(hostPaths(dd, id).state), 30_000, "state file");
  const state = readState(dd, id);
  await waitUntil(() => readState(dd, id).agent !== null, 15_000, "the agent in the state file");
  const agentPid = readState(dd, id).agent!.pid;
  expect(pidAlive(hostPid)).toBe(true);
  expect(state.host.pid).toBe(hostPid);

  process.kill(launcherPid, "SIGKILL"); // our own launcher, by its recorded pid
  await launcherExited;
  expect(pidAlive(launcherPid)).toBe(false);
  between?.();

  expect(pidAlive(hostPid)).toBe(true);
  expect(pidAlive(agentPid)).toBe(true);
  const c = await TestClient.connect(state.endpoint);
  c.hello(launch.key, 0);
  await c.waitRecord((r) => r.k === "launched", 10_000, "launched");
  c.cmd("after-kill", "stdin-line", { line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
  await waitUntil(() => c.acks().includes("after-kill"), 10_000, "ack after the launcher died");
  const answer = await c.waitRecord((r) => r.k === "out" && (r as { line: string }).line.includes("protocolVersion"), 20_000, "the agent's answer");
  expect(JSON.parse((answer as { line: string }).line)).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
  expect(pidAlive(agentPid)).toBe(true);
  c.cmd("end", "stop");
  await c.waitRecord((r) => r.k === "exit", 20_000, "the agent's exit record");
  await waitUntil(() => !pidAlive(hostPid), 10_000, "host to exit");
  c.close();
}

describe("F1: a compiled binary as a detached host", () => {
  test.skipIf(WIN)("a compiled entry that calls hostMain survives SIGKILL of its launcher and the replacement of its own file, and takes a new connection", async () => {
    const dd = makeDataDir("ahf-");
    dirs.push(dd);
    const entry = path.join(dd, "host-entry.ts");
    writeFileSync(entry, `import { hostMain } from ${JSON.stringify(HOST_MAIN)};\nprocess.exit(await hostMain(process.argv.slice(2)));\n`);
    const bin = path.join(dd, "compiled-host");
    await compile(entry, bin);
    const id = newId();
    await survivesLauncherKill(dd, id, [bin, "--data-dir", dd, "--id", id], () => {
      // an update replaces the binary on disk while the host runs
      rmSync(bin);
      writeFileSync(bin, "not a program any more");
    });
  }, 120_000);
});

describe("the compiled CLI as the host (C11)", () => {
  test.skipIf(WIN)("agetor __agent-host, in a renamed runtime copy, is found by resolveHostCommand, survives its launcher and continues the same child", async () => {
    const dd = makeDataDir("ahc-");
    dirs.push(dd);
    const cli = path.join(dd, "agetor");
    await compile(path.join(REPO, "src", "cli", "index.ts"), cli);
    expect(statSync(cli).size).toBeGreaterThan(1_000_000);

    // resolve the way the compiled CLI would: its main module is in Bun's virtual file system
    const id = newId();
    const cmd = resolveHostCommand({ dataDir: dd, id, execPath: cli, mainPath: "/$bunfs/root/agetor", moduleDir: "/$bunfs/root" });
    expect(cmd.source).toBe("compiled-cli");
    // the Windows launch copies the runtime to <dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe and runs that copy
    const exe = await prepareHostRuntime({ dataDir: dd, runtimePath: cmd.argv[0]!, buildId: "build-1", platform: "win32" });
    expect(exe).toBe(hostRuntimePath(dd, "build-1", runtimeDiscriminator(statSync(cli))));
    expect(path.basename(exe)).toBe("agetor-host.exe");
    expect(readFileSync(exe).equals(readFileSync(cli))).toBe(true);
    await survivesLauncherKill(dd, id, [exe, ...cmd.argv.slice(1)], () => {
      rmSync(cli); // the installed binary goes (an update); the copy keeps serving
    });
  }, 120_000);

  test.skipIf(WIN)("the dispatch: __agent-host takes its own arguments, fails with a clear line and exit 2 on bad ones, and is not in the help", async () => {
    const cli = path.join(REPO, "src", "cli", "index.ts");
    const noArgs = await run([process.execPath, cli, "__agent-host"], REPO);
    expect(noArgs.code).toBe(2);
    expect(noArgs.err).toContain("agent host: missing --data-dir");
    const badId = await run([process.execPath, cli, "__agent-host", "--data-dir", ROOT, "--id", "nope"], REPO);
    expect(badId.code).toBe(2);
    expect(badId.err).toContain("agent host: missing or invalid --id");
    for (const help of [["--help"], ["help"]]) {
      const r = await run([process.execPath, cli, ...help], REPO);
      expect(r.out).not.toContain("__agent-host");
      expect(r.out).not.toContain("agent-host");
    }
  }, 60_000);
});

describe("daemon/agent-host.js", () => {
  test.skipIf(WIN)("runs from an empty folder with no node_modules, holds no database or API module, and serves a fake agent", async () => {
    const built = path.join(ROOT, "daemon-out");
    const build = await run([process.execPath, path.join(REPO, "scripts", "build-daemon-bundle.ts"), "--out", built], REPO);
    expect(build.code, build.err + build.out).toBe(0);
    const bundle = path.join(built, "agent-host.js");
    const text = readFileSync(bundle, "utf8");
    // One self-contained file (F26). The imports are read from the syntax, not from the text, so the claude SDK
    // may be bundled in: its code-generation strings mention `require("...")` without ever calling it.
    const scanned = new Bun.Transpiler({ loader: "js" }).scan(text).imports;
    expect(scanned.length).toBeGreaterThan(0);
    const bare = (p: string): string => p.replace(/^node:/, "");
    // only Node and Bun built-ins are imported, by whatever route (static import, require call, dynamic import)
    expect(scanned.filter((i) => !i.path.startsWith("bun:") && !builtinModules.includes(bare(i.path))).map((i) => `${i.kind} ${i.path}`)).toEqual([]);
    // nothing names a package path or a file next to the bundle
    expect(scanned.filter((i) => i.path.startsWith(".") || i.path.startsWith("/") || i.path.startsWith("@") || i.path.includes("node_modules")).map((i) => i.path)).toEqual([]);
    // the SDK's native binaries are separate packages that are never installed with the app: the bundle must not
    // name one, as an import or as a name it would look up at run time
    expect(text).not.toMatch(/claude-agent-sdk-/);
    for (const needle of ["bun:sqlite", "agetor.sqlite", "ROUTE_POLICY", "db-async"]) expect(text).not.toContain(needle);
    expect(readdirSync(built)).toContain("agent-host.js");

    // an empty folder: only the bundle, no node_modules, no repo files, no package.json
    const empty = mkdtempSync(path.join(tmpdir(), "ahe-"));
    dirs.push(empty);
    copyFileSync(bundle, path.join(empty, "agent-host.js"));
    expect(readdirSync(empty)).toEqual(["agent-host.js"]);
    const dd = makeDataDir("ahd-");
    dirs.push(dd);
    const id = newId();
    // The agent waits for this file before it exits: a host whose agent has ended (and no core is connected) closes its socket at
    // once, so without the gate a slow runner could find the socket gone before the test connects.
    const gate = path.join(dd, "agent-may-exit");
    const launch = makeLaunch(id, { mode: "oneshot", argv: fakeAgentArgv("oneshot", "3", gate), first: { msg: "m1", text: "ping" } });
    writeLaunchFile(dd, launch);
    const host = coreSpawn([process.execPath, path.join(empty, "agent-host.js"), "--data-dir", dd, "--id", id], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      cwd: empty,
      env: childEnv({ AGETOR_HOST_TMP_BASE: dd, ...FAST_ENV }),
    });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 30_000, "state file from the bundle");
    const state = readState(dd, id);
    expect(state.id).toBe(id);
    expect(state.host.pid).toBe(host.pid);
    const c = await TestClient.connect(state.endpoint);
    c.hello(launch.key, 0);
    await c.waitRecord((r) => r.k === "launched", 10_000, "launched");
    writeFileSync(gate, "");
    const exit = await c.waitRecord((r) => r.k === "exit", 20_000, "the agent's exit record");
    expect(exit).toMatchObject({ code: 3 });
    expect(c.records().some((r) => r.k === "out" && (r as { line: string }).line === "got:ping")).toBe(true);
    expect(await host.exited).toBe(0);
    c.close();
    expect(existsSync(path.join(empty, "node_modules"))).toBe(false);
    expect(readdirSync(empty)).toEqual(["agent-host.js"]);
  }, 120_000);

  test.skipIf(WIN)("a claude-sdk host runs from the same empty folder: the lazy local import is inlined, and a turn goes through the Claude stub", async () => {
    const built = path.join(ROOT, "daemon-out-sdk");
    const build = await run([process.execPath, path.join(REPO, "scripts", "build-daemon-bundle.ts"), "--out", built], REPO);
    expect(build.code, build.err + build.out).toBe(0);
    const bundle = path.join(built, "agent-host.js");
    const text = readFileSync(bundle, "utf8");
    // `main.ts` loads `claude-sdk-mode.ts` and `claude-usage.ts` with a dynamic import of a local file; the bundle
    // must hold them, so no import of a file or package is left in it
    const scanned = new Bun.Transpiler({ loader: "js" }).scan(text).imports;
    expect(scanned.filter((i) => i.path.startsWith(".") || i.path.startsWith("/") || i.path.startsWith("@") || i.path.includes("node_modules")).map((i) => i.path)).toEqual([]);
    expect(text).toContain("claude_code"); // the mode's own text is in the file

    const empty = mkdtempSync(path.join(tmpdir(), "ahs-"));
    dirs.push(empty);
    copyFileSync(bundle, path.join(empty, "agent-host.js"));
    const dd = makeDataDir("ahk-");
    dirs.push(dd);
    const stub = makeStubDirs(dd, "stub");
    const id = newId();
    const msg = crypto.randomUUID();
    const launch = makeLaunch(id, {
      mode: "claude-sdk",
      argv: [claudeStubPath()],
      cwd: stub.cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...claudeStubEnv({ configDir: stub.configDir, log: stub.logFile }) },
      claude: buildClaudeLaunch({ mode: "ask", model: "claude-haiku-stub", effort: null, session: { id: crypto.randomUUID(), resume: false }, configDir: stub.configDir, claudeBin: claudeStubPath(), claudeVersion: "2.1.339" }),
      first: { msg, text: "ping" },
    });
    writeLaunchFile(dd, launch);
    const host = coreSpawn([process.execPath, path.join(empty, "agent-host.js"), "--data-dir", dd, "--id", id], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      cwd: empty,
      env: childEnv({ AGETOR_HOST_TMP_BASE: dd, ...FAST_ENV }),
    });
    pids.push(host.pid);
    await waitUntil(() => existsSync(hostPaths(dd, id).state), 30_000, "state file from the bundle");
    const c = await TestClient.connect(readState(dd, id).endpoint);
    c.hello(launch.key, 0);
    const turn = await c.waitRecord((r) => r.k === "turn", 30_000, "a turn record");
    expect(turn).toMatchObject({ uuids: [msg], ok: true });
    expect(c.records().some((r) => r.k === "launched")).toBe(true);
    c.cmd("end", "stop");
    await c.waitRecord((r) => r.k === "exit", 20_000, "the exit record");
    expect(await host.exited).toBe(0);
    c.close();
    expect(readdirSync(empty)).toEqual(["agent-host.js"]);
  }, 120_000);
});
