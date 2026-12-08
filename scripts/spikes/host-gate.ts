#!/usr/bin/env bun
// T02, the host gate (docs/plans/agent-host-claude-sdk.md section 4, row T02): proves on THIS machine,
// Windows first, that the agent host's building blocks work before anything depends on them. Run it from a
// checkout:
//
//   bun scripts/spikes/host-gate.ts              every row
//   bun scripts/spikes/host-gate.ts --only a,d   some rows
//   bun scripts/spikes/host-gate.ts --keep       keep the temporary folder (printed at the end)
//
// It prints PASS, FAIL or SKIP for each row and exits 1 when a row FAILs; a SKIP says why it could not run and
// never counts as a pass. No row stops the build: each one has a fallback in the plan.
//
//   (a) a detached host survives TerminateProcess / SIGKILL of its parent, and has no console window
//   (b) loopback TCP: connect, kill the client, reconnect, continue (a named pipe is not implemented: TCP is the
//       Windows transport, T11)
//   (c) the renamed runtime copy runs while an app-like folder is deleted
//   (d) a compiled executable, copied and renamed, runs `__agent-host`
//   (e) start time and command line are readable, and a tree with a detached grandchild can be ended
//   (f) the SDK drives a stub `claude` behind a `.cmd` shim (SKIP when the SDK or the stub cannot be imported)
//   (g) a psmux session is found, followed and ended through processes alone (SKIP when psmux is not installed)
//   (h) Bun.Terminal opens cmd.exe (a shell elsewhere), echoes input and resizes
//
// It never touches ~/.agetor, ~/.agetor-dev or the real HOME: HOME, USERPROFILE, CLAUDE_CONFIG_DIR, CODEX_HOME
// and AGETOR_DATA_DIR point into one temporary folder before any repository module loads. Every process it
// starts is ended at the end by the pid it recorded, never by name.

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "..", "..");
const WIN = process.platform === "win32";
const EXE = WIN ? ".exe" : "";

const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const onlyArg = args.find((a) => a.startsWith("--only="))?.slice(7) ?? (args.includes("--only") ? args[args.indexOf("--only") + 1] : undefined);
const ONLY = onlyArg ? new Set(onlyArg.toLowerCase().split(",").map((s) => s.trim())) : null;

// A short root: a unix socket path must stay under about 100 bytes.
const ROOT = mkdtempSync(path.join(tmpdir(), "hg-"));
process.env.HOME = path.join(ROOT, "home");
process.env.USERPROFILE = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.AGETOR_E2E_HARNESS_SEAMS = "1"; // lets a host take AGETOR_HOST_TRANSPORT and short timers

const { childEnv, coreSpawn } = await import("../../src/bun/core-spawn.ts");
const { ensureHostsDir, hostPaths, newHostId } = await import("../../src/bun/host/paths.ts");
const { HOST_PROTOCOL, encodeCoreMessage, parseEndpoint } = await import("../../src/bun/host/protocol.ts");
const { AGENT_HOST_SUBCOMMAND, resolveHostCommand } = await import("../../src/bun/host/entry.ts");
const { hostRuntimePath, prepareHostRuntime, runtimeDiscriminator } = await import("../../src/bun/host/runtime-copy.ts");
const { descendantsOf, endVerified, readProcId, systemProcessTable } = await import("../../src/bun/host/process-tree.ts");
type HostRecord = import("../../src/bun/host/protocol.ts").HostRecord;
type HostLaunch = import("../../src/bun/host/protocol.ts").HostLaunch;

const HOST_MAIN = path.join(REPO, "src", "bun", "host", "main.ts");
const FAKE_AGENT = path.join(REPO, "src", "bun", "host", "fixtures", "fake-agent.ts");
const FAST_HOST_ENV = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "1000", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };

// -- small helpers -------------------------------------------------------------------------------------------

type Status = "PASS" | "FAIL" | "SKIP";
interface Outcome {
  status: Status;
  detail: string;
}
const pass = (detail: string): Outcome => ({ status: "PASS", detail });
const fail = (detail: string): Outcome => ({ status: "FAIL", detail });
const skip = (detail: string): Outcome => ({ status: "SKIP", detail });

const recordedPids = new Set<number>();
const record = (pid: number): number => {
  recordedPids.add(pid);
  return pid;
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms: number, what: string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(30);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function endRecorded(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

let counter = 0;
function freshDir(label: string): string {
  const dir = path.join(ROOT, `${label}${(counter += 1)}`);
  mkdirSync(dir, { recursive: true });
  ensureHostsDir(dir);
  return dir;
}

function makeLaunch(id: string, dataDir: string, mode: "acp" | "server" = "acp"): HostLaunch {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === "string" && !k.startsWith("AGETOR_")) env[k] = v;
  return {
    v: 1,
    id,
    key: `key-${"k".repeat(24)}`,
    mode,
    taskId: "spike-task",
    runId: "spike-run",
    argv: [process.execPath, FAKE_AGENT, "acp"],
    cwd: dataDir,
    env,
    disclaim: { on: false, bin: null },
    driver: { v: 1 },
    acp: { autoReply: { kind: "none" }, redact: [] },
    idleMs: null,
  };
}

function writeLaunch(dataDir: string, launch: HostLaunch): void {
  const file = hostPaths(dataDir, launch.id).launch;
  writeFileSync(file, JSON.stringify(launch), { mode: 0o600 });
  chmodSync(file, 0o600); // the host refuses a launch file other users can read
}

function readState(dataDir: string, id: string): { key: string; endpoint: string; host: { pid: number }; agent: { pid: number } | null } {
  return JSON.parse(readFileSync(hostPaths(dataDir, id).state, "utf8"));
}

/** A client of the host's socket: one JSON object per line each way. */
class Client {
  readonly messages: Array<Record<string, unknown> & { t: string }> = [];
  closed = false;
  private socket!: Bun.Socket<undefined>;
  private pending = "";

  static async connect(endpoint: string): Promise<Client> {
    const ep = parseEndpoint(endpoint);
    if (!ep) throw new Error(`bad endpoint ${endpoint}`);
    const c = new Client();
    const handlers: Bun.SocketHandler<undefined> = {
      data(_s, data) {
        c.pending += data.toString("utf8");
        for (let nl = c.pending.indexOf("\n"); nl >= 0; nl = c.pending.indexOf("\n")) {
          const line = c.pending.slice(0, nl);
          c.pending = c.pending.slice(nl + 1);
          if (line) c.messages.push(JSON.parse(line));
        }
      },
      close() {
        c.closed = true;
      },
      error() {
        c.closed = true;
      },
    };
    c.socket = ep.kind === "unix" ? await Bun.connect({ unix: ep.path, socket: handlers }) : await Bun.connect({ hostname: ep.host, port: ep.port, socket: handlers });
    return c;
  }

  hello(key: string, afterSeq = 0): void {
    this.socket.write(encodeCoreMessage({ t: "hello", v: HOST_PROTOCOL, key, afterSeq }));
  }

  /** Ask the ACP agent something and wait for its answer line. */
  async request(method: string, id: number): Promise<Record<string, unknown>> {
    this.socket.write(`${JSON.stringify({ t: "cmd", id: `c${id}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", id, method }) })}\n`);
    const rec = await waitUntil(() => this.records().find((r) => r.k === "out" && typeof (r as { line?: unknown }).line === "string" && (r as { line: string }).line.includes(`"id":${id}`)), 20_000, `the answer to ${method} #${id}`);
    return JSON.parse((rec as { line: string }).line) as Record<string, unknown>;
  }

  records(): HostRecord[] {
    return this.messages.filter((m) => m.t === "record").map((m) => m.rec as HostRecord);
  }

  async ready(): Promise<void> {
    await waitUntil(() => this.messages.find((m) => m.t === "ready"), 10_000, "the host's ready");
  }

  /** An abrupt close: no goodbye, like a core that was killed. */
  kill(): void {
    this.socket.terminate();
  }
}

/** Start a host detached, from a throwaway parent that idles afterwards (the way the core would). Returns the pids. */
async function startHostFromParent(argv: string[], dataDir: string, extraEnv: Record<string, string> = {}): Promise<{ parentPid: number; hostPid: number; parentExited: Promise<number | null> }> {
  const helper = path.join(dataDir, "parent.ts");
  writeFileSync(
    helper,
    `import { childEnv, coreSpawn } from ${JSON.stringify(path.join(REPO, "src", "bun", "core-spawn.ts"))};
const host = coreSpawn(${JSON.stringify(argv)}, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true, cwd: ${JSON.stringify(dataDir)}, env: childEnv(${JSON.stringify({ ...FAST_HOST_ENV, ...extraEnv })}) });
host.unref();
console.log("host:" + host.pid);
setInterval(() => {}, 1000);
`,
  );
  const parent = coreSpawn([process.execPath, helper], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: childEnv() });
  record(parent.pid);
  const reader = (parent.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!/host:\d+/.test(text)) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the parent ended before it started the host");
    text += new TextDecoder().decode(value);
  }
  const hostPid = record(Number(/host:(\d+)/.exec(text)![1]));
  return { parentPid: parent.pid, hostPid, parentExited: parent.exited };
}

async function run(argv: string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  const proc = coreSpawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", cwd, env: childEnv() });
  record(proc.pid);
  const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), new Response(proc.stderr as ReadableStream<Uint8Array>).text()]);
  return { code: await proc.exited, out, err };
}

/** Connect to host `id`, check the agent answers a request, and return the client (still open). */
async function connectAndAsk(dataDir: string, id: string, requestId = 1): Promise<{ client: Client; state: ReturnType<typeof readState> }> {
  await waitUntil(() => existsSync(hostPaths(dataDir, id).state), 30_000, "the host's state file");
  await waitUntil(() => readState(dataDir, id).agent !== null, 20_000, "the agent in the state file");
  const state = readState(dataDir, id);
  const client = await Client.connect(state.endpoint);
  client.hello(state.key, 0);
  await client.ready();
  const answer = await client.request("initialize", requestId);
  if ((answer.result as { protocolVersion?: unknown } | undefined)?.protocolVersion !== 1) throw new Error(`unexpected answer ${JSON.stringify(answer)}`);
  return { client, state };
}

/** Windows only: are there console host processes under `pid`? A hidden, detached host owns none. */
async function consoleHostChildren(pid: number): Promise<string[] | "unknown"> {
  if (!WIN) return [];
  const query = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Math.trunc(pid)}" | Where-Object { $_.Name -in @('conhost.exe','OpenConsole.exe','WindowsTerminal.exe') } | ForEach-Object { $_.Name }`;
  const r = await run(["powershell", "-NoProfile", "-NonInteractive", "-Command", query], ROOT);
  return r.code === 0 ? r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : "unknown";
}

// -- the rows ------------------------------------------------------------------------------------------------

async function rowA(): Promise<Outcome> {
  const dd = freshDir("a");
  const id = newHostId();
  writeLaunch(dd, makeLaunch(id, dd));
  const { parentPid, hostPid, parentExited } = await startHostFromParent([process.execPath, HOST_MAIN, "--data-dir", dd, "--id", id], dd);
  const first = await connectAndAsk(dd, id, 1);
  first.client.kill();
  if (first.state.host.pid !== hostPid) return fail(`the state file names host pid ${first.state.host.pid}, not ${hostPid}`);
  const consoles = await consoleHostChildren(hostPid);
  process.kill(parentPid, "SIGKILL"); // TerminateProcess on Windows
  await parentExited;
  await sleep(300);
  if (alive(parentPid)) return fail("the parent is still alive after SIGKILL");
  if (!alive(hostPid)) return fail("the host died with its parent");
  const again = await connectAndAsk(dd, id, 2);
  again.client.kill();
  if (consoles === "unknown") return fail("the host survived and answered, but the console-window check could not run (PowerShell lookup failed)");
  if (consoles.length > 0) return fail(`the host survived, but it owns console processes: ${consoles.join(", ")} (a window may show)`);
  return pass(`host pid ${hostPid} survived the kill of parent pid ${parentPid} and took a new connection${WIN ? "; no console host under it" : "; no console on this platform"}`);
}

async function rowB(): Promise<Outcome> {
  const dd = freshDir("b");
  const id = newHostId();
  writeLaunch(dd, makeLaunch(id, dd));
  const proc = coreSpawn([process.execPath, HOST_MAIN, "--data-dir", dd, "--id", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true, cwd: dd, env: childEnv({ ...FAST_HOST_ENV, AGETOR_HOST_TRANSPORT: "tcp" }) });
  record(proc.pid);
  const first = await connectAndAsk(dd, id, 1);
  if (!first.state.endpoint.startsWith("tcp:127.0.0.1:")) return fail(`expected a loopback TCP endpoint, got ${first.state.endpoint}`);
  const agentPid = first.state.agent!.pid;
  first.client.kill(); // the client dies without a goodbye
  await sleep(300);
  if (!alive(proc.pid) || !alive(agentPid)) return fail("the host or its agent did not outlive the killed client");
  const second = await Client.connect(first.state.endpoint);
  second.hello(first.state.key, 0);
  await second.ready();
  const replayed = await waitUntil(() => second.records().some((r) => r.k === "out" && (r as { line: string }).line.includes('"id":1')), 10_000, "the first answer replayed to the new client");
  const answer = await second.request("initialize", 2);
  second.kill();
  if (readState(dd, id).agent?.pid !== agentPid) return fail("the agent changed between connections");
  return pass(`${first.state.endpoint}: killed the client, reconnected, the log replayed (${replayed ? "yes" : "no"}) and request #2 was answered by the same agent pid ${agentPid} (id ${String(answer.id)}). A named pipe is not implemented; TCP is the transport`);
}

async function rowC(): Promise<Outcome> {
  const dd = freshDir("c");
  const app = path.join(dd, "app-like");
  mkdirSync(path.join(app, "bin"), { recursive: true });
  const appBun = path.join(app, "bin", `bun${EXE}`);
  copyFileSync(process.execPath, appBun);
  // the copy P5 describes, made as it would be on Windows whatever this platform is
  const copy = await prepareHostRuntime({ dataDir: dd, runtimePath: appBun, buildId: "spike", platform: "win32" });
  if (copy !== hostRuntimePath(dd, "spike", runtimeDiscriminator(statSync(appBun)))) return fail(`the copy went to ${copy}`);
  const id = newHostId();
  writeLaunch(dd, makeLaunch(id, dd));
  const host = coreSpawn([copy, HOST_MAIN, "--data-dir", dd, "--id", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true, cwd: dd, env: childEnv({ AGETOR_HOST_TMP_BASE: dd, ...FAST_HOST_ENV }) });
  record(host.pid);
  const first = await connectAndAsk(dd, id, 1);
  first.client.kill();
  // what Electrobun's update does: remove the whole app folder
  try {
    rmSync(app, { recursive: true, force: false });
  } catch (e) {
    return fail(`the app-like folder could not be deleted while the host ran from its copy: ${(e as Error).message}`);
  }
  if (existsSync(app)) return fail("the app-like folder is still there after the delete");
  if (!alive(host.pid)) return fail("the host died when the app folder was deleted");
  const again = await connectAndAsk(dd, id, 2);
  again.client.kill();
  return pass(`${path.basename(copy)} (a copy named agetor-host.exe, not bun.exe) ran from ${path.dirname(copy)} while ${app} was deleted, then answered a new connection`);
}

async function rowD(): Promise<Outcome> {
  const dd = freshDir("d");
  const built = path.join(dd, `agetor${EXE}`);
  const compile = await run([process.execPath, "build", "--compile", path.join(REPO, "src", "cli", "index.ts"), "--outfile", built], REPO);
  if (compile.code !== 0) return fail(`bun build --compile failed: ${(compile.err || compile.out).trim().slice(0, 400)}`);
  const id = newHostId();
  const cmd = resolveHostCommand({ dataDir: dd, id, execPath: built, mainPath: WIN ? "B:\\~BUN\\root\\agetor.exe" : "/$bunfs/root/agetor", moduleDir: "/$bunfs/root" });
  if (cmd.source !== "compiled-cli" || cmd.argv[1] !== AGENT_HOST_SUBCOMMAND) return fail(`resolveHostCommand chose ${cmd.source}: ${cmd.argv.join(" ")}`);
  const copy = await prepareHostRuntime({ dataDir: dd, runtimePath: cmd.argv[0]!, buildId: "spike", platform: "win32" });
  rmSync(built, { force: true }); // the installed binary is gone, as after an update
  const bare = await run([copy, AGENT_HOST_SUBCOMMAND], dd);
  if (bare.code !== 2 || !bare.err.includes("agent host:")) return fail(`${path.basename(copy)} ${AGENT_HOST_SUBCOMMAND} with no arguments exited ${bare.code}: ${bare.err.trim()}`);
  writeLaunch(dd, makeLaunch(id, dd));
  const host = coreSpawn([copy, ...cmd.argv.slice(1)], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true, cwd: dd, env: childEnv({ AGETOR_HOST_TMP_BASE: dd, ...FAST_HOST_ENV }) });
  record(host.pid);
  const first = await connectAndAsk(dd, id, 1);
  first.client.kill();
  return pass(`the compiled CLI, copied to ${path.basename(copy)} and renamed, served ${AGENT_HOST_SUBCOMMAND} after the original was deleted, and answered a request`);
}

async function rowE(): Promise<Outcome> {
  const dd = freshDir("e");
  // a root that starts a DETACHED grandchild and then idles; both print their pids
  const grand = path.join(dd, "grandchild.ts");
  writeFileSync(grand, "setInterval(() => {}, 1000);\n");
  const root = path.join(dd, "root.ts");
  writeFileSync(
    root,
    `import { childEnv, coreSpawn } from ${JSON.stringify(path.join(REPO, "src", "bun", "core-spawn.ts"))};
const g = coreSpawn([process.execPath, ${JSON.stringify(grand)}], { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true, windowsHide: true, env: childEnv() });
g.unref();
console.log("grand:" + g.pid);
setInterval(() => {}, 1000);
`,
  );
  const proc = coreSpawn([process.execPath, root], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: childEnv() });
  record(proc.pid);
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!/grand:\d+/.test(text)) {
    const { value, done } = await reader.read();
    if (done) return fail("the root ended before it started the grandchild");
    text += new TextDecoder().decode(value);
  }
  const grandPid = record(Number(/grand:(\d+)/.exec(text)![1]));
  const rootId = await waitUntil(async () => {
    const id = await readProcId(proc.pid);
    return id !== null && id !== "lookup-failed" && id.cmd !== "" ? id : null;
  }, 15_000, "the root's start time and command line");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(rootId.start)) return fail(`the start time is not readable as UTC ISO: ${JSON.stringify(rootId.start)}`);
  if (!rootId.cmd.includes("root.ts")) return fail(`the command line does not name the script: ${JSON.stringify(rootId.cmd)}`);
  const table = systemProcessTable();
  const listed = await table.list();
  if (listed === "lookup-failed") return fail("the process list could not be read");
  const below = descendantsOf(proc.pid, listed).map((p) => p.pid);
  if (!below.includes(grandPid)) return fail(`the detached grandchild ${grandPid} is not under root ${proc.pid} in the process list (found ${below.join(", ") || "none"})`);
  const grandId = await readProcId(grandPid);
  if (grandId === null || grandId === "lookup-failed") return fail("the grandchild's identity could not be read");
  const ended = await endVerified(rootId, { termWaitMs: 1000 });
  if (ended.kind !== "ended") return fail(`endVerified said ${JSON.stringify(ended)}`);
  await waitUntil(() => !alive(proc.pid) && !alive(grandPid), 10_000, "the whole tree to end");
  return pass(`start ${rootId.start}, command line read (${rootId.cmd.length} chars); the detached grandchild ${grandPid} was found under root ${proc.pid} and both ended through process-tree.ts (${ended.descendants} descendant(s))`);
}

async function rowF(): Promise<Outcome> {
  let sdk: typeof import("@anthropic-ai/claude-agent-sdk");
  let stub: typeof import("../../src/bun/fixtures/claude/index.ts");
  try {
    sdk = await import("@anthropic-ai/claude-agent-sdk");
  } catch (e) {
    return skip(`the Agent SDK cannot be imported (${(e as Error).message}); run bun install, and the SDK mode (T22) before this row means more`);
  }
  try {
    stub = await import("../../src/bun/fixtures/claude/index.ts");
  } catch (e) {
    return skip(`the stub claude (src/bun/fixtures/claude, T24) cannot be imported: ${(e as Error).message}`);
  }
  const dd = freshDir("f");
  const configDir = path.join(dd, "claude-config");
  mkdirSync(configDir, { recursive: true });
  // `claude` as npm installs it on Windows: a .cmd shim that runs the real program
  const shim = path.join(dd, "claude.cmd");
  if (WIN) writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${stub.claudeStubPath()}" %*\r\n`);
  else {
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${stub.claudeStubPath()}" "$@"\n`, { mode: 0o755 });
  }
  const q = sdk.query({
    prompt: "hello through a shim",
    options: {
      pathToClaudeCodeExecutable: shim,
      cwd: dd,
      env: { ...childEnv(stub.claudeStubEnv({ configDir, log: path.join(dd, "stub.log") })) } as Record<string, string>,
      permissionMode: "default",
    },
  });
  let result: { subtype?: string; is_error?: boolean; result?: string } | null = null;
  let init = false;
  const timeout = setTimeout(() => q.close(), 30_000);
  try {
    for await (const m of q) {
      if (m.type === "system" && (m as { subtype?: string }).subtype === "init") init = true;
      if (m.type === "result") {
        result = m as unknown as { subtype?: string; is_error?: boolean; result?: string };
        break;
      }
    }
  } catch (e) {
    return fail(`the SDK failed to drive ${shim}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timeout);
    q.close();
  }
  if (!init) return fail("no system init message came through the shim");
  if (!result || result.subtype !== "success" || result.is_error) return fail(`the turn did not finish: ${JSON.stringify(result)}`);
  return pass(`the SDK started ${path.basename(shim)}, got init and a successful result (${JSON.stringify(result.result)})`);
}

async function rowG(): Promise<Outcome> {
  const psmux = Bun.which("psmux");
  if (!psmux) return skip("psmux is not installed (not on PATH); install psmux and run again on Windows");
  const sock = `agetor-gate-${Math.random().toString(36).slice(2, 8)}`;
  const longRunning = WIN ? "ping -t 127.0.0.1" : "sleep 600";
  const started = await run([psmux, "-L", sock, "new-session", "-d", "-s", "gate", longRunning], ROOT);
  if (started.code !== 0) return fail(`psmux new-session failed (${started.code}): ${(started.err || started.out).trim().slice(0, 300)}`);
  let serverPid = 0;
  try {
    const table = systemProcessTable();
    const server = await waitUntil(async () => {
      const list = await table.list();
      if (list === "lookup-failed") return null;
      return list.find((p) => p.cmd.includes(sock) && /psmux|tmux/i.test(p.cmd)) ?? null;
    }, 15_000, `a process whose command line holds the socket name ${sock}`);
    serverPid = record(server.pid);
    const list = await table.list();
    if (list === "lookup-failed") return fail("the process list could not be read");
    const below = descendantsOf(server.pid, list);
    const pane = below.find((p) => /ping|sleep/i.test(p.cmd));
    if (!pane) return fail(`found the server (pid ${server.pid}: ${server.cmd}), but no pane process under it (descendants: ${below.map((p) => p.cmd).join(" | ") || "none"})`);
    const id = await readProcId(server.pid);
    if (id === null || id === "lookup-failed") return fail("the server's identity could not be read");
    const ended = await endVerified(id, { termWaitMs: 1000 });
    if (ended.kind !== "ended") return fail(`endVerified said ${JSON.stringify(ended)}`);
    await waitUntil(() => !alive(server.pid) && !alive(pane.pid), 10_000, "the server and its pane to end");
    return pass(`found the session's server (pid ${server.pid}) by the socket name in its command line, its pane (pid ${pane.pid}) below it, and ended both through processes alone`);
  } finally {
    if (serverPid && alive(serverPid)) endRecorded(serverPid);
    await run([psmux, "-L", sock, "kill-server"], ROOT).catch(() => undefined); // only our own private socket
  }
}

async function rowH(): Promise<Outcome> {
  const T = (Bun as unknown as { Terminal?: unknown }).Terminal;
  if (typeof T !== "function") return fail(`Bun.Terminal does not exist in Bun ${Bun.version}`);
  const shell = WIN ? ["cmd.exe", "/Q"] : ["sh"];
  let output = "";
  const decoder = new TextDecoder();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(shell, {
      terminal: {
        cols: 80,
        rows: 24,
        data(_t: unknown, data: Uint8Array) {
          output += decoder.decode(data);
        },
      },
      env: childEnv(),
      cwd: ROOT,
    } as Parameters<typeof Bun.spawn>[1]);
  } catch (e) {
    return fail(`Bun.spawn with a terminal failed in Bun ${Bun.version}: ${(e as Error).message}`);
  }
  record(proc.pid);
  const term = (proc as unknown as { terminal?: { write(d: string): number; resize(c: number, r: number): void; close?(): void } }).terminal;
  if (!term) return fail("the spawned process has no .terminal");
  try {
    const word = `gate${Math.random().toString(36).slice(2, 8)}`;
    term.write(`echo ${word}\r`);
    await waitUntil(() => output.includes(word), 15_000, `the echoed word ${word}`);
    term.resize(100, 30);
    await sleep(300);
    output = "";
    term.write(WIN ? "mode con\r" : "stty size\r");
    const sized = await waitUntil(() => (WIN ? /Columns:\s+100/.test(output) && /Lines:\s+30/.test(output) : /\b30 100\b/.test(output)), 15_000, "the new size to show");
    term.write("exit\r");
    await Promise.race([proc.exited, sleep(10_000)]);
    return pass(`Bun ${Bun.version}: ${shell[0]} opened in a terminal, echoed ${word}, resized to 100x30 (${sized ? "confirmed by the shell" : "unconfirmed"})`);
  } catch (e) {
    return fail(`Bun ${Bun.version}: ${(e as Error).message}; output so far ${JSON.stringify(output.slice(-200))}`);
  }
}

// -- run -----------------------------------------------------------------------------------------------------

const ROWS: Array<[string, string, () => Promise<Outcome>]> = [
  ["a", "a detached host survives its parent being terminated, with no console window", rowA],
  ["b", "loopback TCP: connect, kill the client, reconnect, continue", rowB],
  ["c", "the renamed runtime copy runs while an app-like folder is deleted", rowC],
  ["d", "a compiled executable, copied and renamed, runs __agent-host", rowD],
  ["e", "start time and command line are readable; a tree with a detached grandchild can be ended", rowE],
  ["f", "the SDK drives a stub claude behind a .cmd shim", rowF],
  ["g", "a psmux session is found, followed and ended through processes alone", rowG],
  ["h", "Bun.Terminal opens a shell, echoes input and resizes", rowH],
];

console.log(`host gate (T02): ${process.platform}/${process.arch}, Bun ${Bun.version}, working in ${ROOT}`);
const results: Array<{ key: string; title: string; outcome: Outcome }> = [];
try {
  for (const [key, title, fn] of ROWS) {
    if (ONLY && !ONLY.has(key)) continue;
    let outcome: Outcome;
    try {
      outcome = await fn();
    } catch (e) {
      outcome = fail(`threw: ${(e as Error).message}`);
    }
    results.push({ key, title, outcome });
    console.log(`${outcome.status}  (${key}) ${title}\n      ${outcome.detail}`);
  }
} finally {
  for (const pid of recordedPids) if (alive(pid) && pid !== process.pid) endRecorded(pid);
  await sleep(200);
  if (KEEP) console.log(`kept ${ROOT}`);
  else rmSync(ROOT, { recursive: true, force: true });
}

const count = (s: Status): number => results.filter((r) => r.outcome.status === s).length;
console.log(`\n${count("PASS")} PASS, ${count("FAIL")} FAIL, ${count("SKIP")} SKIP`);
process.exit(count("FAIL") > 0 ? 1 : 0);
