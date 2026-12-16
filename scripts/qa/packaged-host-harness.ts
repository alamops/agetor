// The effectful half of scripts/qa/packaged-host.ts: the evidence folder, the work folder, the environment a stub task runs in,
// the two kinds of core a case drives (a packaged canary app, or a core started from this checkout), the API, the host files,
// screenshots and the local update server. The rules these follow are in packaged-host-lib.ts; the case flows are in
// packaged-host-cases.ts.
//
// Safety, in one place: this file never touches ~/.agetor. A packaged canary uses ~/.agetor-dev (its own default), a source
// core a temp folder. A process is signalled only by a pid this run started (or read from a host's state file, and only after its
// start time matched). Nothing is ever signalled by name or pattern.

import { spawn as nodeSpawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { readCoreCreds, type CoreCreds } from "../../src/bun/core-creds.ts";
import { claudeStubPath, readStubLog } from "../../src/bun/fixtures/claude/index.ts";
import { oneshotStubPath } from "../../src/bun/fixtures/oneshot/index.ts";
import { DEFAULT_HOST_CONFIG } from "../../src/bun/host/host-config.ts";
import { claudeLimits } from "../../src/bun/claude-sdk-options.ts";
import {
  CANARY_API_PORT, CANARY_DATA_DIR_NAME, countAgentLaunches, countMessageReceipts, countNotifierPosts, forceQuitTargets, formatScreenshotLine, mayEndRecorded, sameProcessAlive,
  powershellScreenshotScript, resolveUpdatePath, screenshotPlan, windowsCmdShim, type AppFacts, type Check, type ParsedArgs, type ProcRow,
  type TaskSnapshot, type UpdateFacts, type Verdict, type HostStopClocks, findUpdateJson,
} from "./packaged-host-lib.ts";

export const REPO = path.resolve(import.meta.dir, "..", "..");
export const WIN = process.platform === "win32";
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitUntil<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, ms: number, what: string, pollMs = 100): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(pollMs);
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

// -- evidence --------------------------------------------------------------------------------------------------------------

/** One folder per case run: `result.json`, `summary.txt`, `logs/`, `screenshots/`. */
export class Evidence {
  readonly dir: string;
  readonly logs: string;
  readonly shots: string;
  readonly checks: Check[] = [];
  readonly timings: Record<string, number> = {};
  readonly notes: string[] = [];
  readonly startedAt = Date.now();
  private shotCount = 0;
  private shotUnavailableShown = false;

  constructor(dir: string, private readonly target: ParsedArgs["target"]) {
    this.dir = dir;
    this.logs = path.join(dir, "logs");
    this.shots = path.join(dir, "screenshots");
    mkdirSync(this.logs, { recursive: true });
    mkdirSync(this.shots, { recursive: true });
  }

  note(line: string): void {
    this.notes.push(line);
    console.log(`  ${line}`);
    appendFileSync(path.join(this.logs, "steps.log"), `${new Date().toISOString()} ${line}\n`);
  }

  addChecks(list: readonly Check[]): void {
    for (const c of list) {
      this.checks.push(c);
      console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name} (${c.detail})`);
    }
  }

  async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      this.timings[name] = Date.now() - t0;
    }
  }

  copyIn(src: string, name: string): void {
    try {
      if (existsSync(src)) copyFileSync(src, path.join(this.logs, name));
    } catch (e) {
      this.note(`could not copy ${src}: ${(e as Error).message}`);
    }
  }

  /** The last `bytes` of a file, saved as a log (a daemon.log can be megabytes). */
  tailIn(src: string, name: string, bytes = 256 * 1024): void {
    try {
      if (!existsSync(src)) return;
      const buf = readFileSync(src);
      writeFileSync(path.join(this.logs, name), buf.subarray(Math.max(0, buf.length - bytes)));
    } catch (e) {
      this.note(`could not read ${src}: ${(e as Error).message}`);
    }
  }

  async screenshot(name: string): Promise<void> {
    this.shotCount += 1;
    const file = path.join(this.shots, `${String(this.shotCount).padStart(2, "0")}-${name}.png`);
    const plan = screenshotPlan(process.platform, this.target, {
      screencapture: process.platform === "darwin" && existsSync("/usr/sbin/screencapture"),
      powershell: process.platform === "win32",
    });
    if (plan.tool === null) {
      // Said once per case, in full; the steps log keeps every attempt.
      const line = formatScreenshotLine(plan.reason);
      if (this.shotUnavailableShown) appendFileSync(path.join(this.logs, "steps.log"), `${new Date().toISOString()} ${line} (${name})\n`);
      else this.note(line);
      this.shotUnavailableShown = true;
      return;
    }
    const cmd =
      plan.tool === "screencapture"
        ? ["/usr/sbin/screencapture", "-x", file]
        : ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", powershellScreenshotScript(file)];
    const r = spawnSync(cmd[0]!, cmd.slice(1), { timeout: 30_000, encoding: "utf8" });
    if (r.error || r.status !== 0 || !existsSync(file) || statSync(file).size === 0) {
      const why = r.error?.message ?? (r.stderr?.trim() || `exit ${r.status}`);
      this.note(formatScreenshotLine(`${plan.tool} produced no image (${why}); on macOS the terminal needs Screen Recording permission`));
      rmSync(file, { force: true });
      return;
    }
    this.note(formatScreenshotLine(null, file));
  }

  finish(verdict: Verdict, reason?: string): void {
    const result = {
      verdict,
      reason: reason ?? null,
      startedAt: new Date(this.startedAt).toISOString(),
      durationMs: Date.now() - this.startedAt,
      platform: process.platform,
      target: this.target,
      timings: this.timings,
      checks: this.checks,
      notes: this.notes,
    };
    writeFileSync(path.join(this.dir, "result.json"), JSON.stringify(result, null, 2));
    const lines = [
      `${verdict}${reason ? `: ${reason}` : ""}`,
      ...this.checks.map((c) => `${c.ok ? "ok  " : "FAIL"} ${c.name} (${c.detail})`),
      ...Object.entries(this.timings).map(([k, v]) => `time ${k}: ${v} ms`),
    ];
    writeFileSync(path.join(this.dir, "summary.txt"), `${lines.join("\n")}\n`);
  }
}

// -- the work folder and the stub's environment -----------------------------------------------------------------------------

export interface Workspace {
  root: string;
  claudeConfig: string;
  codexHome: string;
  stubLog: string;
  notifierLog: string;
  oneshotLog: string;
  oneshotState: string;
  claudeBin: string;
  codexBin: string;
  taskDirs: string;
}

export function makeWorkspace(): Workspace {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "aqa-")));
  const claudeConfig = path.join(root, "claude-config");
  const codexHome = path.join(root, "codex-home");
  const bin = path.join(root, "bin");
  const taskDirs = path.join(root, "tasks");
  const oneshotState = path.join(root, "oneshot-state");
  for (const d of [claudeConfig, codexHome, bin, taskDirs, oneshotState]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(claudeConfig, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
  const stubLog = path.join(root, "claude-stub.log");
  const notifierLog = path.join(root, "notifier.log");
  writeFileSync(notifierLog, "");
  let claudeBin = claudeStubPath();
  let codexBin = oneshotStubPath("codex");
  if (WIN) {
    // Windows has no shebangs: the SDK and the one-shot runner start a .cmd that runs the stub with bun.
    claudeBin = path.join(bin, "claude.cmd");
    writeFileSync(claudeBin, windowsCmdShim(process.execPath, claudeStubPath()));
    codexBin = path.join(bin, "codex.cmd");
    writeFileSync(codexBin, windowsCmdShim(process.execPath, oneshotStubPath("codex")));
  } else {
    // A shim, as writeOneshotShim does, so the file name is the CLI's own.
    codexBin = path.join(bin, "codex");
    writeFileSync(codexBin, `#!/bin/sh\nexec '${process.execPath}' '${oneshotStubPath("codex")}' "$@"\n`, { mode: 0o755 });
  }
  return {
    root, claudeConfig, codexHome, stubLog, notifierLog, claudeBin, codexBin, taskDirs, oneshotState,
    oneshotLog: path.join(root, "oneshot.log"),
  };
}

/** Where a notifier stub can count posts: not on Windows, whose notifier is built in. */
export const notifierStubPath = (): string | null => (WIN ? null : path.join(REPO, "e2e", "notification-stub.ts"));

/** The variables every stub task needs, for an app or a core alike. `process.env` supplies PATH and the rest; the master token is passed by the caller. */
export function agentEnv(ws: Workspace, opts: { codex: boolean; notifier: boolean }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("AGETOR_")) env[k] = v;
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = `${path.dirname(process.execPath)}${path.delimiter}${env[pathKey] ?? ""}`; // the stubs run with `bun`
  Object.assign(env, {
    AGETOR_CLAUDE_BIN: ws.claudeBin,
    AGETOR_CLAUDE_ARGS: "",
    CLAUDE_CONFIG_DIR: ws.claudeConfig,
    CODEX_HOME: ws.codexHome,
    CLAUDE_STUB_LOG: ws.stubLog,
    CLAUDE_STUB_STEP_MS: "60",
    AGETOR_HARNESS_AUTO_ENABLE: "0",
  });
  if (opts.codex) {
    env.AGETOR_CODEX_BIN = ws.codexBin;
    env.AGETOR_CODEX_ARGS = "";
    env.ONESHOT_STUB_LOG = ws.oneshotLog;
    env.ONESHOT_STUB_STATE_DIR = ws.oneshotState;
  }
  const notifier = notifierStubPath();
  if (opts.notifier && notifier !== null) {
    env.AGETOR_NOTIFIER_BIN = notifier;
    env.AGETOR_E2E_NOTIFIER_LOG = ws.notifierLog;
  }
  return env;
}

// -- the API -----------------------------------------------------------------------------------------------------------------

export class Api {
  constructor(readonly base: string, public token: string) {}

  async req<T = unknown>(method: string, route: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; json: T }> {
    const res = await fetch(`${this.base}${route}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json: json as T };
  }

  async healthy(timeoutMs = 700): Promise<boolean> {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      return r.ok;
    } catch {
      return false;
    }
  }
}

// -- host files ----------------------------------------------------------------------------------------------------------------

export interface HostRec {
  id: string;
  taskId: string | null;
  hostPid: number;
  hostStart: string;
  agentPid: number | null;
  agentStart: string | null;
}

/** The host state files of a data folder (`hosts/<12 hex>.json`), read without Agetor's own modules so the check does not depend on the code under test. */
export function readHosts(dataDir: string): HostRec[] {
  const dir = path.join(dataDir, "hosts");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: HostRec[] = [];
  for (const n of names.filter((f) => /^[0-9a-f]{12}\.json$/.test(f)).sort()) {
    try {
      const s = JSON.parse(readFileSync(path.join(dir, n), "utf8")) as {
        id?: string; taskId?: string | null; host?: { pid?: number; start?: string }; agent?: { pid?: number; start?: string } | null;
      };
      if (typeof s.id !== "string" || typeof s.host?.pid !== "number") continue;
      out.push({
        id: s.id,
        taskId: typeof s.taskId === "string" ? s.taskId : null,
        hostPid: s.host.pid,
        hostStart: String(s.host.start ?? ""),
        agentPid: typeof s.agent?.pid === "number" ? s.agent.pid : null,
        agentStart: typeof s.agent?.start === "string" ? s.agent.start : null,
      });
    } catch {
      /* a state file being replaced: the next poll sees it */
    }
  }
  return out;
}

export const hostOfTask = (dataDir: string, taskId: string): HostRec | null => readHosts(dataDir).find((h) => h.taskId === taskId) ?? null;

// -- processes ---------------------------------------------------------------------------------------------------------------

type ProcessTableModule = typeof import("../../src/bun/host/process-tree.ts");
let processTree: ProcessTableModule | null = null;
async function tree(): Promise<ProcessTableModule> {
  processTree ??= await import("../../src/bun/host/process-tree.ts");
  return processTree;
}

export async function processList(): Promise<Array<ProcRow & { start: string; cmd: string }> | null> {
  const mod = await tree();
  const list = await mod.systemProcessTable().list();
  return list === "lookup-failed" ? null : list;
}

/**
 * SIGKILL a pid this run recorded, only when the process table shows that pid with the recorded start time right now. No recorded start
 * time (a state file without one), no such process, a failed lookup or a reused pid: nothing is signalled. Returns whether it was signalled.
 */
export async function killRecorded(rec: { pid: number; start: string | null }): Promise<boolean> {
  // No recorded identity: nothing to compare, so no lookup either (on Windows each one is a PowerShell CIM query, about a second).
  if (rec.start === null || rec.start === "") return false;
  const mod = await tree();
  const now = await mod.systemProcessTable().read(rec.pid);
  if (!mayEndRecorded(rec, now)) return false;
  try {
    process.kill(rec.pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
}

/** The start time of a process this run just spawned (a few tries: the table may not list it for a moment). Null when it could not be read. */
export async function readStartOf(pid: number): Promise<string | null> {
  const mod = await tree();
  for (let i = 0; i < 10; i += 1) {
    const row = await mod.systemProcessTable().read(pid);
    if (row !== null && row !== "lookup-failed" && row.start !== "") return row.start;
    await sleep(50);
  }
  return null;
}

export interface RecordedProc {
  role: "host" | "agent";
  pid: number;
  start: string | null;
  taskId: string | null;
}

/** The identity of every host and agent of the given tasks, as their state files say now. Taken BEFORE a step that deletes those files (a stop does), so what was running can still be judged afterwards. */
export function recordHostProcs(dataDir: string, taskIds?: ReadonlySet<string>): RecordedProc[] {
  const out: RecordedProc[] = [];
  for (const h of readHosts(dataDir)) {
    if (taskIds && (h.taskId === null || !taskIds.has(h.taskId))) continue;
    out.push({ role: "host", pid: h.hostPid, start: h.hostStart || null, taskId: h.taskId });
    if (h.agentPid !== null) out.push({ role: "agent", pid: h.agentPid, start: h.agentStart, taskId: h.taskId });
  }
  return out;
}

export function mergeRecorded(a: readonly RecordedProc[], b: readonly RecordedProc[]): RecordedProc[] {
  const seen = new Set<string>();
  const out: RecordedProc[] = [];
  for (const r of [...a, ...b]) {
    const key = `${r.pid}:${r.start ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** Which of the recorded processes still run: the same pid with the same start time (a reused pid is a different process). */
export async function aliveRecorded(recorded: readonly RecordedProc[]): Promise<RecordedProc[]> {
  const list = await processList();
  return recorded.filter((r) => {
    if (list === null) return pidAlive(r.pid);
    const row = list.find((p) => p.pid === r.pid);
    if (row === undefined) return false;
    return r.start === null || sameProcessAlive({ pid: r.pid, start: r.start }, row);
  });
}

// -- cores ----------------------------------------------------------------------------------------------------------------------

export interface InstanceOptions {
  args: ParsedArgs;
  ws: Workspace;
  ev: Evidence;
  /** The app or core can post through the notifier stub (the settling core is one of ours). */
  codex: boolean;
}

/** One core the case drives: a packaged canary app or a headless core of this checkout. */
export abstract class Instance {
  readonly api: Api;
  readonly dataDir: string;
  readonly port: number;
  readonly token = `qa-${crypto.randomUUID()}`;
  protected child: ChildProcess | null = null;
  protected launches = 0;
  /** The pid of the process this run last started (the app's launcher, or the headless core). */
  launcherPid: number | null = null;
  /** The start time of that process, read right after it was spawned: with the pid it is its identity (a pid alone can be reused). */
  launcherStart: string | null = null;

  protected constructor(protected readonly o: InstanceOptions, dataDir: string, port: number) {
    this.dataDir = dataDir;
    this.port = port;
    this.api = new Api(`http://127.0.0.1:${port}`, this.token);
  }

  /** A line in this case's step log. */
  note(message: string): void {
    this.o.ev.note(message);
  }

  abstract readonly kind: "source" | "packaged";
  /** Whether the settling core posts through the notifier stub (so a notification can be counted). A case turns it off when a core it does not control may settle the run. */
  notifierMeasured = true;
  abstract launch(opts?: { takeFromCore?: boolean }): Promise<void>;
  /** The step "Quit, keep tasks running". Resolves once the process that was started is gone. */
  abstract quitKeep(): Promise<void>;
  /** Force Quit: the app (or core) dies with SIGKILL and nothing is flushed. */
  abstract forceQuit(): Promise<void>;
  /** "Stop all tasks and quit". */
  abstract stopAllAndQuit(taskIds: readonly string[]): Promise<void>;

  creds(): CoreCreds | null {
    return readCoreCreds(this.dataDir);
  }

  /** The core serving now, read from its creds file (pid, kind, launchedBy). */
  core(): { pid: number; kind: string; launchedBy: string | null; cliToken: string } | null {
    const c = this.creds();
    return c === null ? null : { pid: c.pid, kind: c.kind, launchedBy: c.launchedBy ?? null, cliToken: c.token };
  }

  /** After a core that does not know our master token took over (an update, a background core), reads go with the CLI token from the creds file. */
  useCliToken(): void {
    const c = this.creds();
    if (c) this.api.token = c.token;
  }

  useMasterToken(): void {
    this.api.token = this.token;
  }

  protected logFd(name: string): number {
    return openSync(path.join(this.o.ev.logs, name), "a");
  }

  /**
   * `takeFromCore`: another core (the background one) already answers on the port; the app is expected to take it over, so a 401 (that
   * core does not know our token) is "not yet", not a refusal.
   */
  protected async waitReady(label: string, timeoutMs = 180_000, takeFromCore = false): Promise<void> {
    if (!takeFromCore) {
      await waitUntil(async () => {
        if (this.child && this.child.exitCode !== null) throw new Error(`${label} exited early (code ${this.child.exitCode}, signal ${this.child.signalCode})`);
        return this.api.healthy();
      }, timeoutMs, `${label} to answer /health on ${this.api.base}`, 250);
    }
    // `GET /tasks` waits for the boot gate: a 200 means reconcile ran. 401 means the core did not take our token.
    const res = await waitUntil(async () => {
      if (this.child && this.child.exitCode !== null) throw new Error(`${label} exited early (code ${this.child.exitCode}, signal ${this.child.signalCode})`);
      try {
        const r = await this.api.req("GET", "/tasks", undefined, 120_000);
        if (r.status === 503) return null;
        if (takeFromCore && r.status === 401) return null;
        return r;
      } catch {
        return null;
      }
    }, timeoutMs, takeFromCore ? `${label} to take ${this.api.base} over from the running core` : `${label} to finish booting`, 250);
    if (res.status === 401) throw new Error(`${label} refused AGETOR_API_TOKEN (401): a core that is not ours answers on ${this.api.base}`);
    if (res.status !== 200) throw new Error(`GET /tasks after boot answered ${res.status}`);
  }

  async waitGone(ms: number, what: string): Promise<void> {
    const pid = this.launcherPid;
    if (pid === null) return;
    await waitUntil(() => !pidAlive(pid), ms, `${what} (pid ${pid}) to exit`, 100);
  }

  async portFree(ms = 30_000): Promise<void> {
    await waitUntil(async () => !(await this.api.healthy(400)), ms, `port ${this.port} to be free`, 100);
  }

  /** End what this run started, whatever state a failed case left it in. Never signals a process this run did not start. */
  async dispose(): Promise<void> {
    // The handle of a child this run spawned: Node signals nothing once the child has exited, so a reused pid is never hit.
    const c = this.child;
    if (c && c.exitCode === null && c.signalCode === null) {
      try {
        c.kill("SIGKILL");
      } catch {
        /* gone */
      }
    }
  }
}

const HOST_CLOCKS = {
  AGETOR_E2E_HARNESS_SEAMS: "1", // lets the host take its short clocks from the environment (kill.it.test.ts does the same)
  AGETOR_HOST_STATE_CHECK_MS: "600000",
  AGETOR_HOST_TERM_WAIT_MS: "500",
  AGETOR_HOST_PIPE_DRAIN_MS: "500",
  AGETOR_HOST_EXIT_FLUSH_MS: "500",
};

/** The clocks a host's `stop` runs on: a source core hands {@link HOST_CLOCKS} to its hosts, a packaged app's hosts run on the defaults. */
export function hostStopClocks(kind: "source" | "packaged"): HostStopClocks {
  const pick = (name: keyof typeof HOST_CLOCKS | null, fallback: number): number => {
    const raw = kind === "source" && name !== null ? (HOST_CLOCKS as Record<string, string>)[name] : undefined;
    return raw !== undefined && /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
  };
  return {
    stopCallDeadlineMs: claudeLimits.stopCallDeadlineMs,
    interruptSettleMs: claudeLimits.interruptSettleMs,
    stdinCloseGraceMs: pick(null, DEFAULT_HOST_CONFIG.stdinCloseGraceMs),
    termWaitMs: pick("AGETOR_HOST_TERM_WAIT_MS", DEFAULT_HOST_CONFIG.termWaitMs),
    pipeDrainMs: pick("AGETOR_HOST_PIPE_DRAIN_MS", DEFAULT_HOST_CONFIG.pipeDrainMs),
    exitFlushMs: pick("AGETOR_HOST_EXIT_FLUSH_MS", DEFAULT_HOST_CONFIG.exitFlushMs),
  };
}

/** A core started from this checkout (`bun src/bun/headless.ts`), a temp data folder, a free port. Emulates the app: no window, no launchd, no update. */
export class SourceInstance extends Instance {
  readonly kind = "source" as const;

  static async create(o: InstanceOptions): Promise<SourceInstance> {
    const dataDir = o.args.dataDir ?? path.join(o.ws.root, "data");
    mkdirSync(dataDir, { recursive: true });
    const port = o.args.port ?? (await freePort());
    return new SourceInstance(o, dataDir, port);
  }

  private env(): Record<string, string> {
    const env = agentEnv(this.o.ws, { codex: this.o.codex, notifier: true });
    const home = path.join(this.o.ws.root, "home");
    mkdirSync(home, { recursive: true });
    return {
      ...env,
      ...HOST_CLOCKS,
      HOME: home,
      USERPROFILE: home,
      AGETOR_DATA_DIR: this.dataDir,
      AGETOR_API_PORT: String(this.port),
      AGETOR_API_TOKEN: this.token,
      AGETOR_DAEMON_IDLE_MS: "0",
      AGETOR_HEADLESS_NOTIFICATIONS: "1",
    };
  }

  async launch(): Promise<void> {
    if (await this.api.healthy()) throw new Error(`something already answers on ${this.api.base}`);
    this.launches += 1;
    const fd = this.logFd("core.log");
    const child = nodeSpawn("bun", ["src/bun/headless.ts"], { cwd: REPO, env: this.env(), stdio: ["ignore", fd, fd] });
    closeSync(fd);
    this.child = child;
    this.launcherPid = child.pid ?? null;
    this.launcherStart = child.pid === undefined ? null : await readStartOf(child.pid);
    this.useMasterToken();
    this.o.ev.note(`started core #${this.launches} (pid ${child.pid}) on ${this.api.base}, data ${this.dataDir}`);
    await this.waitReady("the core", 90_000);
  }

  async quitKeep(): Promise<void> {
    await this.api.req("POST", "/daemon/shutdown", { mode: "stop" }, 5_000).catch(() => undefined);
    await this.waitGone(20_000, "the core after /daemon/shutdown");
    await this.portFree();
  }

  async forceQuit(): Promise<void> {
    const c = this.child;
    if (c && c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); // the handle of our own child: nothing is signalled after it exited
    await this.waitGone(10_000, "the killed core");
    await this.portFree();
  }

  /**
   * `POST /app/force-quit` does not exist on a headless core (the quit dialog is the app's). Its "Stop all and quit" is
   * `agetor daemon stop --stop-tasks`: `POST /daemon/shutdown {mode:"stop", stopTasks:true}`, which runs the same `stopAllOnQuit` as
   * the app's dialog (every live run stopped, `stop` sent to every host of the data folder, a host that does not answer ended by
   * force, verified) before the core exits. Cancelling each run and then quitting with "keep" is NOT the same step: a cancelled Claude
   * turn leaves its host idle, and a quit that keeps tasks leaves idle hosts running (docs/architecture/agent-host.md, lifecycle
   * matrix), so that emulation would report the hosts it chose to keep as left behind. The core must say it took `stopTasks`.
   */
  async stopAllAndQuit(_taskIds: readonly string[]): Promise<void> {
    const r = await this.api.req<{ ok?: boolean; stopTasks?: boolean }>("POST", "/daemon/shutdown", { mode: "stop", stopTasks: true }, 10_000);
    if (r.status !== 200) throw new Error(`POST /daemon/shutdown {stopTasks} answered ${r.status}`);
    if (r.json?.stopTasks !== true) throw new Error(`POST /daemon/shutdown did not take stopTasks: ${JSON.stringify(r.json)}`);
    await this.waitGone(60_000, "the core after Stop all and quit");
    await this.portFree();
  }
}

/** A packaged canary app, started from its launcher with the stub's environment and a master token we chose. */
export class AppInstance extends Instance {
  readonly kind = "packaged" as const;
  /** The folder the app runs from (a copy for K9, which replaces it). */
  executable: string;

  static async create(o: InstanceOptions, executable: string): Promise<AppInstance> {
    const dataDir = o.args.dataDir ?? path.join(homedir(), CANARY_DATA_DIR_NAME);
    const port = o.args.port ?? CANARY_API_PORT;
    return new AppInstance(o, dataDir, port, executable);
  }

  private constructor(o: InstanceOptions, dataDir: string, port: number, executable: string) {
    super(o, dataDir, port);
    this.executable = executable;
    this.notifierMeasured = notifierStubPath() !== null;
  }

  private env(): Record<string, string> {
    const env = agentEnv(this.o.ws, { codex: this.o.codex, notifier: true });
    const out: Record<string, string> = { ...env, AGETOR_API_TOKEN: this.token };
    // Only when the caller chose them: a canary app defaults to ~/.agetor-dev and 4318 by itself (src/bun/channel-defaults.ts).
    if (this.o.args.dataDir !== null) out.AGETOR_DATA_DIR = this.dataDir;
    if (this.o.args.port !== null) out.AGETOR_API_PORT = String(this.port);
    return out;
  }

  async launch(opts: { takeFromCore?: boolean } = {}): Promise<void> {
    const takeFromCore = opts.takeFromCore === true;
    if (!takeFromCore && (await this.api.healthy())) throw new Error(`something already answers on ${this.api.base}: a canary app or core is open`);
    this.launches += 1;
    const fd = this.logFd("app.log");
    const child = nodeSpawn(this.executable, [], { cwd: path.dirname(this.executable), env: this.env(), stdio: ["ignore", fd, fd], detached: true });
    closeSync(fd);
    child.unref();
    this.child = child;
    this.launcherPid = child.pid ?? null;
    this.launcherStart = child.pid === undefined ? null : await readStartOf(child.pid);
    this.useMasterToken();
    this.o.ev.note(`started the app #${this.launches} (launcher pid ${child.pid}) on ${this.api.base}`);
    await this.waitReady("the app", 240_000, takeFromCore);
  }

  async quitKeep(): Promise<void> {
    const r = await this.api.req("POST", "/app/force-quit", { completely: false, tasks: "keep" }, 10_000);
    if (r.status !== 200) throw new Error(`POST /app/force-quit answered ${r.status}`);
    await this.waitGone(90_000, "the app after Quit");
    await this.portFreeOrTakenByBackground();
  }

  /** With background mode on, the login item's core takes the port within seconds: that is not "still open". */
  private async portFreeOrTakenByBackground(): Promise<void> {
    await waitUntil(async () => {
      if (!(await this.api.healthy(400))) return true;
      const c = this.creds();
      return c !== null && c.launchedBy === "login-item";
    }, 60_000, `the app to release port ${this.port}`, 200);
  }

  async forceQuit(): Promise<void> {
    const pid = this.launcherPid;
    if (pid === null) return;
    const list = await processList();
    if (list === null) throw new Error("could not read the process table to find what Force Quit must end");
    const protectedPids = new Set<number>();
    for (const h of readHosts(this.dataDir)) {
      protectedPids.add(h.hostPid);
      if (h.agentPid !== null) protectedPids.add(h.agentPid);
    }
    const targets = forceQuitTargets({ pid, start: this.launcherStart }, list, protectedPids);
    if (targets.length === 0) {
      // The launcher is not there any more (or is not the process this run spawned): nothing is signalled.
      this.o.ev.note(`Force Quit: launcher ${pid} (start ${this.launcherStart ?? "not recorded"}) is not in the process table with that identity; nothing to end`);
    } else {
      this.o.ev.note(`Force Quit: SIGKILL ${targets.length} process(es) of launcher ${pid}'s tree (hosts and agents left alone), each checked against its start time first`);
      for (const t of targets) await killRecorded({ pid: t.pid, start: t.start });
    }
    await this.waitGone(15_000, "the force-quit app");
    await this.portFreeOrTakenByBackground();
  }

  async stopAllAndQuit(_taskIds: readonly string[]): Promise<void> {
    const r = await this.api.req("POST", "/app/force-quit", { completely: false, tasks: "stop" }, 10_000);
    if (r.status !== 200) throw new Error(`POST /app/force-quit answered ${r.status}`);
    await this.waitGone(120_000, "the app after Stop all and quit");
  }

  override async dispose(): Promise<void> {
    // Quit what is still ours, gracefully first; the launcher pid is the one we started.
    if (this.launcherPid !== null && pidAlive(this.launcherPid)) {
      await this.api.req("POST", "/app/force-quit", { completely: true, tasks: "keep" }, 5_000).catch(() => undefined);
      await waitUntil(() => !pidAlive(this.launcherPid!), 30_000, "the app to quit", 200).catch(async () => {
        await this.forceQuit().catch(() => undefined);
      });
    }
    await super.dispose();
  }
}

export async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port as number;
  await s.stop(true);
  return port;
}

// -- tasks ------------------------------------------------------------------------------------------------------------------------

export interface TaskHandle {
  id: string;
  /** The unique text of the prompt: how a stub log line is tied to this task. */
  token: string;
  kind: "claude-code" | "codex";
}

export async function createStubTask(inst: Instance, ws: Workspace, o: { title: string; marker: string; kind: "claude-code" | "codex" }): Promise<TaskHandle> {
  const token = `qa${crypto.randomUUID().slice(0, 8)}`;
  const workdir = mkdtempSync(path.join(ws.taskDirs, "w-"));
  const body =
    o.kind === "claude-code"
      ? { title: o.title, prompt: `${token} ${o.marker}`, agent: "claude-code", workdir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" }
      : { title: o.title, prompt: `${token} ${o.marker}`, agent: "codex", workdir, isolation: "none" };
  const created = await inst.api.req<{ id: string }>("POST", "/tasks", body);
  if (created.status !== 200) throw new Error(`POST /tasks answered ${created.status}: ${JSON.stringify(created.json)}`);
  const id = created.json.id;
  const started = await inst.api.req("POST", `/tasks/${id}/start`);
  if (started.status !== 200) throw new Error(`POST /tasks/${id}/start answered ${started.status}: ${JSON.stringify(started.json)}`);
  return { id, token, kind: o.kind };
}

/**
 * Claude on an agent host asks once per folder before it starts there (docs/plans/agent-host-claude-sdk.md 7.3): a pending card with a
 * "Trust" row. The QA workspace is a folder this run made itself, so the card is answered "Trust" (the only row ever chosen; "Don't trust" is never sent).
 * Returns the id of a card it answered, or null when none was waiting.
 */
export async function answerTrustCard(inst: Instance, taskId: string, answered: Set<string>): Promise<string | null> {
  const r = await inst.api.req<Array<{ id?: unknown; choices?: unknown }>>("GET", `/tasks/${taskId}/interactions/pending`);
  if (r.status !== 200 || !Array.isArray(r.json)) return null;
  for (const card of r.json) {
    if (typeof card.id !== "string" || answered.has(card.id) || !Array.isArray(card.choices)) continue;
    const trust = (card.choices as Array<{ key?: unknown; label?: unknown }>).find((c) => c.label === "Trust" && typeof c.key === "string");
    if (trust === undefined) continue;
    const res = await inst.api.req("POST", `/tmux-prompts/${card.id}/answer`, { key: trust.key });
    if (res.status === 200) {
      answered.add(card.id);
      return card.id;
    }
  }
  return null;
}

/** The task's host with its agent running, once both are on disk. Answers the folder-trust card of the task's run if one comes up while waiting. */
export async function untilHost(inst: Instance, task: TaskHandle, ms = 120_000): Promise<HostRec> {
  const answered = new Set<string>();
  return waitUntil(async () => {
    const h = hostOfTask(inst.dataDir, task.id);
    if (h !== null && h.agentPid !== null) return h;
    if (task.kind === "claude-code") {
      const card = await answerTrustCard(inst, task.id, answered);
      if (card !== null) inst.note(`answered the folder-trust card ${card} of task ${task.id} with Trust`);
    }
    return null;
  }, ms, `the host of task ${task.id} with its agent`, 150);
}

interface RunRow {
  id: string;
  status: string;
}

export async function snapshotTask(inst: Instance, ws: Workspace, task: TaskHandle): Promise<TaskSnapshot> {
  const runsRes = await inst.api.req<RunRow[]>("GET", `/tasks/${task.id}/runs`);
  const runs = Array.isArray(runsRes.json) ? runsRes.json.map((r) => ({ id: r.id, status: r.status })) : [];
  const events = await inst.api.req<{ events: Array<{ stream: string; data: string }> }>("GET", `/tasks/${task.id}/events/page?beforeId=${Number.MAX_SAFE_INTEGER}&limit=2000`);
  const exitEvents = (events.json?.events ?? []).filter((e) => e.stream === "status" && e.data.startsWith("exit:")).length;
  const host = hostOfTask(inst.dataDir, task.id);
  const stub = task.kind === "claude-code" ? readStubLog(ws.stubLog) : [];
  return {
    taskId: task.id,
    runs,
    hostId: host?.id ?? null,
    hostPid: host?.hostPid ?? null,
    agentPid: host?.agentPid ?? null,
    hostAlive: host !== null && pidAlive(host.hostPid),
    agentAlive: host !== null && host.agentPid !== null && pidAlive(host.agentPid),
    exitEvents,
    agentLaunches: countAgentLaunches(stub as never),
    messageReceipts: task.kind === "claude-code" ? countMessageReceipts(stub as never, task.token) : null,
    notifications: inst.notifierMeasured ? countNotifierPosts(readFileSync(ws.notifierLog, "utf8"), task.id) : null,
  };
}

/** Liveness of the host and agent only: what is true while no core is attached (no API to ask). */
export function closedSnapshot(inst: Instance, task: TaskHandle): { hostAlive: boolean; agentAlive: boolean; hostPid: number | null; agentPid: number | null } {
  const h = hostOfTask(inst.dataDir, task.id);
  return {
    hostPid: h?.hostPid ?? null,
    agentPid: h?.agentPid ?? null,
    hostAlive: h !== null && pidAlive(h.hostPid),
    agentAlive: h !== null && h.agentPid !== null && pidAlive(h.agentPid),
  };
}

export async function untilSettled(inst: Instance, task: TaskHandle, ms: number): Promise<void> {
  await waitUntil(async () => {
    const runs = (await inst.api.req<RunRow[]>("GET", `/tasks/${task.id}/runs`)).json;
    return Array.isArray(runs) && runs.length > 0 && runs.every((r) => r.status !== "running");
  }, ms, `task ${task.id} to settle`, 500);
}

/** Delete the tasks (that stops their hosts) and wait for the recorded processes to go; anything still alive is ended by its recorded identity and reported. */
export async function cleanupTasks(inst: Instance, tasks: readonly TaskHandle[], recorded: readonly RecordedProc[], ev: Evidence): Promise<Array<{ role: "host" | "agent"; pid: number }>> {
  if (await inst.api.healthy()) {
    for (const t of tasks) await inst.api.req("DELETE", `/tasks/${t.id}`, undefined, 30_000).catch((e) => ev.note(`DELETE /tasks/${t.id} failed: ${(e as Error).message}`));
  } else {
    ev.note("cleanup: no core answers, so the tasks cannot be deleted through the API; their recorded processes are ended directly");
  }
  const fresh = recordHostProcs(inst.dataDir, new Set(tasks.map((t) => t.id)));
  const all = mergeRecorded(recorded, fresh);
  await sleep(1_500);
  let left = await aliveRecorded(all);
  const end = Date.now() + 20_000;
  while (left.length > 0 && Date.now() < end) {
    await sleep(250);
    left = await aliveRecorded(all);
  }
  for (const l of left) {
    ev.note(`cleanup: ${l.role} pid ${l.pid} outlived its deleted task; ending it by its recorded identity`);
    await killRecorded(l);
  }
  return left.map((l) => ({ role: l.role, pid: l.pid }));
}

// -- facts about the app and the update folder --------------------------------------------------------------------------------

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readAppFacts(app: string | null, platform: NodeJS.Platform): AppFacts | null {
  if (app === null) return null;
  if (!existsSync(app)) return { exists: false, channel: null, baseUrl: null, hash: null, executable: null, inApplications: false, signed: null };
  if (platform === "win32" && app.toLowerCase().endsWith(".zip")) {
    const m = /^([a-z]+)-win-/i.exec(path.basename(app));
    return { exists: true, channel: m ? m[1]!.toLowerCase() : null, baseUrl: null, hash: null, executable: null, inApplications: false, signed: null, pendingInstall: true };
  }
  if (platform === "darwin") {
    const version = readJson(path.join(app, "Contents", "Resources", "version.json"));
    const launcher = path.join(app, "Contents", "MacOS", "launcher");
    const real = (() => {
      try {
        return realpathSync(app);
      } catch {
        return app;
      }
    })();
    const inApplications = real.startsWith("/Applications/") || real.startsWith(`${realpathSync(homedir())}/Applications/`);
    const sign = spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { encoding: "utf8", timeout: 60_000 });
    return {
      exists: true,
      channel: typeof version?.channel === "string" ? version.channel : null,
      baseUrl: typeof version?.baseUrl === "string" ? version.baseUrl : null,
      hash: typeof version?.hash === "string" ? version.hash : null,
      executable: existsSync(launcher) ? launcher : null,
      inApplications,
      signed: sign.error ? null : sign.status === 0,
    };
  }
  // Windows, an installed app: <app>\bin\launcher.exe with <app>\Resources\version.json (src/bun/channel-defaults.ts reads ../Resources from bin\bun.exe).
  const launcher = app.toLowerCase().endsWith(".exe") ? app : path.join(app, "bin", "launcher.exe");
  const version = readJson(path.join(path.dirname(launcher), "..", "Resources", "version.json"));
  return {
    exists: true,
    channel: typeof version?.channel === "string" ? version.channel : null,
    baseUrl: typeof version?.baseUrl === "string" ? version.baseUrl : null,
    hash: typeof version?.hash === "string" ? version.hash : null,
    executable: existsSync(launcher) ? launcher : null,
    inApplications: false,
    signed: null,
  };
}

export function readUpdateFacts(dir: string | null): UpdateFacts | null {
  if (dir === null) return null;
  if (!existsSync(dir)) return { exists: false, hash: null };
  const json = findUpdateJson(readdirSync(dir));
  const hash = json ? readJson(path.join(dir, json))?.hash : null;
  return { exists: true, hash: typeof hash === "string" && hash !== "" ? hash : null };
}

/** The hash a bundle on disk reports now (after an update): the app folder's own version.json. */
export function installedHash(app: string, platform: NodeJS.Platform): string | null {
  const file = platform === "win32" ? path.join(path.dirname(app), "..", "Resources", "version.json") : path.join(app, "Contents", "Resources", "version.json");
  const h = readJson(file)?.hash;
  return typeof h === "string" ? h : null;
}

export const toolOnPath = (name: string): boolean => {
  const r = spawnSync(WIN ? "where" : "which", [name], { encoding: "utf8" });
  return r.status === 0;
};

// -- the local update server --------------------------------------------------------------------------------------------------

export interface UpdateServer {
  requests: string[];
  stop(): Promise<void>;
}

/** Serves the update folder (flat files only) on 127.0.0.1. Never anything outside the folder, never a non-GET. */
export function startUpdateServer(dir: string, port: number): UpdateServer {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}`);
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      const file = resolveUpdatePath(dir, url.pathname);
      if (file === null || !existsSync(file) || !statSync(file).isFile()) return new Response("not found", { status: 404 });
      return new Response(Bun.file(file));
    },
  });
  return { requests, stop: async () => void (await server.stop(true)) };
}

/** Copy a directory tree preserving everything a signed bundle needs (`ditto` on macOS, `cp -R` elsewhere). */
export function copyApp(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(path.dirname(dest), { recursive: true });
  const r = process.platform === "darwin" ? spawnSync("/usr/bin/ditto", [src, dest]) : spawnSync(WIN ? "robocopy" : "cp", WIN ? [src, dest, "/E", "/NFL", "/NDL", "/NJH", "/NJS"] : ["-R", src, dest]);
  const okStatus = WIN ? (r.status ?? 99) < 8 : r.status === 0; // robocopy: 0-7 are successes
  if (!okStatus) throw new Error(`copying ${src} to ${dest} failed: ${r.stderr?.toString() ?? r.error?.message ?? r.status}`);
}
