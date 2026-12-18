// POSIX-only test suite (the Claude stub is a shebang script).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// `agent-host ext-session` (claude-ext-session.ts) as the core starts it: the real host command, the real Agent SDK and the
// Claude stub, spoken to in lines on stdin and stdout (docs/plans/claude-mcp-plugins-parity.md §3.5, §7.3).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtSessionConfig, ExtSessionReply } from "./claude-ext-session.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "cext-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { childEnv, coreSpawn } = await import("../core-spawn.ts");
const { claudeStubEnv, claudeStubPath, readStubExtEvents, readStubLog, readStubStarts, seedStubExt, stubIn } = await import("../fixtures/claude/index.ts");
const { makeStubDirs } = await import("../fixtures/claude/claude-stub-test-util.ts");
const { runClaudeExtSession } = await import("./claude-ext-session.ts");
const { resolveHostCommand } = await import("./entry.ts");
const { pidAlive, waitUntil } = await import("./host-test-util.ts");
const { endVerified, readProcIdRetry } = await import("./process-tree.ts");

/**
 * Ends a process this test started, its pid read from a file, through the verified path (CLAUDE.md: a test ends only a pid it
 * started, through the same check): its identity is read first, so only that process is signalled. `termWaitMs` 0: SIGKILL
 * follows the SIGTERM at once, as a process that dies does.
 */
async function endStarted(pid: number, id?: Awaited<ReturnType<typeof readProcIdRetry>>): Promise<Awaited<ReturnType<typeof endVerified>> | null> {
  const known = id ?? (await readProcIdRetry(pid));
  if (known === null || known === "lookup-failed") return null;
  return endVerified(known, { alone: true, termWaitMs: 0, unverifiedWaitMs: 1_000 });
}

type Dirs = ReturnType<typeof makeStubDirs>;
type StubEnv = Parameters<typeof claudeStubEnv>[0];
type Rec = Record<string, unknown>;

const t = test.skipIf(AGETOR_WINDOWS_SKIP);
const children: ExtChild[] = [];
let n = 0;
const dirs = (): Dirs => makeStubDirs(ROOT, `c${(n += 1)}`);
const write = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

/** The child, as the core holds it. */
class ExtChild {
  readonly replies: ExtSessionReply[] = [];
  readonly proc: Bun.Subprocess<"pipe", "pipe", "inherit">;
  private ids = 0;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(readonly d: Dirs, ext: StubEnv["ext"] = {}) {
    const { argv } = resolveHostCommand({ dataDir: path.join(ROOT, "data"), id: "ext-session", args: ["ext-session"] });
    const env = childEnv({ ...claudeStubEnv({ configDir: d.configDir, log: d.logFile, ext }) });
    this.proc = coreSpawn(argv, { cwd: ROOT, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" }) as typeof this.proc;
    this.reader = this.proc.stdout.getReader();
    void this.read();
    children.push(this);
  }
  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let rest = "";
    for (;;) {
      const { done, value } = await this.reader.read().catch(() => ({ done: true, value: undefined }));
      if (done || !value) return;
      const parts = (rest + decoder.decode(value, { stream: true })).split("\n");
      rest = parts.pop()!;
      // Anything that is not a reply would break the core's reader, so it fails here too.
      for (const line of parts) this.replies.push(JSON.parse(line) as ExtSessionReply);
    }
  }
  line(text: string): void {
    void this.proc.stdin.write(`${text}\n`);
    void this.proc.stdin.flush();
  }
  configure(over: Partial<ExtSessionConfig> = {}): this {
    this.line(JSON.stringify({ bin: claudeStubPath(), cwd: this.d.cwd, settings: {}, extraArgs: {}, ...over }));
    return this;
  }
  ask(op: string, args?: unknown): string {
    const id = `r${(this.ids += 1)}`;
    this.line(JSON.stringify({ id, op, ...(args === undefined ? {} : { args }) }));
    return id;
  }
  reply(id: string): Promise<ExtSessionReply> {
    return waitUntil(() => this.replies.find((r) => r.id === id), 30_000, `the reply to ${id}`);
  }
  async call(op: string, args?: unknown): Promise<any> {
    const r = await this.reply(this.ask(op, args));
    if (!r.ok) throw new Error(`${op}: ${r.code} ${r.message}`);
    return r.data;
  }
  async row(name: string, status = "connected"): Promise<Rec> {
    for (;;) {
      const row = ((await this.call("status")) as Rec[]).find((r) => r.name === name);
      if (row?.status === status) return row;
      if (row && row.status !== "pending") throw new Error(`${name} is ${String(row.status)}`);
    }
  }
  /** The core goes: both ends of the pipe. */
  async vanish(): Promise<void> {
    await this.reader.cancel();
    this.eof();
  }
  eof(): void {
    void this.proc.stdin.end();
  }
  claudePid(): number {
    const e = readStubLog(this.d.logFile).find((x) => x.dir === "argv");
    if (e?.dir !== "argv") throw new Error("the stub never started");
    return e.pid;
  }
}

afterAll(async () => {
  for (const c of children) c.eof();
  await Promise.all(children.map((c) => c.proc.exited));
  rmTestRoot(ROOT, path.join(ROOT, "data"));
  restoreEnv();
});

describe("a session with no task", () => {
  t("the first line configures it, ops answer, and the end of stdin ends it with 0 and takes claude along", async () => {
    const d = dirs();
    write(path.join(d.cwd, ".mcp.json"), { mcpServers: { held: { command: "npx", args: ["x"] }, free: { command: "npx", args: ["y"] } } });
    write(path.join(d.configDir, ".claude.json"), { mcpServers: { mine: { type: "http", url: "https://mine.example.invalid/mcp", headers: { "X-Plain": "header-value-1234" } } } });
    write(path.join(d.configDir, "settings.json"), { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } });
    const c = new ExtChild(d).configure({ settings: { disabledMcpjsonServers: ["held"] } });

    expect(await c.call("capabilities")).toMatchObject({
      claudeVersion: "2.1.350", // the session's own answer: the core does not have to know it
      launch: { disabledMcpjsonServers: ["held"], deniedMcpServers: [], strict: false },
      held: ["held"],
      hold: null,
      dynamic: [],
    });
    await c.row("free");
    expect((await c.row("mine")).config).toEqual({ type: "http", url: "https://mine.example.invalid/mcp", headers: { "X-Plain": "•••" } });
    expect(((await c.call("status")) as Rec[]).map((r) => r.name).sort()).toEqual(["free", "mine"]);
    expect(readStubStarts(d.configDir).map((s) => s.name)).not.toContain("held");

    // A change and the read after it, over the same session.
    expect(await c.call("dynamic-add", { name: "held", definition: { command: "npx", args: ["x"] }, fingerprint: "f1" })).toEqual({ connected: true });
    expect(await c.row("held")).toMatchObject({ scope: "dynamic" });
    expect(await c.call("capabilities")).toMatchObject({ dynamic: [{ name: "held", fingerprint: "f1" }] });
    expect(await c.call("toggle", { name: "free", enabled: false })).toBeNull();
    for (const op of ["skills", "rules", "hooks", "info"]) expect(await c.call(op), op).toBeObject();
    expect(await c.reply(c.ask("reconnect", { name: "nobody" }))).toEqual({ id: expect.any(String), ok: false, code: "failed", message: "Server not found: nobody" });

    const claude = c.claudePid();
    expect(pidAlive(claude)).toBe(true);
    c.eof();
    expect(await c.proc.exited).toBe(0);
    expect(pidAlive(claude)).toBe(false);

    // §7.0 invariant 12: no prompt, no hook, nothing saved, though the account has a SessionStart hook.
    const events = readStubExtEvents(d.configDir);
    expect(events.map((e) => e.event)).toEqual(["session"]);
    expect(events[0]).toMatchObject({ persist: false, hooksDisabled: true });
    expect(existsSync(path.join(d.configDir, "projects"))).toBe(false);
    expect(stubIn(readStubLog(d.logFile)).filter((m) => m.type === "user")).toEqual([]);
  }, 60_000);

  t("a strict hold and hidden connectors reach claude, and hooks stay off whatever the settings say", async () => {
    const d = dirs();
    write(path.join(d.cwd, ".mcp.json"), { mcpServers: { project: { command: "npx", args: ["x"] } } });
    const c = new ExtChild(d).configure({
      settings: { deniedMcpServers: [{ serverName: "claude.ai Acme" }], disableAllHooks: false } as never,
      extraArgs: { "strict-mcp-config": null },
      reason: "unreadable",
    });
    expect(await c.call("capabilities")).toMatchObject({ launch: { strict: true, reason: "unreadable", deniedMcpServers: [{ serverName: "claude.ai Acme" }] } });
    expect(await c.call("status")).toEqual([]);
    const [session] = readStubExtEvents(d.configDir);
    const argv = session!.argv as string[];
    expect(argv).toContain("--strict-mcp-config");
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({ deniedMcpServers: [{ serverName: "claude.ai Acme" }], disableAllHooks: true });
    c.eof();
    expect(await c.proc.exited).toBe(0);
  }, 60_000);

  t("a bad line gets an error and the next one is served, before the configuration and after it", async () => {
    const c = new ExtChild(dirs());
    const bad = async (line: string): Promise<ExtSessionReply> => {
      const at = c.replies.length;
      c.line(line);
      return await waitUntil(() => c.replies[at], 30_000, `an answer to ${line}`);
    };
    expect(await bad("not json")).toEqual({ id: null, ok: false, code: "invalid", message: "the line is not JSON" });
    // A request that comes first is told so under its own id, and a hold that cannot be read is not taken for "nothing is held".
    expect(await bad('{"id":"early","op":"status"}')).toMatchObject({ id: "early", ok: false, code: "invalid" });
    const base = { bin: claudeStubPath(), cwd: c.d.cwd, extraArgs: {} };
    expect(await bad(JSON.stringify({ ...base, settings: { disabledMcpjsonServers: "held" } }))).toMatchObject({ ok: false, code: "invalid" });
    expect(await bad(JSON.stringify({ ...base, settings: { deniedMcpServers: ["x"] } }))).toMatchObject({ ok: false, code: "invalid" });
    expect(existsSync(c.d.logFile)).toBe(false); // no claude was started for any of them

    c.configure();
    expect(await c.call("status")).toEqual([]);
    expect(await bad("[1]")).toMatchObject({ id: null, ok: false, code: "invalid" });
    expect(await bad('{"op":"status"}')).toMatchObject({ id: null, ok: false, code: "invalid" });
    expect(await bad('{"id":"x1","op":"no-such-op"}')).toMatchObject({ id: "x1", ok: false, code: "unsupported" });
    expect(await bad('{"id":"x2","op":"reconnect"}')).toMatchObject({ id: "x2", ok: false, code: "invalid" });
    expect(await c.call("status")).toEqual([]);
    c.eof();
    expect(await c.proc.exited).toBe(0);
  }, 60_000);

  t("a claude without a request says so for that op only (F15)", async () => {
    const c = new ExtChild(dirs(), { unsupported: ["claude_authenticate", "reload_plugins"] }).configure();
    expect(await c.reply(c.ask("login-start"))).toMatchObject({ ok: false, code: "unsupported" });
    expect(await c.reply(c.ask("reload-plugins", { holdOnCacheImpact: true }))).toMatchObject({ ok: false, code: "unsupported" });
    expect(await c.call("status")).toEqual([]);
  }, 60_000);

  t("an open account sign-in holds up nothing, and is answered when the session closes", async () => {
    const c = new ExtChild(dirs()).configure();
    const urls = (await c.call("login-start")) as { manualUrl: string; automaticUrl: string };
    expect(urls.manualUrl).toStartWith("https://");
    const wait = c.ask("login-wait");
    expect(await c.call("status")).toEqual([]);
    expect(await c.call("hold", { disabledMcpjsonServers: ["later"] })).toBeNull();
    expect(c.replies.find((r) => r.id === wait)).toBeUndefined();
    c.eof();
    expect(await c.proc.exited).toBe(0);
    expect(await c.reply(wait)).toMatchObject({ ok: false, code: "no-session" });
  }, 60_000);

  t("a sign-in by code answers the wait", async () => {
    const c = new ExtChild(dirs()).configure();
    const { manualUrl } = (await c.call("login-start")) as { manualUrl: string };
    const wait = c.ask("login-wait");
    expect(await c.call("login-code", { code: "good-code", state: new URL(manualUrl).searchParams.get("state") })).toBeNull();
    expect(await c.reply(wait)).toEqual({ id: wait, ok: true, data: { done: true } });
  }, 60_000);

  t("an MCP sign-in: the address, then the callback, then the reconnect the core asks for", async () => {
    const d = dirs();
    seedStubExt(d.configDir, { servers: { locked: { status: "needs-auth" } } });
    write(path.join(d.configDir, ".claude.json"), { mcpServers: { locked: { type: "http", url: "https://locked.example.invalid/mcp" } } });
    const c = new ExtChild(d).configure();
    await c.row("locked", "needs-auth");
    const start = (await c.call("auth-start", { name: "locked" })) as { authUrl: string; callbackExpected: boolean; requiresUserAction: boolean };
    expect(start).toEqual({ authUrl: expect.stringContaining("https://auth.stub.invalid/"), callbackExpected: true, requiresUserAction: true });
    const state = new URL(start.authUrl).searchParams.get("state");
    const refused = await c.reply(c.ask("auth-callback", { name: "locked", url: "http://localhost:41999/callback?code=one-time-77&state=other" }));
    expect(refused).toMatchObject({ ok: false, code: "failed" });
    expect(JSON.stringify(refused)).not.toContain("one-time-77");
    expect(await c.call("auth-callback", { name: "locked", url: `http://localhost:41999/callback?code=one-time-77&state=${state}` })).toBeNull();
    expect(await c.call("reconnect", { name: "locked" })).toBeNull();
    await c.row("locked");
    expect(await c.call("auth-clear", { name: "locked" })).toBeNull();
    await c.row("locked", "needs-auth");
  }, 60_000);
});

describe("how it ends", () => {
  t("stdin that ends before any configuration is 0", async () => {
    const c = new ExtChild(dirs());
    c.eof();
    expect(await c.proc.exited).toBe(0);
    expect(existsSync(c.d.logFile)).toBe(false);
  }, 60_000);

  t("a claude that cannot start: the request gets the reason, then the child leaves with 1", async () => {
    const c = new ExtChild(dirs()).configure({ bin: path.join(ROOT, "no-such-claude") });
    const r = await c.reply(c.ask("status"));
    expect(r).toMatchObject({ ok: false, code: "no-session" });
    expect((r as { message: string }).message).toContain("no-such-claude");
    expect(await c.proc.exited).toBe(1);
  }, 60_000);

  t("a request that comes long after claude failed to start still gets the reason", async () => {
    const replies: ExtSessionReply[] = [];
    const bytes = (v: unknown): Uint8Array => new TextEncoder().encode(`${JSON.stringify(v)}\n`);
    let run!: Promise<number>;
    async function* input(): AsyncGenerator<Uint8Array> {
      yield bytes({ bin: path.join(ROOT, "no-such-claude"), cwd: ROOT, settings: {}, extraArgs: {} });
      // Long enough for a child that would leave too early to have left; the right one is not timed by it.
      await Promise.race([run, Bun.sleep(400)]);
      yield bytes({ id: "late", op: "status" });
      await new Promise(() => {}); // stdin stays open
    }
    run = runClaudeExtSession({ input: input(), write: async (line) => void replies.push(JSON.parse(line) as ExtSessionReply) });
    expect(await run).toBe(1);
    expect(replies).toEqual([{ id: "late", ok: false, code: "no-session", message: expect.stringContaining("no-such-claude") }]);
  }, 60_000);

  t("a claude that exits at once: the same", async () => {
    const c = new ExtChild(dirs(), { probeFail: true }).configure();
    expect(await c.reply(c.ask("capabilities"))).toMatchObject({ ok: false, code: "no-session", message: expect.stringContaining("exited with code 1") });
    expect(await c.proc.exited).toBe(1);
  }, 60_000);

  t("a claude that dies later: the open request is answered and the child leaves with 1, without being asked again", async () => {
    const c = new ExtChild(dirs()).configure();
    await c.call("login-start");
    const wait = c.ask("login-wait");
    await c.call("status"); // the wait was read before this
    expect(await endStarted(c.claudePid())).toMatchObject({ kind: "ended" }); // the stub this test started
    expect(await c.reply(wait)).toMatchObject({ ok: false, code: "no-session" });
    expect(await c.proc.exited).toBe(1);
  }, 60_000);

  t("a claude that never answers and does not leave when its stdin closes is ended", async () => {
    const d = dirs();
    const bin = path.join(d.root, "wedged-claude");
    const pidFile = path.join(d.root, "pid");
    writeFileSync(bin, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 600\n`, { mode: 0o755 });
    const c = new ExtChild(d).configure({ bin });
    const asked = c.ask("status");
    const pid = await waitUntil(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")), 30_000, "the wedged claude");
    expect(pidAlive(pid)).toBe(true);
    c.eof();
    expect(await c.proc.exited).toBe(0);
    expect(pidAlive(pid)).toBe(false);
    expect(await c.reply(asked)).toMatchObject({ ok: false, code: "no-session" });
  }, 60_000);

  t("a claude that does not leave is ended with what it started", async () => {
    const d = dirs();
    const bin = path.join(d.root, "wedged-parent");
    const pidFile = path.join(d.root, "pid");
    const childFile = path.join(d.root, "child");
    // The child's pid is written before the parent's, so both are known once the parent's is there.
    writeFileSync(bin, `#!/bin/sh\nsleep 600 &\necho $! > "${childFile}"\necho $$ > "${pidFile}"\nexec sleep 600\n`, { mode: 0o755 });
    const c = new ExtChild(d).configure({ bin });
    c.ask("status");
    const pid = await waitUntil(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")), 30_000, "the wedged claude");
    const child = Number(readFileSync(childFile, "utf8"));
    // Read while it runs, so the clean-up below ends this process and no other one that took its pid since.
    const childId = await readProcIdRetry(child);
    try {
      expect(pidAlive(child)).toBe(true);
      c.eof();
      expect(await c.proc.exited).toBe(0);
      expect(pidAlive(pid)).toBe(false);
      expect(await waitUntil(() => !pidAlive(child), 10_000, "the child claude left").catch(() => false)).toBe(true);
    } finally {
      if (pidAlive(child)) await endStarted(child, childId); // the script this test wrote started it
    }
  }, 60_000);

  t("the core dies with a request open: the child and its claude go, though nobody reads the answer", async () => {
    const c = new ExtChild(dirs()).configure();
    await c.call("login-start");
    c.ask("login-wait");
    await c.call("status");
    const claude = c.claudePid();
    await c.vanish();
    expect(await c.proc.exited).toBe(0);
    expect(pidAlive(claude)).toBe(false);
  }, 60_000);
});

describe("the source", () => {
  test("it starts claude only through the shared spawn and reads no AGETOR_ variable", () => {
    const code = readFileSync(path.join(import.meta.dir, "claude-ext-session.ts"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(code).toContain("spawnThroughCore(");
    expect(code).not.toMatch(/Bun\.spawn|child_process|process\.env|AGETOR_|\.kill\(/);
    // A claude that stays is ended with its descendants, never by a signal to it alone.
    expect(code).toContain("this.claude.end()");
    expect(code).not.toContain("killOwnChild(");
  });
});
