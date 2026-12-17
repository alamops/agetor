/**
 * Runs one `claude mcp …`, `claude plugin …` or similar subcommand for an account (docs/plans/claude-mcp-plugins-parity.md
 * §3.9): the only place of the Claude extensions manager that does. A definition or option value goes in on stdin and a client
 * secret in the environment, never in `args`, which every program on the machine can read. What `claude` printed is never
 * logged; only `message`, scrubbed, is for showing.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import type { Harness, Task } from "../../shared/types.ts";
import { scrubSecrets } from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { extProbeCwd } from "../discovery/probe-cwd.ts";
import { claudeConfigDirEnvFor } from "../harness-config-root.ts";
import { endOwnChild, killOwnChild, readProcIdRetry } from "../host/process-tree.ts";
import { ExtError, type ClaudeCli, type CliFolders } from "./types.ts";

/** A request the user made and waits for; a plugin install can clone a repository. */
const RUN_TIMEOUT_MS = 120_000;
/** The plugin catalog with everything available is a few MB. What comes after the cap is read and dropped. */
const STDOUT_CAP_BYTES = 32 * 1024 * 1024;
const STDERR_CAP_BYTES = 64 * 1024;
/** How long the output of a `claude` that has exited is waited for: something it left running can hold the pipe open. */
const DRAIN_MS = 2_000;
/** How long the delete or archive of a task waits for a command in its folder, and for one that puts an entry back after that. `claude mcp …` takes a second or two. */
const FOLDER_WAIT_MS = 10_000;
const MESSAGE_MAX_CHARS = 2_000;
const TEXT_MAX_CHARS = 64 * 1024;

export interface ClaudeCliDeps {
  /** `agents.ts`, which imports this folder: handed in, or loaded when a command runs. */
  harnessEnv?: (harness: Harness) => Record<string, string>;
  resolveBin?: (harness: Harness) => string;
  endChild?: typeof endOwnChild;
  timeoutMs?: number;
  drainMs?: number;
  stdoutCapBytes?: number;
  folderWaitMs?: number;
  /** Where the tasks' worktrees are; by default the data folder's. */
  worktreesDir?: string;
}

/** A folder commands run in, kept while there is work in it or it is being closed. */
interface Folder {
  /** The work of `during` and the commands under way. */
  work: Set<Promise<unknown>>;
  /** The `closeFolder` calls whose `until` is open. */
  closings: number;
  /** Aborted when the wait is over: it ends the commands, and nothing follows them. */
  stop: AbortController;
}

interface Collected {
  text(): string;
  overflow(): boolean;
  done: Promise<void>;
  cancel(): void;
}

/** Reads a pipe to its end, keeping the first `cap` bytes: a child never blocks on a full pipe, and a flood costs no memory. */
function collect(stream: ReadableStream<Uint8Array>, cap: number): Collected {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let overflow = false;
  const done = (async () => {
    try {
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) return;
        const part = value.subarray(0, cap - kept);
        if (part.length < value.length) overflow = true;
        if (part.length > 0) chunks.push(part);
        kept += part.length;
      }
    } catch {
      // Cancelled, or the pipe of a killed child: what arrived is the answer.
    }
  })();
  return {
    text: () => Buffer.concat(chunks).toString("utf8"),
    overflow: () => overflow,
    done,
    cancel: () => void reader.cancel().catch(() => {}),
  };
}

/** True when `work` finished within `ms`. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Claude's JSON answer: the whole output, else its last line that is one (a notice can stand above it). */
function parseAnswer(stdout: string): unknown {
  const text = stdout.trim();
  const parse = (s: string): unknown => {
    if (!/^[{[]/.test(s)) return undefined;
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const whole = parse(text);
  if (whole !== undefined) return whole;
  for (const line of text.split("\n").reverse()) {
    const json = parse(line.trim());
    if (json !== undefined) return json;
  }
  return undefined;
}

/** The scope a command works on: `--scope x`, `--scope=x` or `-s x`. `mcp add…` without one means `local`, and with `--web` the claude.ai account. */
function scopeOf(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--scope" || arg === "-s") return args[i + 1];
    if (arg.startsWith("--scope=")) return arg.slice("--scope=".length);
    if (arg === "--web") return undefined;
  }
  return args[0] === "mcp" && args[1]?.startsWith("add") ? "local" : undefined;
}

const needsTaskFolder = (scope: string | undefined): boolean => scope === "local" || scope === "project";

/**
 * The folder a command runs in: the task's own for the scopes that belong to a repository (`local`, `project`), and only when
 * the task is trusted; otherwise the neutral folder. A failed trust check counts as not trusted. `run` refuses a command of
 * those two scopes in the neutral folder, so one for an untrusted task ends as `ext-not-trusted`.
 */
export async function cliFolderFor(a: {
  scope: string | undefined;
  task: Task | null;
  /** The task's working folder; null before it has one. */
  cwd: string | null;
  isTrusted: (task: Task) => Promise<boolean>;
}): Promise<string> {
  if (!needsTaskFolder(a.scope) || a.task === null || a.cwd === null) return extProbeCwd();
  return (await a.isTrusted(a.task).catch(() => false)) ? a.cwd : extProbeCwd();
}

/**
 * The environment of a `claude` command. No inherited `CLAUDE*` variable reaches it: one of them
 * (`CLAUDE_CODE_CHILD_SESSION`, when Agetor was started from a Claude session) makes `claude` refuse a definition on stdin
 * (F30). What the account sets stays, and so does the config folder every other Claude of this account gets.
 */
function cliEnv(harness: Harness, own: Record<string, string>, extra: Record<string, string> | undefined): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("CLAUDE")) env[key] = undefined;
  return childEnv({ ...env, ...own, ...extra, CLAUDE_CONFIG_DIR: claudeConfigDirEnvFor(harness) ?? undefined });
}

export function makeClaudeCli(deps: ClaudeCliDeps = {}): ClaudeCli & CliFolders {
  const timeoutMs = deps.timeoutMs ?? RUN_TIMEOUT_MS;
  const endChild = deps.endChild ?? endOwnChild;
  const folderWaitMs = deps.folderWaitMs ?? FOLDER_WAIT_MS;
  const folders = new Map<string, Folder>();

  const closing = (): ExtError => new ExtError("ext-no-session", "This task is being closed.");

  /** Git names a worktree by its real path, and the task's row by the data folder as it was given: the two must be one folder here. */
  function keyOf(folder: string): string {
    const given = deps.worktreesDir ?? path.join(dataDir, "worktrees");
    if (!folder.startsWith(given + path.sep)) return folder;
    try {
      // Agetor's own folder: no file inside a task's is asked for.
      return realpathSync(given) + folder.slice(given.length);
    } catch {
      return folder;
    }
  }
  function folderOf(key: string): Folder {
    let at = folders.get(key);
    if (!at) folders.set(key, (at = { work: new Set(), closings: 0, stop: new AbortController() }));
    return at;
  }
  function dropUnused(key: string, at: Folder): void {
    if (at.closings === 0 && at.work.size === 0 && folders.get(key) === at) folders.delete(key);
  }

  /** `follows`: the work may be the next step of something that is under way, which a closing waits for as a whole. An ended folder starts no more commands (`runIn`). */
  async function tracked<T>(folder: string, follows: boolean, work: (stop: AbortSignal) => Promise<T>): Promise<T> {
    const key = keyOf(folder);
    const at = folderOf(key);
    if ((at.stop.signal.aborted || at.closings > 0) && !(follows && at.work.size > 0)) throw closing();
    const run = work(at.stop.signal);
    at.work.add(run);
    try {
      return await run;
    } finally {
      at.work.delete(run);
      dropUnused(key, at);
    }
  }

  const cli: ClaudeCli & CliFolders = {
    async during(folder, work) {
      return folder === undefined || folder === extProbeCwd() ? await work() : await tracked(folder, false, work);
    },

    async closeFolder(folder, until) {
      const key = keyOf(folder);
      const at = folderOf(key);
      at.closings += 1;
      const settled = (): void => {
        at.closings -= 1;
        // An archived task can be restored: the folder starts anew once nothing of before is left.
        dropUnused(key, at);
      };
      void until.then(settled, settled);
      const done = (async () => {
        while (at.work.size > 0) await Promise.allSettled(at.work);
      })();
      if (await within(done, folderWaitMs)) return;
      at.stop.abort();
      await done;
    },

    async run(harness, a) {
      const neutral = extProbeCwd();
      const cwd = a.cwd ?? neutral;
      if (cwd !== neutral) return await tracked(cwd, true, (stop) => runIn(harness, a, cwd, stop));
      // There it would be stored for a folder that is nobody's repository, and read by every other child that runs in it.
      if (needsTaskFolder(scopeOf(a.args))) {
        throw new ExtError("ext-not-trusted", "Start this task and trust its folder first: this change belongs to its repository.");
      }
      return await runIn(harness, a, cwd, null);
    },
  };
  return cli;

  async function runIn(harness: Harness, a: Parameters<ClaudeCli["run"]>[1], cwd: string, stop: AbortSignal | null): ReturnType<ClaudeCli["run"]> {
    const scrub = (text: string): string => scrubSecrets(text, a.secrets ?? []);
    // Before and after: a secret can hold a character that is stripped, and an escape sequence can stand inside one.
    // Cut first, to far more than is kept: scrubbing megabytes would hold up the core, and a secret cut in half is beyond `max`.
    const show = (text: string, max = MESSAGE_MAX_CHARS): string => cutTo(scrub(stripControls(scrub(cutTo(text, 2 * TEXT_MAX_CHARS)), true)).trim(), max);

    const agents = deps.harnessEnv && deps.resolveBin ? null : await import("../agents.ts");
    const harnessEnv = deps.harnessEnv ?? agents!.harnessEnv;
    const resolveBin = deps.resolveBin ?? agents!.resolveBin;

    if (stop?.aborted && !a.restores) throw closing();
    let proc: ReturnType<typeof coreSpawn>;
    try {
      proc = coreSpawn([resolveBin(harness), ...a.args], {
        cwd,
        env: cliEnv(harness, harnessEnv(harness), a.env),
        stdin: a.stdin === undefined ? "ignore" : new TextEncoder().encode(a.stdin),
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      return { ok: false, exitCode: -1, message: show(`Claude Code could not be started: ${err instanceof Error ? err.message : String(err)}`) };
    }
    const out = collect(proc.stdout as ReadableStream<Uint8Array>, deps.stdoutCapBytes ?? STDOUT_CAP_BYTES);
    const errors = collect(proc.stderr as ReadableStream<Uint8Array>, STDERR_CAP_BYTES);
    let grace: ReturnType<typeof setTimeout> | undefined;
    const ran = Promise.withResolvers<void>();
    // What puts an entry back gets a moment more; with no closing it has as long as any other command.
    const cut = (): void => void (a.restores ? (grace = setTimeout(ran.resolve, folderWaitMs)) : ran.resolve());
    if (stop?.aborted) cut();
    else stop?.addEventListener("abort", cut, { once: true });
    try {
      const left = await within(Promise.race([proc.exited, ran.promise]), timeoutMs);
      if (!left || (stop?.aborted && proc.exitCode === null)) {
        // Read now and not at the start: while the child runs its pid is its own.
        const id = await readProcIdRetry(proc.pid);
        if (id === null || id === "lookup-failed") {
          if (proc.exitCode === null) killOwnChild(proc);
        } else {
          await endChild(proc, id);
        }
        return {
          ok: false,
          exitCode: -1,
          message: stop?.aborted
            ? "The task was closed before Claude Code had finished, so it was stopped."
            : `Claude Code did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped. The change may have been made: check before you try again.`,
        };
      }
      await within(Promise.all([out.done, errors.done]), deps.drainMs ?? DRAIN_MS);
      const exitCode = await proc.exited;
      const stdout = out.text();
      const json = out.overflow() ? undefined : (parseAnswer(stdout) as any);
      const answer = typeof json?.message === "string" ? json.message : "";
      if (out.overflow()) return { ok: false, exitCode, message: "Claude Code printed more than Agetor reads, so its answer is not known." };
      const ok = exitCode === 0 && json?.outcome !== "failed";
      const text = ok
        ? answer || (json === undefined ? stdout : "")
        : answer || errors.text().trim() || (json === undefined ? stdout.trim() : "") || `Claude Code ended with exit code ${exitCode}.`;
      const printed = ok && !a.args.includes("--json") ? { text: show(stdout, TEXT_MAX_CHARS) } : {};
      return { ok, exitCode, ...(json === undefined ? {} : { json }), message: show(text), ...printed };
    } finally {
      clearTimeout(grace);
      stop?.removeEventListener("abort", cut);
      out.cancel();
      errors.cancel();
    }
  }
}
