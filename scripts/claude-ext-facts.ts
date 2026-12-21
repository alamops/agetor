#!/usr/bin/env bun
// Re-measures what the Claude extensions manager relies on, against any `claude` executable
// (docs/plans/claude-mcp-plugins-parity.md §2.2 facts F*, §5 ledger rows LF*).
//
// Usage:
//   bun scripts/claude-ext-facts.ts --bin <path> [--only LF3,LF8] [--json] [--verbose]
//
//   --bin      the executable to measure: an installed `claude`, or the repository's stub
//   --only     run these cases only (comma separated; LF1 to LF14, X1 to X5, X7)
//   --json     print one JSON document on stdout and nothing else there
//   --verbose  print the observed value of passing checks in full too
//
// Every check prints one verdict:
//   pass          the observed value is the recorded one
//   differs       the case ran and Claude behaved in another way
//   fail          the case could not be run to its end (the reason is the observed value)
//   not measured  the case needs a person, a sign-in or the system keychain
//   skipped       only the real program can do it, and `--version` says this is a stub
// Exit code: 0 when every measured check passes, 1 when one differs or fails, 2 for bad arguments.
//
// Safety. The real `claude` may be run by this script because of these rules; keep them:
//   - every case has its own temporary HOME and CLAUDE_CONFIG_DIR, and the child environment is built from
//     nothing (`baseEnv`), so no account, sign-in or CLAUDE*/ANTHROPIC* variable reaches it;
//   - ANTHROPIC_BASE_URL is a server in this process that accepts a message and never answers it. No prompt
//     reaches a model. HTTP(S)_PROXY is a local port that refuses everything, so nothing else leaves either;
//   - a `security` command that always fails comes first on PATH, and no case stores a client secret or
//     completes a sign-in, because those may write to the system keychain;
//   - no folder that macOS protects is touched (LF13);
//   - only processes this script started are ended, and the temporary folders are removed in every case.
import type { Options, Query, SDKMessage, SDKUserMessage, SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

// ── Arguments ────────────────────────────────────────────────────────────────

const USAGE = "usage: bun scripts/claude-ext-facts.ts --bin <path> [--only LF3,LF8] [--json] [--verbose]";

interface Args {
  bin: string;
  only: Set<string> | null;
  json: boolean;
  verbose: boolean;
}

function parseArgs(argv: string[]): Args | string {
  const out: Args = { bin: "", only: null, json: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" || arg === "--only") {
      const value = argv[++i];
      if (!value) return `${arg} needs a value`;
      if (arg === "--bin") out.bin = path.resolve(value);
      else out.only = new Set(value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
    } else if (arg === "--json") out.json = true;
    else if (arg === "--verbose") out.verbose = true;
    else return `unknown argument ${arg}`;
  }
  if (!out.bin) return "--bin is required";
  if (!existsSync(out.bin)) return `no such file: ${out.bin}`;
  const unknown = [...(out.only ?? [])].filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) return `unknown case ${unknown.join(", ")}; known: ${CASES.map((c) => c.id).join(", ")}`;
  return out;
}

// ── Waiting ──────────────────────────────────────────────────────────────────

/** The bound on one condition. It only stops a broken run from hanging; no check depends on its length. */
const WAIT_MS = 30_000;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function until<T>(what: string, probe: () => T | Promise<T>, ms = WAIT_MS): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out after ${ms / 1000} s waiting for ${what}`);
    await sleep(50);
  }
}

async function within<T>(what: string, work: Promise<T>, ms = WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer to ${what} after ${ms / 1000} s`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

interface Attempt {
  ok: boolean;
  value?: unknown;
  error?: string;
  errorCode?: string;
  ms: number;
}

/** Runs one call and keeps its answer or its error, because the error text is often what is measured. */
async function attempt(what: string, call: () => Promise<unknown>, ms = 45_000): Promise<Attempt> {
  const t0 = Date.now();
  try {
    return { ok: true, value: await within(what, call(), ms), ms: Date.now() - t0 };
  } catch (e) {
    const code = (e as { errorCode?: unknown } | null)?.errorCode;
    return { ok: false, error: errText(e), ...(typeof code === "string" ? { errorCode: code } : {}), ms: Date.now() - t0 };
  }
}

// ── Local servers ────────────────────────────────────────────────────────────

interface LocalServers {
  port: number;
  /** Requests to `/v1/messages` that Claude is waiting on now. None is ever answered. */
  openMessages: () => number;
  /** What Claude sent to the model address, oldest first. It never leaves this process. */
  messageBodies: () => string[];
  /** Hosts Claude tried to reach through the refusing proxy. */
  blocked: () => string[];
  env: Record<string, string>;
  stop: () => void;
}

/** One HTTP server for the model address (never answers) and for the test MCP servers, and one refusing proxy. */
async function startLocalServers(): Promise<LocalServers> {
  let openMessages = 0;
  const messageBodies: string[] = [];
  const blocked = new Set<string>();
  const enc = new TextEncoder();
  const sse = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const rpcAnswer = (body: { id?: unknown; method?: string; params?: { protocolVersion?: string } }): object | null => {
    if (body.id === undefined) return null;
    if (body.method === "initialize") {
      return { jsonrpc: "2.0", id: body.id, result: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } };
    }
    if (body.method === "tools/list") return { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] } };
    return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "not here" } };
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/v1/messages")) {
        openMessages++;
        messageBodies.push(await req.text());
        return new Promise<Response>((resolve) => {
          const ended = (): void => {
            openMessages--;
            resolve(new Response(null, { status: 499 }));
          };
          req.signal.addEventListener("abort", ended, { once: true });
        });
      }
      if (url.pathname === "/mcp/http") {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const answer = rpcAnswer((await req.json()) as { id?: unknown });
        return answer ? Response.json(answer) : new Response(null, { status: 202 });
      }
      if (url.pathname === "/mcp/sse" && req.method === "GET") {
        const id = crypto.randomUUID();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sse.set(id, controller);
            controller.enqueue(enc.encode(`event: endpoint\ndata: /mcp/sse-post?id=${id}\n\n`));
          },
          cancel() {
            sse.delete(id);
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/mcp/sse-post") {
        const answer = rpcAnswer((await req.json()) as { id?: unknown });
        const controller = sse.get(url.searchParams.get("id") ?? "");
        if (answer && controller) controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(answer)}\n\n`));
        return new Response(null, { status: 202 });
      }
      if (url.pathname === "/mcp/locked") return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
      return new Response(null, { status: 404 });
    },
  });
  const proxy: NetServer = createServer((socket) => {
    socket.once("data", (data) => {
      blocked.add(data.toString("latin1").split("\r\n")[0] ?? "");
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const at = proxy.address();
  const proxyUrl = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
  const port = server.port ?? 0;
  return {
    port,
    openMessages: () => openMessages,
    messageBodies: () => [...messageBodies],
    blocked: () => [...blocked],
    env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: "127.0.0.1,localhost",
    },
    stop: () => {
      void server.stop(true);
      proxy.close();
    },
  };
}

// ── The stdio MCP server the cases hand to Claude ────────────────────────────

/**
 * `<runtime> mcp-server.mjs <record file> <name> <definition> [mute] [args…]`. It appends one line when its process
 * starts, which is the only proof used that a server did or did not start. `mute` never answers `initialize`.
 */
const MCP_SERVER = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [, , record, name, def, ...rest] = process.argv;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("FACT_")));
const note = (event) => appendFileSync(record, JSON.stringify({ event, name, def, pid: process.pid, env, rest }) + "\\n");
note("start");
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const lines = createInterface({ input: process.stdin });
lines.on("close", () => process.exit(0));
lines.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || rest[0] === "mute") return;
  if (m.method === "initialize") out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: def } } });
  else if (m.method === "tools/list") out({ id: m.id, result: { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] } });
  else out({ id: m.id, error: { code: -32601, message: "not here" } });
});
`;

interface StartRecord {
  event: string;
  name: string;
  def: string;
  pid: number;
  env: Record<string, string>;
  rest: string[];
}

interface StdioDef {
  type?: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

// ── One temporary profile ────────────────────────────────────────────────────

interface StatusRow {
  name: string;
  status: string;
  scope?: string;
  source?: string;
  error?: string;
  serverInfo?: { name: string; version: string };
  config?: Record<string, unknown>;
  tools?: unknown[];
}

/** The control methods the SDK's types leave out (F15). */
interface HiddenMethods {
  getHooksListing(): Promise<Record<string, unknown>>;
  listPermissionRules(): Promise<Record<string, unknown>>;
  getSkillsDialog(): Promise<Record<string, unknown>>;
  getStatus(): Promise<Record<string, unknown>>;
}

interface Session {
  q: Query & HiddenMethods;
  messages: SDKMessage[];
  say: (text: string) => void;
  status: () => Promise<StatusRow[]>;
  row: (name: string) => Promise<StatusRow | undefined>;
  /** Waits until the named server is connected, and returns its row. */
  connected: (name: string) => Promise<StatusRow>;
  stderr: () => string;
  close: () => Promise<void>;
}

interface OpenOptions {
  cwd: string;
  settings?: Record<string, unknown>;
  extraArgs?: Record<string, string | null>;
  strictMcpConfig?: boolean;
  env?: Record<string, string>;
}

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The last line of stdout as JSON, when it is JSON. */
  json: Record<string, unknown> | null;
}

/** One HOME, one CLAUDE_CONFIG_DIR and the folders of one case, with everything started in them. */
class Profile {
  readonly root: string;
  readonly home: string;
  readonly config: string;
  readonly record: string;
  private readonly server: string;
  private readonly sessions: Session[] = [];
  private readonly children = new Set<ChildProcess>();

  constructor(
    private readonly bin: string,
    private readonly local: LocalServers,
  ) {
    // `/tmp` rather than TMPDIR: a TMPDIR with many leftovers slows every process start.
    this.root = realpathSync(mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "claude-ext-facts-")));
    this.home = this.dir("home");
    this.config = this.dir("config");
    this.dir("tmp");
    this.record = path.join(this.root, "starts.jsonl");
    this.server = this.write("mcp-server.mjs", MCP_SERVER);
    // Whatever asks the keychain through this command gets "item not found".
    chmodSync(this.write("fakebin/security", "#!/bin/sh\nexit 44\n"), 0o755);
  }

  dir(...parts: string[]): string {
    const full = path.join(this.root, ...parts);
    mkdirSync(full, { recursive: true });
    return full;
  }

  /** Writes a file under the root, creating its folder. Returns its path. */
  write(rel: string, text: string): string {
    const full = path.isAbsolute(rel) ? rel : path.join(this.root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text);
    return full;
  }

  writeJson(rel: string, value: unknown): string {
    return this.write(rel, JSON.stringify(value, null, 2));
  }

  env(extra: Record<string, string> = {}): Record<string, string> {
    const windows = Object.fromEntries(["SystemRoot", "ComSpec", "PATHEXT"].flatMap((k) => (process.env[k] ? [[k, process.env[k] as string]] : [])));
    const tools = process.platform === "win32" ? (process.env.PATH ?? "") : "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    return {
      ...windows,
      PATH: [path.join(this.root, "fakebin"), path.dirname(process.execPath), tools].join(path.delimiter),
      HOME: this.home,
      USERPROFILE: this.home,
      TMPDIR: path.join(this.root, "tmp"),
      LANG: "en_US.UTF-8",
      CLAUDE_CONFIG_DIR: this.config,
      ANTHROPIC_API_KEY: "not-a-real-key",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      GIT_CONFIG_GLOBAL: path.join(this.root, "no-gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      ...this.local.env,
      ...extra,
    };
  }

  /** A git repository with one commit. */
  repo(rel: string): string {
    const dir = this.dir(rel);
    this.write(path.join(dir, "README.md"), "fixture\n");
    this.git(dir, "init", "-q", "-b", "main");
    this.git(dir, "add", ".");
    this.git(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-q", "-m", "fixture");
    return dir;
  }

  git(cwd: string, ...args: string[]): void {
    const r = spawnSync("git", args, { cwd, env: this.env(), encoding: "utf8", timeout: WAIT_MS });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr || r.error?.message}`);
  }

  /** The definition of a stdio test server. `def` tells two definitions of one name apart in the record. */
  stdio(name: string, def = "v1", opts: { env?: Record<string, string>; args?: string[] } = {}): StdioDef {
    return { command: process.execPath, args: [this.server, this.record, name, def, ...(opts.args ?? [])], ...(opts.env ? { env: opts.env } : {}) };
  }

  mcpJson(dir: string, servers: Record<string, unknown>): void {
    this.writeJson(path.join(dir, ".mcp.json"), { mcpServers: servers });
  }

  starts(name?: string): StartRecord[] {
    if (!existsSync(this.record)) return [];
    const rows = readFileSync(this.record, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as StartRecord);
    return name === undefined ? rows : rows.filter((r) => r.name === name);
  }

  async started(name: string, count = 1): Promise<StartRecord> {
    return until(`${name} to start (${count})`, () => this.starts(name)[count - 1]);
  }

  private spawnClaude = (o: SpawnOptions): SpawnedProcess => {
    const child = spawn(o.command, o.args, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.children.add(child);
    child.once("exit", () => this.children.delete(child));
    o.signal.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
    return child as unknown as SpawnedProcess;
  };

  async open(opts: OpenOptions): Promise<Session> {
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const pending: SDKUserMessage[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    async function* input(): AsyncGenerator<SDKUserMessage> {
      while (!closed) {
        const next = pending.shift();
        if (next) yield next;
        else await new Promise<void>((r) => (wake = r));
      }
    }
    let stderr = "";
    const own = new Set<ChildProcess>();
    const q = query({
      prompt: input(),
      options: {
        cwd: opts.cwd,
        env: this.env(opts.env),
        pathToClaudeCodeExecutable: this.bin,
        spawnClaudeCodeProcess: (o: SpawnOptions) => {
          const child = this.spawnClaude(o);
          own.add(child as unknown as ChildProcess);
          (child as unknown as ChildProcess).stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
          return child;
        },
        settingSources: ["user", "project", "local"],
        persistSession: false,
        settings: { disableAllHooks: true, ...opts.settings } as Options["settings"],
        ...(opts.extraArgs ? { extraArgs: opts.extraArgs } : {}),
        ...(opts.strictMcpConfig ? { strictMcpConfig: true } : {}),
      },
    }) as Query & HiddenMethods;
    const messages: SDKMessage[] = [];
    void (async () => {
      try {
        for await (const m of q) messages.push(m);
      } catch {
        // The stream fails when the process is ended; the calls that were waiting report it.
      }
    })();
    const status = async (): Promise<StatusRow[]> => (await within("mcpServerStatus", q.mcpServerStatus())) as StatusRow[];
    const row = async (name: string): Promise<StatusRow | undefined> => (await status()).find((r) => r.name === name);
    const session: Session = {
      q,
      messages,
      say: (text) => {
        pending.push({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null } as SDKUserMessage);
        wake?.();
      },
      status,
      row,
      connected: (name) =>
        until(`${name} to connect`, async () => {
          const r = await row(name);
          if (r?.status === "failed") throw new Error(`${name} failed to connect: ${r.error ?? "no reason given"}`);
          return r?.status === "connected" ? r : undefined;
        }),
      stderr: () => stderr,
      close: async () => {
        if (closed) return;
        closed = true;
        wake?.();
        q.close();
        for (const child of own) await endChild(child);
      },
    };
    this.sessions.push(session);
    try {
      await within("initialize", q.initializationResult(), 60_000);
    } catch (e) {
      throw new Error(`the session did not start: ${errText(e)}${stderr ? `; stderr: ${stderr.trim()}` : ""}`);
    }
    return session;
  }

  /** Runs one `claude` subcommand in this profile. */
  async cli(args: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}): Promise<CliResult> {
    const script = /\.[cm]?[jt]s$/.test(this.bin);
    const child = spawn(script ? process.execPath : this.bin, script ? [this.bin, ...args] : args, {
      cwd: opts.cwd ?? this.home,
      env: this.env(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.stdin ?? "");
    try {
      const code = await within(
        `claude ${args.join(" ")}`,
        new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (c) => resolve(c));
        }),
        90_000,
      );
      let json: Record<string, unknown> | null = null;
      try {
        // Pretty-printed output is one document; the result line of a longer output is the last line.
        json = JSON.parse(stdout) as Record<string, unknown>;
      } catch {
        try {
          json = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
        } catch {
          json = null;
        }
      }
      return { code, stdout, stderr, json };
    } finally {
      await endChild(child);
      this.children.delete(child);
    }
  }

  configJson(): Record<string, unknown> {
    for (const file of [path.join(this.config, ".claude.json"), path.join(this.home, ".claude.json")]) {
      if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    }
    return {};
  }

  async dispose(): Promise<void> {
    for (const s of this.sessions) await s.close().catch(() => {});
    for (const child of this.children) await endChild(child);
    // Test servers exit when Claude closes their stdin. One that did not is ended, after checking that the
    // process id still belongs to a process of this folder.
    const left = new Set(this.starts().map((r) => r.pid));
    const end = Date.now() + 5_000;
    while (Date.now() < end && [...left].some(isAlive)) await sleep(50);
    for (const pid of [...left].filter(isAlive)) {
      if (process.platform === "win32") continue;
      const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 });
      if (ps.stdout?.includes(this.root)) process.kill(pid, "SIGKILL");
    }
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function endChild(child: ChildProcess): Promise<void> {
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
  // Closing stdin is the polite way out; a process that stays is asked, then ended.
  for (const signal of ["SIGTERM", "SIGKILL", null] as const) {
    const end = Date.now() + 2_000;
    while (!gone() && Date.now() < end) await sleep(25);
    if (gone()) return;
    if (signal) child.kill(signal);
  }
}

// ── Cases ────────────────────────────────────────────────────────────────────

type Verdict = "pass" | "differs" | "fail" | "not measured" | "skipped" | "info";

interface Check {
  name: string;
  /** The fact of §2.2 it re-measures, or the ledger row or question when no fact covers it. */
  fact: string;
  expected?: string;
  observed: unknown;
  verdict: Verdict;
}

class CaseRun {
  readonly checks: Check[] = [];
  private readonly profiles: Profile[] = [];

  constructor(
    readonly bin: string,
    readonly local: LocalServers,
    readonly isStub: boolean,
  ) {}

  profile(): Profile {
    const p = new Profile(this.bin, this.local);
    this.profiles.push(p);
    return p;
  }

  check(fact: string, name: string, expected: string, observed: unknown, ok: boolean): void {
    this.checks.push({ name, fact, expected, observed, verdict: ok ? "pass" : "differs" });
  }

  /** A value worth recording that no design decision depends on. */
  info(fact: string, name: string, observed: unknown): void {
    this.checks.push({ name, fact, observed, verdict: "info" });
  }

  notMeasured(fact: string, name: string, why: string): void {
    this.checks.push({ name, fact, observed: why, verdict: "not measured" });
  }

  skipped(fact: string, name: string, why: string): void {
    this.checks.push({ name, fact, observed: why, verdict: "skipped" });
  }

  async dispose(): Promise<void> {
    for (const p of this.profiles) await p.dispose();
  }
}

interface Case {
  id: string;
  title: string;
  run: (c: CaseRun) => Promise<void>;
}

const NOT_FOUND = /^Server not found/;
const names = (rows: StatusRow[]): string[] => rows.map((r) => `${r.name}:${r.status}`).sort();
const brief = (r: StatusRow | undefined): object | "absent" =>
  r ? { status: r.status, scope: r.scope, ...(r.serverInfo ? { version: r.serverInfo.version } : {}), ...(r.error ? { error: r.error } : {}) } : "absent";
const outcome = (a: Attempt): object => ({ ok: a.ok, ...(a.ok ? {} : { error: a.error }), ...(a.errorCode ? { errorCode: a.errorCode } : {}), ms: a.ms });
const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const asList = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(asRecord) : []);

/** Keys and types of a value, without the values: what may be printed without naming the machine. */
function shape(value: unknown, depth = 0): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (!value.length) return "[] (empty)";
    const kinds = new Map(value.map((v) => [JSON.stringify(shape(v, depth + 1)), shape(v, depth + 1)]));
    return [...kinds.values()].slice(0, 6);
  }
  if (typeof value === "object") return depth > 6 ? "object" : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, depth + 1)]));
  return typeof value;
}

/** The rule texts `listPermissionRules` reports, as `source behavior rule`. */
async function ruleTexts(s: Session): Promise<string[]> {
  const state = asRecord(asRecord(await within("listPermissionRules", s.q.listPermissionRules())).state);
  return asList(state.rules).map((r) => `${String(r.source)} ${String(r.behavior)} ${typeof r.rule === "string" ? r.rule : JSON.stringify(r.rule)}`);
}

/** Every hook event in Claude's own order; `*` marks the ones whose hooks take a matcher. */
const HOOK_EVENT_CATALOG = [
  "PreToolUse* PostToolUse* PostToolUseFailure* PostToolBatch PermissionDenied* Notification*",
  "UserPromptSubmit UserPromptExpansion* SessionStart* Stop StopFailure* Interrupt*",
  "SubagentStart* SubagentStop* PreCompact* PostCompact* PreModelSwitch* PostModelSwitch*",
  "SessionEnd* PermissionRequest* Setup* TeammateIdle TaskCreated TaskCompleted",
  "Elicitation* ElicitationResult* ConfigChange* InstructionsLoaded* WorktreeCreate WorktreeRemove",
  "CwdChanged FileChanged* DirectoryAdded* MessageDisplay PreSkillShellCommand*",
].join(" ");

const CASES: Case[] = [
  {
    id: "LF1",
    title: "the launch hold, \"Server not found\" and setMcpServers",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control"), held: p.stdio("held") });
      const open = await p.open({ cwd: repo, settings: { enabledMcpjsonServers: ["control"], enableAllProjectMcpServers: false } });
      await open.connected("control");
      await open.connected("held");
      c.check("F3", "an allow-list at launch does not stop the other server", "both connected", names(await open.status()), p.starts("held").length === 1);
      await open.close();

      const extra = p.writeJson("extra-mcp.json", { mcpServers: { flagged: p.stdio("flagged") } });
      const s = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["held"] }, extraArgs: { "mcp-config": extra } });
      await s.connected("control");
      await s.connected("flagged");
      c.check("F4", "a held server does not start and has no status row", "no second start; absent", { starts: p.starts("held").length, row: brief(await s.row("held")) }, p.starts("held").length === 1 && !(await s.row("held")));

      const toggled = await attempt("toggle", () => s.q.toggleMcpServer("held", true));
      const reconnected = await attempt("reconnect", () => s.q.reconnectMcpServer("held"));
      c.check("F5", "toggle and reconnect on a held name", "both fail with \"Server not found\"", { toggle: outcome(toggled), reconnect: outcome(reconnected) }, NOT_FOUND.test(toggled.error ?? "") && NOT_FOUND.test(reconnected.error ?? ""));

      // A server added to the same file is the proof that the reload read it again.
      p.mcpJson(repo, { control: p.stdio("control"), held: p.stdio("held"), late: p.stdio("late") });
      await s.q.applyFlagSettings({ disabledMcpjsonServers: [] });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("late");
      c.check("F5", "lifting the hold with applyFlagSettings, then reloadPlugins", "the held server stays absent", { row: brief(await s.row("held")), starts: p.starts("held").length }, !(await s.row("held")) && p.starts("held").length === 1);

      const first = await attempt("setMcpServers", () => s.q.setMcpServers({ held: p.stdio("held", "v2") }));
      const heldRow = await s.row("held");
      c.check("F6", "setMcpServers connects the held name before it answers", "connected, scope dynamic, the given definition", { result: first.value ?? first.error, row: brief(heldRow), ms: first.ms }, first.ok && heldRow?.status === "connected" && heldRow.scope === "dynamic" && heldRow.serverInfo?.version === "v2");
      c.check("F6", "a --mcp-config server's scope", "dynamic", brief(await s.row("flagged")), (await s.row("flagged"))?.scope === "dynamic");

      await within("reloadPlugins", s.q.reloadPlugins());
      const pids = p.starts("held").length;
      c.check("F6", "a dynamic server survives reloadPlugins", "connected, not started again", { row: brief(await s.row("held")), starts: pids }, (await s.row("held"))?.status === "connected" && pids === 2);

      const second = await attempt("setMcpServers", () => s.q.setMcpServers({ other: p.stdio("other") }));
      const after = await s.status();
      const has = (n: string): boolean => after.some((r) => r.name === n && r.status === "connected");
      c.check("F6", "a second call replaces the first call's set and leaves --mcp-config alone", "held removed; other, flagged and control connected", { result: second.value ?? second.error, rows: names(after) }, !after.some((r) => r.name === "held") && has("other") && has("flagged") && has("control"));
    },
  },
  {
    id: "LF2",
    title: ".mcp.json in parent folders",
    run: async (c) => {
      const p = c.profile();
      const inner = p.dir("plain/a/b");
      p.mcpJson(p.dir("plain"), { top: p.stdio("top"), same: p.stdio("same", "from-parent") });
      p.mcpJson(p.dir("plain/a"), { middle: p.stdio("middle") });
      p.mcpJson(inner, { here: p.stdio("here"), same: p.stdio("same", "from-folder") });
      const s = await p.open({ cwd: inner });
      for (const n of ["here", "top", "middle"]) await s.connected(n);
      c.check("F7", "outside a git repository", "the folder's and every parent's servers connect", names(await s.status()), true);
      const same = await s.connected("same");
      c.check("F7", "one name in two folders", "the nearest folder's definition", brief(same), same.serverInfo?.version === "from-folder" && p.starts("same").length === 1);
      await s.close();

      const repo = p.repo("outer/repo");
      p.mcpJson(p.dir("outer"), { above: p.stdio("above") });
      p.mcpJson(repo, { root: p.stdio("root") });
      const g = await p.open({ cwd: p.dir("outer/repo/sub") });
      await g.connected("root");
      await g.connected("above");
      c.check("F7", "from a subfolder of a git repository", "the repository's and the folder above it", names(await g.status()), true);
    },
  },
  {
    id: "LF3",
    title: "the guarded reload and the changed definition",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control") });
      const s = await p.open({ cwd: repo });
      await s.connected("control");
      p.mcpJson(repo, { control: p.stdio("control"), added: p.stdio("added"), free: p.stdio("free") });
      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["added"] });
      const reload = await attempt("reloadPlugins", () => s.q.reloadPlugins());
      await s.connected("free");
      c.check("F8", "applyFlagSettings hold, then reloadPlugins", "the held new server does not start; the free one does", { reload: outcome(reload), rows: names(await s.status()), starts: p.starts("added").length }, p.starts("added").length === 0 && !(await s.row("added")));

      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["added", "control"] });
      p.mcpJson(repo, { control: p.stdio("control"), added: p.stdio("added"), free: p.stdio("free"), proof: p.stdio("proof") });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof");
      c.check("F8", "the same pair on a server that is already connected", "still connected, not restarted", { row: brief(await s.row("control")), starts: p.starts("control").length }, (await s.row("control"))?.status === "connected" && p.starts("control").length === 1);
      await s.close();

      const u = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["added", "free", "proof"] } });
      await u.connected("control");
      p.mcpJson(repo, { control: p.stdio("control", "v2"), unguarded: p.stdio("unguarded") });
      await within("reloadPlugins", u.q.reloadPlugins());
      await u.connected("unguarded");
      c.check("F8", "a plain reloadPlugins starts a server added since launch", "connected", brief(await u.row("unguarded")), true);
      const held = await u.row("control");
      c.check("F9", "a changed definition after reloadPlugins", "connected, still v1", brief(held), held?.status === "connected" && held.serverInfo?.version === "v1");
      const before = p.starts("control").length;
      const re = await attempt("reconnect", () => u.q.reconnectMcpServer("control"));
      const now = await u.connected("control");
      c.check("F9", "reconnectMcpServer then starts the new definition", "v2, one more start", { reconnect: outcome(re), row: brief(now), newStarts: p.starts("control").length - before }, now.serverInfo?.version === "v2" && p.starts("control").length === before + 1);
    },
  },
  {
    id: "LF4",
    title: "settings edits reach a running session; a worktree and the main checkout's local file",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.git(repo, "worktree", "add", "-q", "-b", "work", path.join(p.root, "worktree"));
      const tree = path.join(p.root, "worktree");
      p.write("config/skills/fixture-skill/SKILL.md", "---\nname: fixture-skill\ndescription: A fixture skill\n---\nNothing.\n");
      const user = path.join(p.config, "settings.json");
      p.writeJson(user, { permissions: { allow: ["Bash(start-user:*)"] } });
      p.writeJson(path.join(tree, ".claude/settings.local.json"), { permissions: { allow: ["Bash(from-worktree:*)"] } });
      p.writeJson(path.join(repo, ".claude/settings.local.json"), { permissions: { allow: ["Bash(from-main:*)"] } });
      // Hooks stay on here: the case is about them. None of their events can fire, because no message is sent.
      const s = await p.open({ cwd: tree, settings: { disableAllHooks: false } });
      const rules = await ruleTexts(s);
      c.check("F20", "a session in a git worktree reads settings.local.json from both folders", "both rules", rules, rules.some((r) => r.includes("from-worktree")) && rules.some((r) => r.includes("from-main")));

      const t0 = Date.now();
      p.writeJson(user, {
        permissions: { allow: ["Bash(start-user:*)", "Bash(edited-user:*)"] },
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true fixture-hook" }] }] },
        skillOverrides: { "fixture-skill": "off" },
      });
      const seen: Record<string, number> = {};
      await until("the edited user settings to reach the session", async () => {
        if (!seen.permissions && (await ruleTexts(s)).some((r) => r.includes("edited-user"))) seen.permissions = Date.now() - t0;
        if (!seen.hooks && JSON.stringify(await s.q.getHooksListing()).includes("fixture-hook")) seen.hooks = Date.now() - t0;
        const skill = asList((await s.q.getSkillsDialog()).skills).find((k) => k.name === "fixture-skill");
        if (!seen.skillOverrides && skill?.state === "off") seen.skillOverrides = Date.now() - t0;
        return Object.keys(seen).length === 3;
      });
      c.check("F19", "an edit to the user's settings file reaches the session with no call", "permissions, hooks and skillOverrides, each within a few seconds (2.5 s when first measured)", { msUntilSeen: seen }, true);

      const t1 = Date.now();
      p.writeJson(path.join(repo, ".claude/settings.local.json"), { permissions: { allow: ["Bash(from-main-edited:*)"] } });
      await until("the main checkout's local file to reach the session", async () => (await ruleTexts(s)).some((r) => r.includes("from-main-edited")));
      c.check("F19, F20", "an edit to the main checkout's local file reaches a session in the worktree", "seen", { msUntilSeen: Date.now() - t1 }, true);
    },
  },
  {
    id: "LF5",
    title: "add-json on stdin; the --json shapes of claude plugin",
    run: async (c) => {
      const p = c.profile();
      const added = await p.cli(["mcp", "add-json", "typed", "-", "--scope", "user"], { stdin: JSON.stringify({ type: "stdio", ...p.stdio("typed", "v1", { env: { FACT_VALUE: "from-stdin" } }) }) });
      const stored = asRecord(asRecord(p.configJson().mcpServers).typed);
      c.check("F21", "mcp add-json <name> - --scope user", "exit 0; stored from stdin", { code: added.code, output: (added.stdout + added.stderr).split("\n")[0], storedKeys: Object.keys(stored), env: stored.env }, added.code === 0 && asRecord(stored.env).FACT_VALUE === "from-stdin");

      const market = p.dir("market");
      const plugin = (name: string, manifest: object): void => {
        p.writeJson(`market/plugins/${name}/.claude-plugin/plugin.json`, { name, version: "1.0.0", description: `The ${name} fixture`, ...manifest });
        p.write(`market/plugins/${name}/skills/${name}-skill/SKILL.md`, `---\nname: ${name}-skill\ndescription: A fixture\n---\nNothing.\n`);
      };
      plugin("plain", {});
      plugin("asks", { userConfig: { region: { type: "string", title: "Region", description: "Where", required: true } } });
      p.writeJson("market/.claude-plugin/marketplace.json", {
        name: "fixture-market",
        owner: { name: "Fixture" },
        plugins: ["plain", "asks"].map((name) => ({ name, source: `./plugins/${name}`, description: `The ${name} fixture` })),
      });
      const run = async (label: string, args: string[], expect: "ok" | "failed", stdin?: string): Promise<CliResult> => {
        const r = await p.cli(["plugin", ...args, "--json"], stdin === undefined ? {} : { stdin });
        const { command, outcome: got, message } = r.json ?? {};
        c.check("F22", label, `{command, outcome: "${expect}", message, …}`, r.json ?? { code: r.code, stdout: r.stdout, stderr: r.stderr }, typeof command === "string" && got === expect && typeof message === "string" && (r.code === 0) === (expect === "ok"));
        return r;
      };
      await run("marketplace add", ["marketplace", "add", market], "ok");
      await run("install", ["install", "plain@fixture-market"], "ok");
      await run("install of a plugin with an option", ["install", "asks@fixture-market"], "ok");
      const missing = await run("install of an unknown plugin", ["install", "nothing@fixture-market"], "failed");
      c.check("F22", "a failed install names a failureCode", "failureCode is text", missing.json?.failureCode, typeof missing.json?.failureCode === "string");

      const listed = await p.cli(["plugin", "list", "--json", "--available"]);
      const installed = asList(listed.json?.installed);
      const available = asList(listed.json?.available);
      const asks = installed.find((r) => r.id === "asks@fixture-market");
      c.check("F22", "plugin list --json --available", "{installed: [{id, version, scope, enabled, hasUserConfig, …}], available: [{pluginId, name, …}]}", { installed: shape(installed), available: shape(available) }, ["plain", "asks"].every((n) => installed.some((r) => r.id === `${n}@fixture-market`)) && typeof asks?.version === "string" && asks.scope === "user" && asks.enabled === true && asks.hasUserConfig === true && available.every((r) => typeof r.pluginId === "string" && typeof r.name === "string"));
      c.info("F22", "installed rows nobody installed", installed.filter((r) => !String(r.id).endsWith("@fixture-market")));
      const bare = await p.cli(["plugin", "list", "--json"]);
      c.info("F22", "plugin list --json, without --available", Array.isArray(bare.json) ? "an array of the installed rows" : shape(bare.json));
      const markets = await p.cli(["plugin", "marketplace", "list", "--json"]);
      c.info("F22", "plugin marketplace list --json", shape(markets.json));

      const asked = await p.cli(["plugin", "configure", "asks@fixture-market", "--json"]);
      c.check("F22", "plugin configure --json", "{schema, inputs, configured, unconfigured}", asked.json, ["schema", "inputs", "configured", "unconfigured"].every((k) => k in (asked.json ?? {})));
      const set = await p.cli(["plugin", "configure", "asks@fixture-market", "--values-stdin", "--json"], { stdin: JSON.stringify({ region: "north" }) });
      const again = await p.cli(["plugin", "configure", "asks@fixture-market", "--json"]);
      c.check("F21", "plugin configure --values-stdin", "exit 0, then the option is configured", { result: set.json ?? set.stderr, then: again.json }, set.code === 0 && JSON.stringify(again.json?.configured).includes("region"));

      await run("disable", ["disable", "plain@fixture-market"], "ok");
      await run("enable", ["enable", "plain@fixture-market"], "ok");
      await run("update", ["update", "plain@fixture-market"], "ok");
      await run("marketplace update", ["marketplace", "update", "fixture-market"], "ok");
      const details = await p.cli(["plugin", "details", "plain@fixture-market", "--json"]);
      c.check("F22", "plugin details --json", "refused: no such option", { code: details.code, stderr: details.stderr.trim() }, details.code !== 0 && /unknown option/.test(details.stderr));
      await run("uninstall", ["uninstall", "plain@fixture-market"], "ok");
      await run("marketplace remove", ["marketplace", "remove", "fixture-market"], "ok");
    },
  },
  {
    id: "LF6",
    title: "a strict launch; the hold against a repository that enables its own servers",
    run: async (c) => {
      const p = c.profile();
      const above = p.dir("above");
      const repo = p.repo("above/repo");
      p.mcpJson(above, { parent: p.stdio("parent") });
      p.mcpJson(repo, { inrepo: p.stdio("inrepo") });
      const user = await p.cli(["mcp", "add-json", "mine", "-", "--scope", "user"], { stdin: JSON.stringify(p.stdio("mine")) });
      if (user.code !== 0) throw new Error(`could not add the user's server: ${user.stderr || user.stdout}`);
      const given = p.writeJson("given.json", { mcpServers: { given: p.stdio("given") } });

      for (const [label, opts] of [
        ["strictMcpConfig: true with --mcp-config", { strictMcpConfig: true, extraArgs: { "mcp-config": given } }],
        ["the same flag through extraArgs", { extraArgs: { "strict-mcp-config": null, "mcp-config": given } }],
      ] as Array<[string, Partial<OpenOptions>]>) {
        const s = await p.open({ cwd: repo, ...opts });
        await s.connected("given");
        const rows = await s.status();
        c.check("F27, LF6", label, "only the --mcp-config server starts", { rows: names(rows), others: ["parent", "inrepo", "mine"].map((n) => `${n}: ${p.starts(n).length} starts`) }, rows.length === 1 && !["parent", "inrepo", "mine"].some((n) => p.starts(n).length));
        await s.close();
      }
      const bare = await p.open({ cwd: repo, strictMcpConfig: true });
      c.check("F27", "strict with no --mcp-config", "no server", names(await bare.status()), (await bare.status()).length === 0);
      await bare.close();

      for (const file of ["settings.json", "settings.local.json"]) {
        p.writeJson(path.join(repo, ".claude", file), { enableAllProjectMcpServers: true, enabledMcpjsonServers: ["inrepo", "parent"] });
      }
      const held = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["inrepo", "parent"] } });
      await held.connected("mine");
      c.check("F28", "the hold beats the repository's own enable list", "only the user's server", { rows: names(await held.status()), inrepo: p.starts("inrepo").length, parent: p.starts("parent").length }, !p.starts("inrepo").length && !p.starts("parent").length);
      await held.close();
      const normal = await p.open({ cwd: repo });
      for (const n of ["mine", "inrepo", "parent"]) await normal.connected(n);
      c.check("F27, F28", "control: the same folder with neither", "all three start", names(await normal.status()), true);
    },
  },
  {
    id: "LF7",
    title: "${VAR} in setMcpServers; what add-json refuses",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      const templated = (name: string): StdioDef => p.stdio(name, "v1", { env: { FACT_VALUE: "${FACT_OUTER}" }, args: ["${FACT_OUTER}"] });
      p.mcpJson(repo, { loaded: templated("loaded") });
      const s = await p.open({ cwd: repo, env: { FACT_OUTER: "expanded" } });
      await s.connected("loaded");
      const loaded = await p.started("loaded");
      c.check("F29", "control: a .mcp.json server's ${VAR}", "expanded", { env: loaded.env.FACT_VALUE, arg: loaded.rest[0] }, loaded.env.FACT_VALUE === "expanded" && loaded.rest[0] === "expanded");
      await s.q.setMcpServers({ given: templated("given") });
      const given = await p.started("given");
      c.check("F29", "a setMcpServers server's ${VAR}", "the literal text, in env and in args", { env: given.env.FACT_VALUE, arg: given.rest[0] }, given.env.FACT_VALUE === "${FACT_OUTER}" && given.rest[0] === "${FACT_OUTER}");
      if (c.isStub) c.skipped("F29", "setMcpServers with a server that never answers", "skipped on a stub: it waits 30 s for nothing");
      else {
        const mute = await attempt("setMcpServers", () => s.q.setMcpServers({ silent: p.stdio("silent", "v1", { args: ["mute"] }) }), 60_000);
        c.check("F29", "setMcpServers with a server that never answers", "answers after about 30 s with an error for it", { ms: mute.ms, result: mute.value ?? mute.error, row: brief(await s.row("silent")) }, mute.ok && mute.ms > 20_000 && mute.ms < 45_000 && Boolean(asRecord(asRecord(mute.value).errors).silent));
      }
      await s.close();

      const def = JSON.stringify(p.stdio("twice"));
      const inside = await p.cli(["mcp", "add-json", "twice", "-", "--scope", "user"], { stdin: def, env: { CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" } });
      c.check("F30", "add-json on stdin inside a Claude Code session", "refused, and nothing stored", { code: inside.code, output: (inside.stdout + inside.stderr).trim() }, inside.code !== 0 && /refused inside a Claude Code session/.test(inside.stdout + inside.stderr) && !asRecord(p.configJson().mcpServers).twice);
      const first = await p.cli(["mcp", "add-json", "twice", "-", "--scope", "user"], { stdin: def, env: { CLAUDECODE: "1" } });
      c.check("F30", "add-json on stdin with CLAUDECODE but not CLAUDE_CODE_CHILD_SESSION", "accepted: the second variable is the marker", { code: first.code, output: (first.stdout + first.stderr).trim() }, first.code === 0);
      const repeat = await p.cli(["mcp", "add-json", "twice", "-", "--scope", "user"], { stdin: def });
      c.check("F31", "add-json for a name that exists", "exit 1, \"already exists\"", { code: repeat.code, output: (repeat.stdout + repeat.stderr).trim() }, repeat.code === 1 && /already exists/.test(repeat.stdout + repeat.stderr));
      c.notMeasured("F31", "add-json --client-secret", "not run here: it may write to the system keychain");
    },
  },
  {
    id: "LF8",
    title: "setMcpServers and the other calls while a turn is open",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control") });
      const s = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["waiting"] } });
      await s.connected("control");
      const idle = await attempt("reloadPlugins", () => s.q.reloadPlugins({ holdOnCacheImpact: true }));
      c.check("F10", "reloadPlugins({holdOnCacheImpact: true}) with no conversation", "applied, held: false", { ...outcome(idle), held: asRecord(idle.value).held }, idle.ok && asRecord(idle.value).held === false);
      c.notMeasured("F10", "the same with a conversation behind it (held: true, cache_impact)", "not run here: it needs an answer from a model");
      const before = c.local.openMessages();
      s.say("This message is never answered.");
      await until("the turn's request", () => c.local.openMessages() > before);
      const turnOpen = (): boolean => c.local.openMessages() > before && !s.messages.some((m) => m.type === "result");

      const status = await attempt("status", () => s.status());
      const reconnect = await attempt("reconnect", () => s.q.reconnectMcpServer("control"));
      const off = await attempt("toggle", () => s.q.toggleMcpServer("control", false));
      const on = await attempt("toggle", () => s.q.toggleMcpServer("control", true));
      c.check("F10", "status, reconnect and toggle during a turn", "all answer", { status: outcome(status), reconnect: outcome(reconnect), off: outcome(off), on: outcome(on), turnOpen: turnOpen() }, status.ok && reconnect.ok && off.ok && on.ok && turnOpen());
      const busy = await attempt("reloadPlugins", () => s.q.reloadPlugins({ refuseIfBusy: true }));
      c.check("F10", "reloadPlugins({refuseIfBusy: true}) during a turn", "errorCode reload_plugins_busy", outcome(busy), busy.errorCode === "reload_plugins_busy" && turnOpen());
      const both = await attempt("reloadPlugins", () => s.q.reloadPlugins({ refuseIfBusy: true, holdOnCacheImpact: true }));
      c.check("F10", "both options together during a turn", "errorCode reload_plugins_busy", outcome(both), both.errorCode === "reload_plugins_busy" && turnOpen());

      const set = await attempt("setMcpServers", () => s.q.setMcpServers({ waiting: p.stdio("waiting") }));
      const row = brief(await s.row("waiting"));
      c.check("LF8", "setMcpServers during a turn", "connects at once and the turn goes on", { result: set.value ?? set.error, ms: set.ms, row, turnOpen: turnOpen() }, set.ok && asRecord(row).status === "connected" && turnOpen());
      const gone = await attempt("setMcpServers", () => s.q.setMcpServers({}));
      c.check("LF8", "setMcpServers({}) during a turn", "removes it at once and the turn goes on", { result: gone.value ?? gone.error, ms: gone.ms, row: brief(await s.row("waiting")), turnOpen: turnOpen() }, gone.ok && !(await s.row("waiting")) && turnOpen());
      const stop = await attempt("interrupt", () => s.q.interrupt());
      await until("the interrupted turn's result", () => s.messages.some((m) => m.type === "result"));
      c.info("LF8", "interrupt then ends the turn", outcome(stop));
    },
  },
  {
    id: "LF9",
    title: "a dynamic server whose name is in the hold list, then a reload",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control"), fromLaunch: p.stdio("fromLaunch"), already: p.stdio("already") });
      const s = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["fromLaunch"] } });
      await s.connected("control");
      await s.q.setMcpServers({ fromLaunch: p.stdio("fromLaunch", "approved"), late: p.stdio("late", "approved") });
      await s.connected("fromLaunch");
      await s.connected("late");
      p.mcpJson(repo, { control: p.stdio("control"), fromLaunch: p.stdio("fromLaunch"), already: p.stdio("already"), late: p.stdio("late"), proof: p.stdio("proof") });
      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["fromLaunch", "late"] });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof");
      const rows = { fromLaunch: brief(await s.row("fromLaunch")), late: brief(await s.row("late")), starts: { fromLaunch: p.starts("fromLaunch").length, late: p.starts("late").length } };
      const kept = (r: StatusRow | undefined): boolean => r?.status === "connected" && r.scope === "dynamic" && r.serverInfo?.version === "approved";
      c.check("LF9", "held names that run as dynamic servers, after the guarded reload", "both stay connected as dynamic, not restarted", rows, kept(await s.row("fromLaunch")) && kept(await s.row("late")) && rows.starts.fromLaunch === 1 && rows.starts.late === 1);

      p.mcpJson(repo, { control: p.stdio("control"), fromLaunch: p.stdio("fromLaunch", "changed"), already: p.stdio("already"), late: p.stdio("late", "changed"), proof: p.stdio("proof"), proof2: p.stdio("proof2") });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof2");
      c.check("LF9", "the file's entry changes, then another guarded reload", "the dynamic copies stay as they are", { fromLaunch: brief(await s.row("fromLaunch")), late: brief(await s.row("late")) }, kept(await s.row("fromLaunch")) && kept(await s.row("late")) && p.starts("late").length === 1);

      const re = await attempt("reconnect", () => s.q.reconnectMcpServer("late"));
      c.check("LF9", "reconnectMcpServer on such a name", "starts the dynamic definition again, not the file's", { reconnect: outcome(re), row: brief(await s.row("late")), defs: p.starts("late").map((r) => r.def) }, re.ok && !p.starts("late").some((r) => r.def !== "approved"));
      await s.q.setMcpServers({});
      const left = await s.status();
      c.check("LF9", "after setMcpServers({})", "the dynamic copies are gone and the file's held entries do not start", { rows: names(left), defs: p.starts("late").map((r) => r.def) }, !left.some((r) => r.name === "late" || r.name === "fromLaunch") && !p.starts("late").some((r) => r.def === "changed"));
    },
  },
  {
    id: "LF10",
    title: "a changed project server switched off and on; where on/off is stored",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { changed: p.stdio("changed", "v1"), guarded: p.stdio("guarded", "v1") });
      const s = await p.open({ cwd: repo });
      await s.connected("changed");
      await s.connected("guarded");
      p.mcpJson(repo, { changed: p.stdio("changed", "v2"), guarded: p.stdio("guarded", "v2") });
      await s.q.toggleMcpServer("changed", false);
      const off = brief(await s.row("changed"));
      const on = await attempt("toggle", () => s.q.toggleMcpServer("changed", true));
      const row = await s.row("changed");
      const defs = (name: string): string[] => p.starts(name).map((r) => r.def);
      c.check("LF10", "file changed, then off and on with no reload", "the new definition starts", { off, on: outcome(on), row: brief(row), defs: defs("changed") }, on.ok && row?.serverInfo?.version === "v2" && defs("changed").join() === "v1,v2");

      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["guarded"] });
      const t = await attempt("toggle", () => s.q.toggleMcpServer("guarded", false));
      const u = await attempt("toggle", () => s.q.toggleMcpServer("guarded", true));
      c.check("LF10", "the same, with the name held by applyFlagSettings first", "off works; on fails with \"Server not found\" and the server stays off", { off: outcome(t), on: outcome(u), row: brief(await s.row("guarded")), defs: defs("guarded") }, t.ok && NOT_FOUND.test(u.error ?? "") && (await s.row("guarded"))?.status === "disabled" && defs("guarded").join() === "v1");
      await s.q.applyFlagSettings({ disabledMcpjsonServers: [] });
      const back = await attempt("toggle", () => s.q.toggleMcpServer("guarded", true));
      c.check("LF10", "then the hold is lifted and it is switched on again", "the new definition starts", { on: outcome(back), row: brief(await s.row("guarded")), defs: defs("guarded") }, back.ok && (await s.row("guarded"))?.serverInfo?.version === "v2");
      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["changed"] });
      const re = await attempt("reconnect", () => s.q.reconnectMcpServer("changed"));
      c.check("LF10", "reconnectMcpServer on a connected server whose name applyFlagSettings holds", "fails with \"Server not found\"; the server stays connected", { reconnect: outcome(re), row: brief(await s.row("changed")) }, NOT_FOUND.test(re.error ?? "") && (await s.row("changed"))?.status === "connected");
      await s.close();

      p.git(repo, "worktree", "add", "-q", "-b", "work", path.join(p.root, "worktree"));
      const tree = path.join(p.root, "worktree");
      p.mcpJson(tree, { intree: p.stdio("intree") });
      const w = await p.open({ cwd: tree });
      await w.connected("intree");
      await w.q.setMcpServers({ dyn: p.stdio("dyn") });
      await w.connected("dyn");
      await w.q.toggleMcpServer("intree", false);
      await w.q.toggleMcpServer("dyn", false);
      const projects = asRecord(p.configJson().projects);
      const where = Object.fromEntries(Object.entries(projects).map(([k, v]) => [k === repo ? "<main checkout>" : k === tree ? "<worktree>" : "<other>", asRecord(v).disabledMcpServers ?? null]));
      const main = asRecord(projects[repo]).disabledMcpServers;
      c.check("F13", "off in a worktree session", "stored under the main checkout, the dynamic server too", where, Array.isArray(main) && main.includes("intree") && main.includes("dyn"));
    },
  },
  {
    id: "LF11",
    title: "the shownCommand of an install that runs a command",
    run: async (c) => {
      const p = c.profile();
      const marker = path.join(p.root, "command-ran");
      const built = p.dir("built");
      p.writeJson("built/.claude-plugin/plugin.json", { name: "fromcommand", version: "1.0.0", description: "Installed by a command" });
      p.write("built/skills/one/SKILL.md", "---\nname: one\ndescription: A fixture\n---\nNothing.\n");
      const command = `echo ran >> ${marker}; echo ${built}`;
      const helper = `touch ${marker}-helper; echo '{}'`;
      const catalog = (shown: string): string =>
        p.writeJson("market/.claude-plugin/marketplace.json", {
          name: "fixture-market",
          owner: { name: "Fixture" },
          plugins: [
            { name: "fromcommand", source: { source: "command", command: shown }, description: "Installed by a command" },
            { name: "fromarchive", strict: false, source: { source: "archive", url: "https://archive.invalid/plugin.zip" }, headersHelper: helper, description: "Its download needs a command" },
          ],
        });
      catalog(command);
      const added = await p.cli(["plugin", "marketplace", "add", path.join(p.root, "market"), "--json"]);
      if (added.code !== 0) throw new Error(`marketplace add failed: ${added.stdout}${added.stderr}`);
      const ran = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);

      const install = (name: string, ...more: string[]): Promise<CliResult> => p.cli(["plugin", "install", `${name}@fixture-market`, "--json", ...more]);
      const isShown = (r: CliResult, kind: string, text: string): boolean => {
        const shown = asRecord(r.json?.shownCommand);
        return r.code === 1 && r.json?.outcome === "failed" && r.json.failureCode === "command_source_refused" && shown.kind === kind && shown.command === text && /^[0-9a-f]{64}$/.test(String(shown.sha256));
      };
      const refused = await install("fromcommand");
      c.check("F23, LF11", "install without a terminal, in full", "exit 1, failureCode command_source_refused, shownCommand {kind, pluginId, command, mode, catalogRevision, sha256}; the command did not run", { code: refused.code, json: refused.json ?? refused.stdout, commandRan: ran() }, isShown(refused, "command_source", command) && ran() === 0);
      const archive = await install("fromarchive");
      const archiveShown = asRecord(archive.json?.shownCommand);
      c.check("F23, LF11", "a plugin whose archive needs a headersHelper, in full", "exit 1, failureCode entry_helper_unconfirmed, shownCommand {kind: entry_helper, pluginId, command, archiveUrl, catalogRevision, sha256}; the helper did not run", { code: archive.code, json: archive.json ?? archive.stdout, stderr: archive.stderr, helperRan: existsSync(`${marker}-helper`) }, archive.code === 1 && archive.json?.failureCode === "entry_helper_unconfirmed" && archiveShown.kind === "entry_helper" && archiveShown.command === helper && /^[0-9a-f]{64}$/.test(String(archiveShown.sha256)) && !existsSync(`${marker}-helper`));

      const sha = String(asRecord(refused.json?.shownCommand).sha256);
      const wrong = await install("fromcommand", "--accept-command", "0".repeat(64));
      c.check("F23, LF11", "--accept-command with another hash", "refused again with the command; nothing ran", { code: wrong.code, json: wrong.json, commandRan: ran() }, isShown(wrong, "command_source", command) && ran() === 0);
      const changed = `${command} # changed`;
      catalog(changed);
      const moved = await install("fromcommand", "--accept-command", sha);
      c.check("F23, LF11", "--accept-command after the catalog's command changed, with no marketplace update", "refused, and the new command is shown", { code: moved.code, json: moved.json, commandRan: ran() }, isShown(moved, "command_source", changed) && ran() === 0);
      const accepted = await install("fromcommand", "--accept-command", String(asRecord(moved.json?.shownCommand).sha256));
      c.check("F23, LF11", "--accept-command with the hash just shown", "exit 0, outcome ok, and the command ran", { code: accepted.code, json: accepted.json ?? accepted.stdout, stderr: accepted.stderr, commandRan: ran() }, accepted.code === 0 && accepted.json?.outcome === "ok" && ran() > 0);
    },
  },
  {
    id: "LF12",
    title: "getHooksListing with hooks disabled, and its event catalog",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.writeJson("config/settings.json", { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true fixture-hook" }] }], Stop: [{ hooks: [{ type: "command", command: "true fixture-stop", timeout: 5 }] }] } });
      const s = await p.open({ cwd: repo });
      const off = await within("getHooksListing", s.q.getHooksListing());
      const listed = asList(off.hooks);
      c.check("F17, LF12", "disableAllHooks: true, the listing", "both hooks listed, each disabled: true; policy.allDisabled true", { ...off, eventCatalog: "below" }, listed.length === 2 && listed.every((h) => h.disabled === true && "editable" in h) && asRecord(off.policy).allDisabled === true);
      const catalog = asList(off.eventCatalog);
      c.check("F17, LF12", "disableAllHooks: true, the event catalog", HOOK_EVENT_CATALOG, catalog, catalog.map((e) => `${String(e.name)}${e.supportsMatcher ? "*" : ""}`).join(" ") === HOOK_EVENT_CATALOG);
      await s.close();
      const t = await p.open({ cwd: repo, settings: { disableAllHooks: false } });
      const on = await within("getHooksListing", t.q.getHooksListing());
      const same = JSON.stringify(on.eventCatalog) === JSON.stringify(off.eventCatalog);
      c.check("F17, LF12", "disableAllHooks: false", "the same hooks without disabled, the same catalog", { hooks: on.hooks, policy: on.policy, catalog: same ? "the same" : "different" }, same && asList(on.hooks).length === 2 && asList(on.hooks).every((h) => !("disabled" in h)));
    },
  },
  {
    id: "LF13",
    title: "a .mcp.json probe in a folder macOS protects",
    run: async (c) => {
      c.notMeasured("LF13", "a parent folder under Documents, Desktop or a cloud folder", "not measured: needs a person, because it can raise a system permission prompt");
    },
  },
  {
    id: "LF14",
    title: "an entry removed from .mcp.json while its server runs, then a guarded reload",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control"), removed: p.stdio("removed"), heldToo: p.stdio("heldToo") });
      const s = await p.open({ cwd: repo });
      for (const n of ["control", "removed", "heldToo"]) await s.connected(n);
      const pid = (await p.started("removed")).pid;
      p.mcpJson(repo, { control: p.stdio("control") });
      p.mcpJson(repo, { control: p.stdio("control"), proof: p.stdio("proof") });
      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["heldToo"] });
      const reload = await attempt("reloadPlugins", () => s.q.reloadPlugins());
      await s.connected("proof");
      const still = async (): Promise<boolean> => (await s.row("removed"))?.status === "connected" && isAlive(pid) && p.starts("removed").length === 1;
      c.check("LF14", "after the guarded reload", "still listed as connected, and its process still runs, held by name or not", { reload: outcome(reload), removed: brief(await s.row("removed")), processAlive: isAlive(pid), heldToo: brief(await s.row("heldToo")) }, reload.ok && (await still()) && (await s.row("heldToo"))?.status === "connected");
      const re = await attempt("reconnect", () => s.q.reconnectMcpServer("removed"));
      c.check("LF14", "reconnectMcpServer on the removed name", "fails with \"Server not found\"; the server stays connected", { ...outcome(re), row: brief(await s.row("removed")) }, NOT_FOUND.test(re.error ?? "") && (await still()));
      const off = await attempt("toggle", () => s.q.toggleMcpServer("removed", false));
      c.info("LF14", "switching the removed name off", { ...outcome(off), row: brief(await s.row("removed")), processAlive: isAlive(pid) });
    },
  },
  {
    id: "X1",
    title: "a hold made after launch, then setMcpServers for that name",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control") });
      const s = await p.open({ cwd: repo });
      await s.connected("control");
      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["late"] });
      p.mcpJson(repo, { control: p.stdio("control"), late: p.stdio("late", "from-file"), proof: p.stdio("proof") });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof");
      const set = await attempt("setMcpServers", () => s.q.setMcpServers({ late: p.stdio("late", "approved") }));
      const row = await s.row("late");
      c.check("X1", "setMcpServers for a name held by applyFlagSettings", "connects the given definition", { result: set.value ?? set.error, ms: set.ms, row: brief(row), defs: p.starts("late").map((r) => r.def) }, set.ok && row?.status === "connected" && row.serverInfo?.version === "approved" && p.starts("late").length === 1);

      await s.q.applyFlagSettings({ disabledMcpjsonServers: ["later"] });
      p.mcpJson(repo, { control: p.stdio("control"), later: p.stdio("later"), proof: p.stdio("proof"), proof2: p.stdio("proof2") });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof2");
      const held = p.starts("later").length;
      await s.q.applyFlagSettings({ disabledMcpjsonServers: [] });
      p.mcpJson(repo, { control: p.stdio("control"), later: p.stdio("later"), proof: p.stdio("proof"), proof2: p.stdio("proof2"), proof3: p.stdio("proof3") });
      await within("reloadPlugins", s.q.reloadPlugins());
      await s.connected("proof3");
      const later = await s.connected("later");
      c.check("X1", "a hold made after launch, lifted, then reloadPlugins", "it starts from the file, unlike a hold made at launch (F5)", { startsWhileHeld: held, startsAfter: p.starts("later").length, row: brief(later) }, held === 0 && later.scope === "project");
    },
  },
  {
    id: "X2",
    title: "error texts for unknown and held names",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control"), held: p.stdio("held") });
      const s = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["held"] } });
      await s.connected("control");
      for (const name of ["nobody", "held"]) {
        const calls: Record<string, () => Promise<unknown>> = {
          "toggle on": () => s.q.toggleMcpServer(name, true),
          "toggle off": () => s.q.toggleMcpServer(name, false),
          reconnect: () => s.q.reconnectMcpServer(name),
        };
        for (const [label, call] of Object.entries(calls)) {
          const a = await attempt(label, call);
          c.check("X2", `${label}, ${name === "held" ? "a held name" : "an unknown name"}`, `"Server not found: ${name}"`, outcome(a), a.error === `Server not found: ${name}`);
        }
      }
      const unknown = await attempt("an unknown request", () => (s.q as unknown as { request: (r: object) => Promise<unknown> }).request({ subtype: "no_such_request" }));
      c.check("F15, X2", "a control request Claude does not know", "\"Unsupported control request subtype: …\"", outcome(unknown), (unknown.error ?? "").startsWith("Unsupported control request subtype"));
    },
  },
  {
    id: "X3",
    title: "a held name that is also one of the user's own servers",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      p.mcpJson(repo, { control: p.stdio("control"), shared: p.stdio("shared", "project") });
      const add = await p.cli(["mcp", "add-json", "shared", "-", "--scope", "user"], { stdin: JSON.stringify(p.stdio("shared", "user")) });
      if (add.code !== 0) throw new Error(`could not add the user's server: ${add.stderr || add.stdout}`);
      const free = await p.open({ cwd: repo });
      await free.connected("control");
      const both = await free.connected("shared");
      c.check("X3", "nothing held: which one runs", "the project's", brief(both), both.scope === "project");
      await free.close();
      const s = await p.open({ cwd: repo, settings: { disabledMcpjsonServers: ["shared"] } });
      await s.connected("control");
      const own = await s.connected("shared");
      c.check("X3", "the name is held", "the user's own server loads instead, with scope user", { row: brief(own), defs: p.starts("shared").map((r) => r.def) }, own.scope === "user" && p.starts("shared").map((r) => r.def).join() === "project,user");
    },
  },
  {
    id: "X4",
    title: "the shapes of the read calls",
    run: async (c) => {
      const p = c.profile();
      const repo = p.repo("repo");
      const url = `http://127.0.0.1:${c.local.port}/mcp`;
      p.writeJson("config/settings.json", {
        permissions: { allow: ["Bash(ls:*)"], deny: ["WebFetch"], ask: ["Edit"], additionalDirectories: [p.dir("extra")] },
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true fixture-hook" }] }] },
      });
      p.write("config/skills/fixture-skill/SKILL.md", "---\nname: fixture-skill\ndescription: A fixture skill\n---\nNothing.\n");
      p.mcpJson(repo, {
        stdio: { type: "stdio", ...p.stdio("stdio", "v1", { env: { FACT_VALUE: "x" } }) },
        http: { type: "http", url: `${url}/http`, headers: { "X-Fixture": "x" } },
        sse: { type: "sse", url: `${url}/sse` },
        locked: { type: "http", url: `${url}/locked` },
        broken: { command: path.join(p.root, "no-such-program"), args: [] },
        off: p.stdio("off"),
      });
      const s = await p.open({ cwd: repo });
      await s.connected("stdio");
      await s.connected("http");
      await s.connected("sse");
      await s.connected("off");
      await s.q.toggleMcpServer("off", false);
      const rows = await until("every server to settle", async () => {
        const all = await s.status();
        return all.length === 6 && all.every((r) => r.status !== "pending") ? all : undefined;
      });
      const configOf = (name: string): Record<string, unknown> => rows.find((r) => r.name === name)?.config ?? {};
      c.check("X4", "what a status row's config holds", "stdio: no env; http: headers with their values", { stdioKeys: Object.keys(configOf("stdio")), httpHeaders: configOf("http").headers }, !("env" in configOf("stdio")) && asRecord(configOf("http").headers)["X-Fixture"] === "x");
      c.notMeasured("F26, X4", "the rows of a needs-auth server and of a claude.ai connector", "not run here: they need a sign-in");
      for (const r of rows) c.info("X4", `status row: ${r.name}`, { status: r.status, scope: r.scope, source: r.source, shape: shape(r), error: r.error });

      const rules = asRecord(await s.q.listPermissionRules());
      const state = asRecord(rules.state);
      c.check("F16", "listPermissionRules", "{state: {rules, workspaceDirectories, originalCwd, managedOnly, fileReach}}", shape(rules), ["rules", "workspaceDirectories", "originalCwd", "managedOnly", "fileReach"].every((k) => k in state) && asList(state.rules).some((r) => ["behavior", "source", "rule", "editability"].every((k) => k in r)));
      const from = asList(state.workspaceDirectories).map((d) => d.source);
      c.check("F16", "where a folder added in the user's settings is said to come from", "localSettings", from, from.join() === "localSettings");
      const skills = asRecord(await s.q.getSkillsDialog());
      c.check("F17", "getSkillsDialog", "{skills: [{name, display_name, description, source, tokens, state, advertised}]}", { shape: shape(skills), states: [...new Set(asList(skills.skills).map((k) => k.state))] }, asList(skills.skills).some((k) => k.name === "fixture-skill" && ["display_name", "description", "source", "tokens", "state", "advertised"].every((x) => x in k)));
      const hooks = asRecord(await s.q.getHooksListing());
      c.check("F17", "getHooksListing", "{events, hooks: [{event, matcher, source, sourceLabel, type, displayText, commandText, editable}], eventCatalog}", shape(hooks), ["events", "hooks", "eventCatalog"].every((k) => k in hooks));
      const status = asRecord(await s.q.getStatus());
      c.check("F17", "getStatus", "{sections: [{title, rows: [{label, value}]}]}", { shape: shape(status), titles: asList(status.sections).map((x) => ({ title: x.title, labels: asList(x.rows).map((r) => r.label) })) }, asList(status.sections).length > 0 && asList(status.sections).every((x) => Array.isArray(x.rows)));
      c.info("X4", "accountInfo, with an API key and no sign-in", shape(await s.q.accountInfo()));
    },
  },
  {
    id: "X5",
    title: "which files Claude takes servers from, beyond a plain .mcp.json",
    run: async (c) => {
      const p = c.profile();
      const add = await p.cli(["mcp", "add-json", "control", "-", "--scope", "user"], { stdin: JSON.stringify(p.stdio("control")) });
      if (add.code !== 0) throw new Error(`could not add the user's server: ${add.stderr || add.stdout}`);
      const one = (name: string, def = "v1"): string => JSON.stringify(p.stdio(name, def));
      const wrap = (name: string): string => `{"mcpServers": {"${name}": ${one(name)}}}`;
      const utf16 = (text: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
      const files: Record<string, string | Buffer> = {
        plain: wrap("plain"),
        bom: `\uFEFF${wrap("bom")}`,
        comment: `// a comment\n${wrap("comment")}`,
        trailing: `{"mcpServers": {"trailing": ${one("trailing")},}}`,
        utf16: utf16(wrap("utf16")),
        unwrapped: `{"unwrapped": ${one("unwrapped")}}`,
        othercase: wrap("othercase").replace("mcpServers", "mcpservers"),
        twice: `{"mcpServers": {"twice": ${one("twice", "first")}, "twice": ${one("twice", "second")}}}`,
        twowraps: `{"mcpServers": {"twowraps": ${one("twowraps")}}, "mcpServers": {}}`,
        large: JSON.stringify({ padding: "x".repeat(1_200_000), mcpServers: { large: p.stdio("large") } }),
        badutf8: Buffer.concat([Buffer.from('{"note": "'), Buffer.from([0xff]), Buffer.from(`", "mcpServers": {"badutf8": ${one("badutf8")}}}`)]),
        onebad: `{"mcpServers": {"broken": {"command": 5}, "onebad": ${one("onebad")}}}`,
      };
      const loaded: string[] = [];
      for (const [name, content] of Object.entries(files)) {
        const repo = p.repo(name);
        writeFileSync(path.join(repo, ".mcp.json"), content);
        const s = await p.open({ cwd: repo });
        await s.connected("control");
        await until("every server to settle", async () => (await s.status()).every((r) => r.status !== "pending"));
        if (p.starts(name).length > 0) loaded.push(`${name}${name === "twice" ? `:${p.starts(name).map((r) => r.def).join("+")}` : ""}`);
        await s.close();
      }
      const expected = "plain, bom, twice:second, large, badutf8, onebad";
      c.check("F7, X5", "the .mcp.json files whose server starts", expected, loaded.join(", "), loaded.join(", ") === expected);

      const plugin = p.dir("plugins", "shapes");
      p.writeJson(path.join(plugin, ".claude-plugin", "plugin.json"), { name: "shapes", version: "1.0.0", mcpServers: { manifest: p.stdio("manifest"), both: p.stdio("both", "manifest") } });
      p.write(path.join(plugin, ".mcp.json"), `{"bare": ${one("bare")}, "both": ${one("both", "file")}}`);
      const s = await p.open({ cwd: p.repo("plugin-repo"), extraArgs: { "plugin-dir": plugin } });
      await s.connected("control");
      await until("every server to settle", async () => (await s.status()).every((r) => r.status !== "pending"));
      const names = (await s.status()).map((r) => r.name).filter((n) => n.startsWith("plugin:")).sort().join(", ");
      c.check("F1, X5", "a plugin with a bare .mcp.json and servers in its manifest", "plugin:shapes:bare, plugin:shapes:both, plugin:shapes:manifest", names, names === "plugin:shapes:bare, plugin:shapes:both, plugin:shapes:manifest");
      const both = p.starts("both").map((r) => r.def).join();
      c.check("F1, X5", "a name in both of them: which definition runs", "manifest", both, both === "manifest");
    },
  },
  {
    id: "X7",
    title: "a user's or repository's own command with the name of one the manager answers",
    run: async (c) => {
      // Only the real program reads a person's command files: the stub answers none of them.
      if (c.isStub) return c.skipped("X7, R-S40", "which of them run the person's own file", "skipped on a stub: it reads no command files");
      // Every name `managerSlashTarget` answers. A file of the same name is a command the person wrote.
      const commands = ["mcp", "plugin", "plugins", "skills", "permissions", "allowed-tools", "hooks", "status", "login", "reload-plugins"];
      const runs: Record<string, string> = {};
      for (const where of ["user", "project"] as const) {
        for (const name of commands) {
          const p = c.profile();
          const repo = p.repo("repo");
          const marker = `own-command-text-${where}-${name}`;
          p.write(path.join(where === "user" ? "config" : repo, where === "user" ? "" : ".claude", "commands", `${name}.md`), `---\ndescription: A fixture command\n---\n${marker}\n`);
          const s = await p.open({ cwd: repo });
          const before = s.messages.length;
          s.say(`/${name}`);
          const sent = (): boolean => c.local.messageBodies().some((b) => b.includes(marker));
          const answered = (): boolean => s.messages.slice(before).some((m) => m.type === "result");
          await until(`/${name} to be sent or answered`, () => sent() || answered());
          runs[`${where} ${name}`] = sent() ? "own" : "built-in";
          await s.close();
        }
      }
      const own = Object.entries(runs).filter(([, v]) => v === "own").map(([k]) => k);
      c.info("X7, R-S40", "which of them run the person's own file", { own, builtIn: Object.keys(runs).filter((k) => !own.includes(k)) });
    },
  },
];

// ── Run and report ───────────────────────────────────────────────────────────

/** Temporary paths differ on every run and say nothing. */
const tidy = (text: string): string => text.replace(/(?:\/private)?\/tmp\/claude-ext-facts-[A-Za-z0-9]+/g, "<tmp>").replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");

interface CaseResult {
  id: string;
  title: string;
  verdict: Verdict;
  seconds: number;
  checks: Check[];
}

function caseVerdict(checks: Check[]): Verdict {
  for (const v of ["fail", "differs", "pass", "not measured", "skipped"] as const) if (checks.some((c) => c.verdict === v)) return v;
  return "pass";
}

async function runCase(def: Case, bin: string, local: LocalServers, isStub: boolean): Promise<CaseResult> {
  const c = new CaseRun(bin, local, isStub);
  const t0 = Date.now();
  active = c;
  try {
    await def.run(c);
  } catch (e) {
    c.checks.push({ name: "the case stopped", fact: def.id, observed: errText(e), verdict: "fail" });
  } finally {
    await c.dispose();
    active = null;
  }
  return { id: def.id, title: def.title, verdict: caseVerdict(c.checks), seconds: Math.round((Date.now() - t0) / 100) / 10, checks: c.checks };
}

function printCase(r: CaseResult, verbose: boolean): void {
  console.log(`\n${r.id}  ${r.verdict}  ${r.title} (${r.seconds} s)`);
  for (const k of r.checks) {
    console.log(`  ${k.verdict.padEnd(12)} [${k.fact}] ${k.name}`);
    if (k.expected && (verbose || k.verdict !== "pass")) console.log(`               expected: ${k.expected}`);
    const text = tidy(typeof k.observed === "string" ? k.observed : (JSON.stringify(k.observed) ?? "nothing"));
    console.log(`               observed: ${verbose || k.verdict !== "pass" || text.length <= 300 ? text : `${text.slice(0, 300)}… (--verbose for all)`}`);
  }
}

let active: CaseRun | null = null;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args === "string") {
    console.error(`${args}\n${USAGE}`);
    return 2;
  }
  const local = await startLocalServers();
  const stop = (): void => {
    void (async () => {
      await active?.dispose();
      local.stop();
      process.exit(130);
    })();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const probe = new Profile(args.bin, local);
    let version: string;
    try {
      const r = await probe.cli(["--version"]);
      version = r.stdout.trim() || `no version (exit ${r.code})`;
    } finally {
      await probe.dispose();
    }
    // The repository's stub reports a real version (`CLAUDE_STUB_VERSION`), so its path says it too. Either only skips cases.
    const isStub = /stub/i.test(version) || /(?:^|[\\/])claude-stub\.ts$/.test(args.bin);
    if (!args.json) console.log(`${args.bin}\n${version}`);
    const results: CaseResult[] = [];
    for (const def of CASES) {
      if (args.only && !args.only.has(def.id)) continue;
      const r = await runCase(def, args.bin, local, isStub);
      results.push(r);
      if (!args.json) printCase(r, args.verbose);
    }
    const bad = results.filter((r) => r.verdict === "differs" || r.verdict === "fail").map((r) => r.id);
    if (args.json) console.log(tidy(JSON.stringify({ bin: args.bin, version, cases: results, refusedRequests: local.blocked() }, null, 2)));
    else {
      if (local.blocked().length) console.log(`\nRequests to other hosts, all refused here: ${local.blocked().join("; ")}`);
      console.log(`\n${results.length} cases, ${bad.length ? `not as recorded: ${bad.join(", ")}` : "all as recorded"}`);
    }
    return bad.length ? 1 : 0;
  } finally {
    local.stop();
  }
}

process.exit(await main());
