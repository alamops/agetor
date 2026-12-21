// `agent-host usage`: Claude's plan usage through the SDK (docs/plans/agent-host-claude-sdk.md T12, P12, C7;
// docs/specs/session-survival.md "Usage meters stop using login tokens"). The core never loads the SDK, so it
// starts this as a short child process (`usage/claude-usage.ts`, through `coreSpawn` and `resolveHostCommand`
// with `args: ["usage", ...]`). The child asks the user's own installed `claude` for the data behind `/usage`
// and prints ONE JSON line, `ClaudeUsageOutput`, on stdout. It never reads a login: the `claude` process holds
// its own credentials and nothing here opens them.
//
// What it does not do: send a prompt, create a session (`persistSession: false`), run the user's hooks
// (`disableAllHooks`) or start their MCP servers (`strictMcpConfig`), scan local transcripts (`skipBehaviors`).
//
// The SDK method is experimental (`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`). A release that
// renames or drops it, a `claude` that rejects the request or an account with no plan limits all end the same
// way: `{ok:false, reason}` and exit 0. The core then reads Claude Code's own `.claude.json` cache, and failing
// that shows "unavailable". Never an error toast, and never the token.
//
// Wired by `host/main.ts` (T22): `hostMain(argv)` loads this file and calls `runClaudeUsage(argv.slice(1))` when
// `argv[0] === "usage"`, and exits with its return value. Only that subcommand loads it (and with it the SDK), so
// the SDK is a normal static import here.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import type { ReadableStream as NodeWebReadable } from "node:stream/web";
import { query as sdkQuery, type Query, type SDKUserMessage, type SpawnedProcess, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { QuotaMeter } from "../../shared/types.ts";
import { coreSpawn } from "../core-spawn.ts";
import { parseClaudeUsage } from "../usage/claude-meters.ts";
import { endOwnChild, killOwnChild, readProcIdRetry } from "./process-tree.ts";

/** The whole call takes about 2 s; the budget covers a cold start. The core waits a little longer than this. */
export const CLAUDE_USAGE_TIMEOUT_MS = 20_000;

/** Why a read gave no meters. Fixed codes only: nothing `claude` printed about the account is passed on. */
export type ClaudeUsageFailure =
  /** This SDK has no usage call (it was renamed or removed). */
  | "method-missing"
  /** `claude` answered, but the account has no plan limits (an API key, Bedrock, Vertex). */
  | "no-plan-limits"
  /** The call was rejected, or `claude` did not start or exited. */
  | "failed"
  | "timeout"
  | "bad-arguments";

export type ClaudeUsageOutput =
  | {
      ok: true;
      source: "sdk";
      /** `pro`, `max`, `team`, `enterprise`, or null. */
      planType: string | null;
      /** One entry per plan window, in the order `claude` reported them. */
      windows: QuotaMeter[];
      /** When this process read them. */
      fetchedAtMs: number;
    }
  | { ok: false; source: "sdk"; reason: ClaudeUsageFailure };

export interface ClaudeUsageOptions {
  /** The user's `claude` (`pathToClaudeCodeExecutable`). */
  bin: string;
  /** An empty directory the caller owns: nothing of a project is read, and no session lands in one. */
  cwd?: string;
  /** Default `CLAUDE_USAGE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Default: the SDK's own default, this process's environment (the core starts this process with the account's own env, `CLAUDE_CONFIG_DIR`). */
  env?: Record<string, string | undefined>;
  /** Test seam: where the SDK comes from. Default: the SDK this file imports. */
  loadSdk?: () => Promise<{ query: typeof sdkQuery }>;
}

/** A prompt stream that never yields: the session stays open for control requests until `close()`. */
function idlePrompt(signal: AbortSignal): AsyncIterable<SDKUserMessage> {
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
}

const USAGE_METHOD = "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET";

function fail(reason: ClaudeUsageFailure): ClaudeUsageOutput {
  return { ok: false, source: "sdk", reason };
}

/** What `SDKControlGetUsageResponse` carries that the meter needs, read without trusting its shape. */
function outputFromResponse(response: unknown): ClaudeUsageOutput {
  const r = response && typeof response === "object" ? (response as Record<string, unknown>) : null;
  if (!r || r.rate_limits_available === false || !r.rate_limits) return fail("no-plan-limits");
  const windows = parseClaudeUsage(r.rate_limits);
  if (windows.length === 0) return fail("no-plan-limits");
  const planType = typeof r.subscription_type === "string" && r.subscription_type ? r.subscription_type : null;
  return { ok: true, source: "sdk", planType, windows, fetchedAtMs: Date.now() };
}

/** The process `spawnThroughCore` started, with the way to end it and everything it started. */
export interface OwnSpawnedProcess extends SpawnedProcess {
  /** Ends `claude` and its descendants through the verified path; resolves when that is done. Called twice, it ends once. */
  end(): Promise<void>;
}

export interface SpawnThroughCoreSeams {
  /** Default `endOwnChild`. */
  endChild?: typeof endOwnChild;
}

/**
 * The SDK starts `claude` through this, so it is started like every other child: `coreSpawn`, with its scrubbed
 * environment and the refusal of a real agent CLI under test (S75). The SDK's own spawn has neither.
 *
 * Every way it is stopped (the SDK's abort, its `kill`, `end`) ends `claude` with what it started: a server or a shell
 * it left running would otherwise outlive this short process.
 */
export function spawnThroughCore(o: SpawnOptions, seams: SpawnThroughCoreSeams = {}): OwnSpawnedProcess {
  const proc = coreSpawn([o.command, ...o.args], {
    ...(o.cwd ? { cwd: o.cwd } : {}),
    env: o.env as Record<string, string>,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const events = new EventEmitter();
  let killed = false;
  void proc.exited.then(() => events.emit("exit", proc.exitCode, proc.signalCode ?? null));
  let ending: Promise<void> | null = null;
  const end = (): Promise<void> =>
    (ending ??= (async () => {
      // A `claude` that has exited is reaped, and its pid may be someone else's now: nothing is signalled.
      if (proc.exitCode !== null || proc.signalCode) return;
      // Read now and not at the start: while the child runs its pid is its own.
      const id = await readProcIdRetry(proc.pid);
      if (id === null || id === "lookup-failed") {
        if (proc.exitCode === null) killOwnChild(proc);
        return;
      }
      await (seams.endChild ?? endOwnChild)(proc, id);
    })().catch(() => {
      if (proc.exitCode === null) killOwnChild(proc);
    }));
  o.signal.addEventListener("abort", () => void end(), { once: true });
  const sink = proc.stdin as unknown as { write(d: Uint8Array): number; flush(): number | Promise<number>; end(): number | Promise<number> };
  const stdin = new Writable({
    write(chunk: Buffer, _enc, cb) {
      try {
        sink.write(chunk);
        void Promise.resolve(sink.flush()).catch(() => {});
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
    final(cb) {
      try {
        void Promise.resolve(sink.end()).catch(() => {});
        cb();
      } catch (e) {
        cb(e as Error);
      }
    },
  });
  const stdout = new PassThrough();
  Readable.fromWeb(proc.stdout as unknown as NodeWebReadable).pipe(stdout);
  return {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return proc.exitCode;
    },
    kill() {
      killed = true;
      void end();
      return true;
    },
    end,
    on: ((event: string, listener: (...a: unknown[]) => void) => void events.on(event, listener)) as SpawnedProcess["on"],
    once: ((event: string, listener: (...a: unknown[]) => void) => void events.once(event, listener)) as SpawnedProcess["once"],
    off: ((event: string, listener: (...a: unknown[]) => void) => void events.off(event, listener)) as SpawnedProcess["off"],
  };
}

/**
 * Ask `bin` for the plan usage through the SDK. Resolves, never rejects; the child `claude` is closed before it
 * returns, on every path.
 */
export async function fetchClaudeUsage(opts: ClaudeUsageOptions): Promise<ClaudeUsageOutput> {
  const abort = new AbortController();
  let query: Query | null = null;
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs ?? CLAUDE_USAGE_TIMEOUT_MS);
  let ownCwd: string | null = null;
  try {
    const sdk = await (opts.loadSdk ?? (async () => ({ query: sdkQuery })))();
    let cwd = opts.cwd;
    if (!cwd) {
      ownCwd = mkdtempSync(path.join(tmpdir(), "agetor-usage-"));
      cwd = ownCwd;
    }
    query = sdk.query({
      prompt: idlePrompt(abort.signal),
      options: {
        pathToClaudeCodeExecutable: opts.bin,
        spawnClaudeCodeProcess: spawnThroughCore,
        cwd,
        ...(opts.env ? { env: opts.env as Record<string, string> } : {}),
        abortController: abort,
        persistSession: false,
        settings: { disableAllHooks: true },
        strictMcpConfig: true,
        // The SDK's own default also loads the user's settings: `claude` finds the account's own login and
        // provider env there, exactly as `claude` in a terminal does.
        stderr: () => {},
      },
    });
    const call = (query as unknown as Record<string, unknown>)[USAGE_METHOD];
    if (typeof call !== "function") return fail("method-missing");

    const answer = (call as (o: { skipBehaviors: boolean }) => Promise<unknown>).call(query, { skipBehaviors: true });
    const aborted = new Promise<"aborted">((resolve) => abort.signal.addEventListener("abort", () => resolve("aborted"), { once: true }));
    // A rejection after the race was lost must not surface as an unhandled one.
    answer.catch(() => {});
    const result = await Promise.race([answer, aborted]);
    if (result === "aborted") return fail("timeout");
    return outputFromResponse(result);
  } catch {
    return abort.signal.aborted ? fail("timeout") : fail("failed");
  } finally {
    clearTimeout(timer);
    abort.abort();
    try {
      query?.close();
    } catch {
      /* already closed */
    }
    if (ownCwd) {
      try {
        rmSync(ownCwd, { recursive: true, force: true });
      } catch {
        /* a leftover empty folder in the temp dir */
      }
    }
  }
}

/** `--bin <claude> [--cwd <dir>] [--timeout-ms <n>]`, or null when `--bin` is missing. */
function parseUsageArgs(args: readonly string[]): ClaudeUsageOptions | null {
  let bin: string | undefined;
  let cwd: string | undefined;
  let timeoutMs: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i + 1];
    if (args[i] === "--bin" && value) bin = args[(i += 1)];
    else if (args[i] === "--cwd" && value) cwd = args[(i += 1)];
    else if (args[i] === "--timeout-ms" && value) {
      const n = Number(args[(i += 1)]);
      if (Number.isFinite(n) && n > 0) timeoutMs = n;
    }
  }
  if (!bin) return null;
  return { bin, ...(cwd ? { cwd } : {}), ...(timeoutMs ? { timeoutMs } : {}) };
}

/**
 * The `usage` host subcommand. `args` is what follows the word `usage` on the command line. Prints one JSON line
 * (`ClaudeUsageOutput`) and returns the exit code: always 0 once it has answered, so "no data" is an answer and
 * not a crash. `write` is the output seam (default: stdout).
 */
export async function runClaudeUsage(
  args: readonly string[],
  write: (line: string) => void = (line) => process.stdout.write(line),
): Promise<number> {
  const opts = parseUsageArgs(args);
  const output = opts ? await fetchClaudeUsage(opts) : fail("bad-arguments");
  write(`${JSON.stringify(output)}\n`);
  return 0;
}
