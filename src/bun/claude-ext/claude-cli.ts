/**
 * Runs one `claude mcp …`, `claude plugin …` or similar subcommand for an account (docs/plans/claude-mcp-plugins-parity.md
 * §3.9): the only place of the Claude extensions manager that does. A definition or option value goes in on stdin and a client
 * secret in the environment, never in `args`, which every program on the machine can read. What `claude` printed is never
 * logged; only `message`, scrubbed, is for showing.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { Harness, Task } from "../../shared/types.ts";
import { scrubSecrets } from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { dataDir } from "../db-path.ts";
import { disclaimEnabled, resolveDisclaimBin } from "../disclaim.ts";
import { extProbeCwd } from "../discovery/probe-cwd.ts";
import { claudeConfigDirEnvFor } from "../harness-config-root.ts";
import { endOwnChild, killOwnChild, readProcIdRetry, type EndVerifiedOptions } from "../host/process-tree.ts";
import type { ProcId } from "../host/protocol.ts";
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
/** The end of an exit's wait (`settle`), kept for ending what still runs: half of it after the first signal, the rest after the second. */
const SETTLE_END_MS = 1_000;
/** Between two reads of a command's identity, and how often it is read at most before the command is waited for. */
const ID_AGAIN_MS = 30;
const ID_READS = 12;
/** After that, between two looks at whether its command line has changed: the first pause, and the longest, each twice the one before. */
const ID_WATCH_MS = 250;
const ID_WATCH_MAX_MS = 5_000;
const MESSAGE_MAX_CHARS = 2_000;
const TEXT_MAX_CHARS = 64 * 1024;

export interface ClaudeCliDeps {
  /** `agents.ts`, which imports this folder: handed in, or loaded when a command runs. */
  harnessEnv?: (harness: Harness) => Record<string, string>;
  resolveBin?: (harness: Harness) => string;
  endChild?: typeof endOwnChild;
  readId?: typeof readProcIdRetry;
  timeoutMs?: number;
  drainMs?: number;
  stdoutCapBytes?: number;
  folderWaitMs?: number;
  /** Where the tasks' worktrees are; by default the data folder's. */
  worktreesDir?: string;
}

/** A `claude` this core started, as far as it is known yet: `start` and `cmd` are null until they could be read. */
export interface SpawnedCommand {
  pid: number;
  start: string | null;
  cmd: string | null;
}

/**
 * `ClaudeCli.run`, and what an edit's own commands ask of it. `beforeSpawn` is awaited before the child starts: the server-edit
 * journal notes that a command is about to start, so a core that stops before its pid is written still leaves a trace of it
 * (server-edit-journal.ts). When it throws, nothing starts, unless the command puts an entry back (`restores`): that runs
 * unnoted, for an entry left out is worse than a command the next start does not know of. `onSpawn` is told of the child right after it starts, with its pid,
 * and again once its identity is read, each time before the command is waited for: the journal writes it into the edit's file,
 * so the next core's recovery knows a command its writer started may still run. When it throws, the child is ended and the
 * answer is `unknown`: it may have made its change. Again not for one that puts an entry back, which runs on. While the command
 * runs, `onSpawn` is told again when its command line has changed (a launcher that replaced itself late), and `onExit` once
 * when it has ended, however it did.
 */
export interface WatchedCli {
  run(
    harness: Harness,
    a: Parameters<ClaudeCli["run"]>[1] & { beforeSpawn?: () => Promise<void>; onSpawn?: (id: SpawnedCommand) => Promise<void>; onExit?: (pid: number) => void },
  ): ReturnType<ClaudeCli["run"]>;
}

/**
 * The disclaim helper starts the command by replacing itself (native/disclaim/disclaim.c): an identity read in that moment holds
 * the helper's command line, which the command never has again.
 */
function isDisclaimHelper(cmd: string): boolean {
  const first = cmd.split(" ")[0] ?? "";
  return path.basename(first) === "disclaim" || (disclaimEnabled() && first === resolveDisclaimBin());
}

/**
 * The identity a command keeps, once two reads in a row agree and do not show the disclaim helper: a script that replaces itself
 * by the real `claude` (`#!/usr/bin/env node`, a shell shim) has another command line for a moment, by which the process could
 * never be found again. Null when the process has gone, or no two reads agreed: then it is known by its pid only. `over`: the
 * command has ended, and the answer is not waited for any more: a slow `ps` must not hold back what the command said.
 */
async function settledProcId(pid: number, readId: typeof readProcIdRetry, over: () => boolean): Promise<ProcId | null> {
  let before: ProcId | null | "lookup-failed" = null;
  for (let i = 0; i < ID_READS; i += 1) {
    if (i > 0) await Bun.sleep(ID_AGAIN_MS);
    if (over()) return null;
    const id = await readId(pid);
    if (id === null) return null;
    if (id !== "lookup-failed" && !isDisclaimHelper(id.cmd) && before !== null && before !== "lookup-failed" && before.start === id.start && before.cmd === id.cmd) return id;
    before = id;
  }
  return null;
}

/**
 * Looks at a command's line again while it runs, with growing pauses, and tells `changed` of another one: a launcher that takes a
 * second before it replaces itself by the real `claude` was noted under its own line, by which nobody could find the command later.
 */
async function watchProcId(pid: number, first: ProcId | null, readId: typeof readProcIdRetry, exited: Promise<unknown>, over: () => boolean, changed: (id: ProcId) => Promise<void>): Promise<void> {
  let known = first;
  for (let pause = ID_WATCH_MS; ; pause = Math.min(ID_WATCH_MAX_MS, 2 * pause)) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, pause)))]);
    clearTimeout(timer);
    if (over()) return;
    const id = await readId(pid);
    if (over() || id === null) return;
    if (id === "lookup-failed" || isDisclaimHelper(id.cmd) || (known !== null && (known.start !== id.start || known.cmd === id.cmd))) continue;
    await changed(id);
    known = id;
  }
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

type Spawned = ReturnType<typeof coreSpawn>;
/** A command of an edit under way. `stopped`: an exit whose wait ran out ended it. */
interface EditChild {
  proc: Spawned;
  stopped: boolean;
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
 * What no `claude` Agetor starts inherits, a task's and the extensions manager's alike. `CLAUDE_CODE_CHILD_SESSION` marks a
 * process started inside another Claude session (Agetor started from one): with it `claude` refuses a definition on stdin
 * (F30). `CLAUDE_CODE_ENTRYPOINT` the SDK sets itself only when it is absent, so an inherited value would pass for its own.
 * Every other inherited `CLAUDE*` variable stays, as a terminal would keep it: the Bedrock and Vertex switches, an OAuth token,
 * the Git Bash path.
 */
const CLAUDE_SESSION_MARKS: ReadonlySet<string> = new Set(["CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT"]);

/** `env` without the marks of another Claude session. Names are compared in upper case: Windows does not tell `Path` from `PATH`. */
export function withoutClaudeSessionMarks<V extends string | undefined>(env: Record<string, V>): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [key, value] of Object.entries(env)) if (!CLAUDE_SESSION_MARKS.has(key.toUpperCase())) out[key] = value;
  return out;
}

/**
 * The environment of a `claude` the manager starts: the core's, without Agetor's credentials or the marks of another Claude
 * session, with what the account sets, and the config folder every other Claude of this account gets.
 */
export function claudeAccountEnv(harness: Harness, own: Record<string, string>, extra?: Record<string, string>): Record<string, string | undefined> {
  return withoutClaudeSessionMarks(childEnv({ ...own, ...extra, CLAUDE_CONFIG_DIR: claudeConfigDirEnvFor(harness) ?? undefined }));
}

/** What the core asks of the commands as a whole: whether one runs, and to let the ones under way finish before it exits. */
export interface CliLifecycle {
  /** A command runs, or the work of a `during` (an edit that removes an entry and adds it again) is under way. */
  working(): boolean;
  /**
   * The core is about to exit: no new `during` starts, nor a command outside one, from now on. Resolves when the work of every
   * `during` has ended, or at about `ms`, whichever comes first; never rejects. A second call waits for the same end. Shortly
   * before `ms` (`SETTLE_END_MS`, so that ending them fits in) the commands those edits still run are ended, through the verified
   * path, and no command starts any more: a `claude` this core started is its plain child, and would otherwise finish its write
   * after the next core has started.
   */
  settle(ms: number): Promise<void>;
}

export function makeClaudeCli(deps: ClaudeCliDeps = {}): WatchedCli & ClaudeCli & CliFolders & CliLifecycle {
  const timeoutMs = deps.timeoutMs ?? RUN_TIMEOUT_MS;
  const endChild = deps.endChild ?? endOwnChild;
  const readId = deps.readId ?? readProcIdRetry;
  const folderWaitMs = deps.folderWaitMs ?? FOLDER_WAIT_MS;
  const folders = new Map<string, Folder>();

  const closing = (): ExtError => new ExtError("ext-no-session", "This task is being closed.");
  const exiting = (): ExtError => new ExtError("ext-no-session", "Agetor is closing. Try again when it runs.");

  /** The work of every `during`, wherever it runs: an exit waits for it, because an edit stopped halfway leaves an entry out. */
  const edits = new Set<Promise<unknown>>();
  /**
   * Set while a `during`'s work runs, so its next command is not refused by an exit that began meanwhile. Work started inside it
   * that outlives it (a timer, a session caught up in the background) inherits the store, so the store says whether that
   * `during` still runs: once it has ended, its heirs are commands like any other.
   */
  const inEdit = new AsyncLocalStorage<{ open: boolean }>();
  let commands = 0;
  let settling: Promise<void> | null = null;
  /** The bound of `settle` ran out: nothing starts any more, an edit's next step included. */
  let ended = false;
  /** The children an edit's commands run now. */
  const editChildren = new Set<EditChild>();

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

  const cli: WatchedCli & ClaudeCli & CliFolders & CliLifecycle = {
    async during(folder, work) {
      if (settling) throw exiting();
      const mark = { open: true };
      const edit = inEdit.run(mark, () => (folder === undefined || folder === extProbeCwd() ? work() : tracked(folder, false, work)));
      edits.add(edit);
      try {
        return await edit;
      } finally {
        mark.open = false;
        edits.delete(edit);
      }
    },

    working: () => commands > 0 || edits.size > 0,

    settle(ms) {
      settling ??= (async () => {
        const done = (async () => {
          while (edits.size > 0) await Promise.allSettled(edits);
        })();
        const endMs = Math.min(SETTLE_END_MS, ms / 2);
        if (await within(done, ms - endMs)) return;
        // A `claude mcp` command an edit runs is a change of Claude's configuration the core made, not work an agent is doing, so
        // the rule that no clock ends an agent's work (docs/architecture/agent-host.md) does not hold it: left running, it would
        // finish after this core is gone, and the next core's recovery would have to wait for it. Its edit's file stays.
        ended = true;
        await Promise.allSettled([...editChildren].map((child) => {
          child.stopped = true;
          return endSpawned(child.proc, { termWaitMs: endMs / 2, unverifiedWaitMs: endMs / 2 });
        }));
      })().catch(() => undefined);
      return settling;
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
      if (ended || (settling && inEdit.getStore()?.open !== true)) throw exiting();
      commands += 1;
      try {
        return await runAt(harness, a);
      } finally {
        commands -= 1;
      }
    },
  };
  return cli;

  /**
   * Ends a child this core started and holds the handle of, through the verified path when its identity can be read. It is read
   * now, whatever was read before: while the child runs its pid is its own, and it may have replaced itself since.
   */
  async function endSpawned(proc: Spawned, waits?: EndVerifiedOptions): Promise<void> {
    const id = await readId(proc.pid);
    if (id === null || id === "lookup-failed") {
      if (proc.exitCode === null) killOwnChild(proc);
    } else {
      await endChild(proc, id, waits);
    }
  }

  async function runAt(harness: Harness, a: Parameters<WatchedCli["run"]>[1]): ReturnType<ClaudeCli["run"]> {
    const neutral = extProbeCwd();
    const cwd = a.cwd ?? neutral;
    if (cwd !== neutral) return await tracked(cwd, true, (stop) => runIn(harness, a, cwd, stop));
    // There it would be stored for a folder that is nobody's repository, and read by every other child that runs in it.
    if (needsTaskFolder(scopeOf(a.args))) {
      throw new ExtError("ext-not-trusted", "Start this task and trust its folder first: this change belongs to its repository.");
    }
    return await runIn(harness, a, cwd, null);
  }

  async function runIn(harness: Harness, a: Parameters<WatchedCli["run"]>[1], cwd: string, stop: AbortSignal | null): ReturnType<ClaudeCli["run"]> {
    const scrub = (text: string): string => scrubSecrets(text, a.secrets ?? []);
    // Before and after: a secret can hold a character that is stripped, and an escape sequence can stand inside one.
    // Cut first, to far more than is kept: scrubbing megabytes would hold up the core, and a secret cut in half is beyond `max`.
    const show = (text: string, max = MESSAGE_MAX_CHARS): string => cutTo(scrub(stripControls(scrub(cutTo(text, 2 * TEXT_MAX_CHARS)), true)).trim(), max);

    const agents = deps.harnessEnv && deps.resolveBin ? null : await import("../agents.ts");
    const harnessEnv = deps.harnessEnv ?? agents!.harnessEnv;
    const resolveBin = deps.resolveBin ?? agents!.resolveBin;

    /** What may have begun while something was awaited: an exit's wait that ran out, or the end of the folder. */
    const mayStart = (): void => {
      if (ended) throw exiting();
      if (stop?.aborted && !a.restores) throw closing();
    };
    mayStart();
    if (a.beforeSpawn) {
      try {
        await a.beforeSpawn();
      } catch (err) {
        if (!a.restores) return { ok: false, exitCode: -1, message: show(`Claude Code could not be started: Agetor could not note the command first (${err instanceof Error ? err.message : String(err)}).`) };
      }
      mayStart();
    }
    let proc: Spawned;
    try {
      proc = coreSpawn([resolveBin(harness), ...a.args], {
        cwd,
        env: claudeAccountEnv(harness, harnessEnv(harness), a.env),
        stdin: a.stdin === undefined ? "ignore" : new TextEncoder().encode(a.stdin),
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      return { ok: false, exitCode: -1, message: show(`Claude Code could not be started: ${err instanceof Error ? err.message : String(err)}`) };
    }
    const out = collect(proc.stdout as ReadableStream<Uint8Array>, deps.stdoutCapBytes ?? STDOUT_CAP_BYTES);
    const errors = collect(proc.stderr as ReadableStream<Uint8Array>, STDERR_CAP_BYTES);
    // An edit's command: ended with the edit's others when an exit's wait runs out.
    const mine: EditChild | null = inEdit.getStore()?.open === true ? { proc, stopped: false } : null;
    if (mine) editChildren.add(mine);
    let gone = false;
    const exited = proc.exited.then(() => {
      gone = true;
      a.onExit?.(proc.pid);
    });
    if (a.onSpawn) {
      const { onSpawn } = a;
      const over = (): boolean => gone;
      try {
        await onSpawn({ pid: proc.pid, start: null, cmd: null });
        const id = await Promise.race([settledProcId(proc.pid, readId, over), exited.then(() => null)]);
        if (id) await onSpawn(id);
        // A note that fails now leaves the one before it, and the command's end is near.
        void watchProcId(proc.pid, id, readId, exited, over, onSpawn).catch(() => undefined);
      } catch {
        if (!a.restores) {
          // Not written down: a core that stopped now would leave a command its next start knows nothing of.
          await endSpawned(proc);
          if (mine) editChildren.delete(mine);
          out.cancel();
          errors.cancel();
          return { ok: false, exitCode: -1, unknown: true, message: "Agetor could not note the Claude Code command it had started, so it stopped it. The change may have been made: check before you try again." };
        }
      }
    }
    let grace: ReturnType<typeof setTimeout> | undefined;
    const ran = Promise.withResolvers<void>();
    // What puts an entry back gets a moment more; with no closing it has as long as any other command.
    const cut = (): void => void (a.restores ? (grace = setTimeout(ran.resolve, folderWaitMs)) : ran.resolve());
    if (stop?.aborted) cut();
    else stop?.addEventListener("abort", cut, { once: true });
    try {
      const left = await within(Promise.race([proc.exited, ran.promise]), timeoutMs);
      if (!left || (stop?.aborted && proc.exitCode === null)) {
        await endSpawned(proc);
        return {
          ok: false,
          exitCode: -1,
          unknown: true,
          message: stop?.aborted
            ? "The task was closed before Claude Code had finished, so it was stopped."
            : `Claude Code did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped. The change may have been made: check before you try again.`,
        };
      }
      if (mine?.stopped) {
        return { ok: false, exitCode: -1, unknown: true, message: "Agetor was closing and stopped Claude Code before it had finished. The change may have been made: check before you try again." };
      }
      await within(Promise.all([out.done, errors.done]), deps.drainMs ?? DRAIN_MS);
      const exitCode = await proc.exited;
      const stdout = out.text();
      const json = out.overflow() ? undefined : (parseAnswer(stdout) as any);
      const answer = typeof json?.message === "string" ? json.message : "";
      if (out.overflow()) return { ok: false, exitCode, unknown: true, message: "Claude Code printed more than Agetor reads, so its answer is not known." };
      const ok = exitCode === 0 && json?.outcome !== "failed";
      const text = ok
        ? answer || (json === undefined ? stdout : "")
        : answer || errors.text().trim() || (json === undefined ? stdout.trim() : "") || `Claude Code ended with exit code ${exitCode}.`;
      const printed = ok && !a.args.includes("--json") ? { text: show(stdout, TEXT_MAX_CHARS) } : {};
      return { ok, exitCode, ...(json === undefined ? {} : { json }), message: show(text), ...printed };
    } finally {
      if (mine) editChildren.delete(mine);
      clearTimeout(grace);
      stop?.removeEventListener("abort", cut);
      out.cancel();
      errors.cancel();
    }
  }
}
