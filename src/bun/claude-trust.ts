// Folder trust for Claude launches (docs/plans/agent-host-claude-sdk.md, 7.3, C9,
// P8, F41, F43; 8 note 8: imported sessions ask once).
//
// Claude Code asks once per repository before it works there. Through the SDK
// there is no terminal dialog to accept, so Agetor asks the user itself, once
// per repository, and remembers the answer (`trusted_repositories`, migration
// 102). Nothing launches Claude without it: `ensureClaudeTrust` returns the
// `ClaudeTrustGrant` that `launchClaude` (T30/T42/T60) takes as a required
// parameter and checks with `assertClaudeTrustGrant`, and the only code that
// can make a grant is in this file.
//
// The key is the REAL path of the repository's main checkout (a linked
// worktree resolves to its main checkout), or of the folder itself for a task
// outside git. The lookup runs in a short-lived child of `git`, through
// `coreSpawn`, so the core never reads inside a task's directory itself while
// the disclaim switch is on (docs/architecture/security.md). A lookup that
// fails is never taken as "trusted": the user is asked about the path as given.
//
// Rows of the 7.3 table, and where each is decided:
//
//   Claude already ran an Agetor task there       decideTrust: the stored path (migration 102) matches; the real path is added
//   New repository                                 ensureClaudeTrust returns `needs-card`; `awaiting_trust` is set on the run
//   "Trust"                                        answerClaudeTrust: `trust.add`, the run continues (its `wait` resolves `granted`)
//   "Don't trust"                                  answerClaudeTrust: only this run's wait resolves `denied`; nothing is stored
//   Several repositories, some new                 one `needs-card`, its `paths` the new ones only
//   A repository added later                       the next `ensureClaudeTrust` finds it missing and asks
//   Core restarts while the card is open           `awaiting_trust` is stored; boot calls `ensureClaudeTrust` again for the same run
//   Two tasks wait for the same repository         "Trust" releases every waiter whose paths are all trusted now, after checking
//                                                  that its run still waits; "Don't trust" stops only its own
//   Stop, delete, archive, harness switch          withdrawClaudeTrust / ForTask: the flag is cleared, the wait resolves `withdrawn`
//   Pipeline step                                  nothing here is special: the wait has no timer, so the step and its pipeline wait
//   Lookup fails                                   the path is asked about, never trusted
//   Git cannot say which repository it is          the folder is its own key: the card names it, and the answer covers no other
//   Other agents                                   decideTrust answers `not-needed`
//   Phone                                          the card's two labels are in src/shared/tmux-choice-class.ts

import { realpathSync } from "node:fs";
import path from "node:path";
import { childEnv, coreSpawn } from "./core-spawn.ts";
import { crews, runs, trust } from "./db-async.ts";
import type { RunHostFields } from "./db-core/runs.ts";
import { retryWorktreeRace } from "./git-worktree-race.ts";
import { IS_WINDOWS } from "./platform.ts";
import { CLAUDE_AGENT_KIND } from "./queued-inputs.ts";
import { readTaskDirFile, taskDirLexists } from "./task-dir-fs.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import type { Run, Task } from "../shared/types.ts";
import {
  CLAUDE_TRUST_LABEL_DONT_TRUST,
  CLAUDE_TRUST_LABEL_TRUST,
  claudeTrustPromptText,
} from "../shared/tmux-choice-class.ts";

export { CLAUDE_TRUST_LABEL_DONT_TRUST, CLAUDE_TRUST_LABEL_TRUST, claudeTrustPromptText };

/** The card's rows, in the shape `registerTmuxPrompt` takes. The keys are not Claude's: nothing is typed into a terminal. */
export const CLAUDE_TRUST_CHOICES: ReadonlyArray<{ key: string; label: string }> = [
  { key: "1", label: CLAUDE_TRUST_LABEL_TRUST },
  { key: "2", label: CLAUDE_TRUST_LABEL_DONT_TRUST },
];

/** What a card row means. Null for a label that is not one of the two (never guessed at). */
export function trustAnswerForLabel(label: string): "trust" | "dont-trust" | null {
  if (label === CLAUDE_TRUST_LABEL_TRUST) return "trust";
  if (label === CLAUDE_TRUST_LABEL_DONT_TRUST) return "dont-trust";
  return null;
}

/** `source` of a `trusted_repositories` row added because the user answered "Trust". */
export const TRUST_SOURCE_CARD = "card";
/** `source` of a row added because Claude already ran an Agetor task there. */
export const TRUST_SOURCE_RAN_HERE = "ran-here";

/** Only Claude is asked: every other agent runs as it does today. */
export function trustApplies(agentKind: string): boolean {
  return agentKind === CLAUDE_AGENT_KIND;
}

// ---------------------------------------------------------------------------
// The decision (pure)
// ---------------------------------------------------------------------------

/** One folder of the task: as the task holds it, and its key when the lookup could tell. */
export interface TrustTarget {
  /** The path as the task holds it (a repository's source path, a worktree, or the workdir). Absolute. */
  given: string;
  /** The real path of the main checkout (or of the folder, outside git and when git could not say). Null: the folder was not reached. */
  real: string | null;
}

export type TrustDecision =
  | { kind: "not-needed" }
  /** `paths`: every key checked, in order. `add`: keys to record because only the stored form of the path matched. */
  | { kind: "trusted"; paths: string[]; add: string[] }
  /** `paths`: the keys the user has not trusted yet, in order, each once. */
  | { kind: "ask"; paths: string[] };

/**
 * The 7.3 table as a function. `isTrusted` answers for one path string exactly
 * as stored (migration 102 and earlier answers keep the path as the task held
 * it; answers made here keep the real path).
 *
 *  - Not Claude: not needed.
 *  - A target whose lookup failed (`real` null): ask about the path as given,
 *    even if that string is stored. Unknown is never trusted.
 *  - The real path is stored: trusted.
 *  - Only the stored form of the path matches, and that row is a migration row:
 *    trusted, and the real path is to be added. A row the user's answer or a run
 *    wrote holds a real path, so one that matches only by the given form belongs
 *    to a folder that resolves elsewhere now: ask.
 *  - Otherwise: ask.
 * One card for all the new ones, each path once.
 */
export function decideTrust(input: {
  agentKind: string;
  targets: readonly TrustTarget[];
  isTrusted: (p: string) => boolean;
  /** Whether `p` is a path a migration row holds as a task held it (its stored form). Only such a path may vouch for
   *  a folder whose real path is another: any other row holds a real path, and a folder that resolves elsewhere now
   *  is a different repository, which has to be asked about. */
  isStoredForm: (p: string) => boolean;
}): TrustDecision {
  if (!trustApplies(input.agentKind)) return { kind: "not-needed" };
  const ask: string[] = [];
  const add: string[] = [];
  const paths: string[] = [];
  const push = (list: string[], p: string) => {
    if (!list.includes(p)) list.push(p);
  };
  for (const t of input.targets) {
    if (t.real === null) {
      push(ask, t.given);
      push(paths, t.given);
      continue;
    }
    push(paths, t.real);
    if (input.isTrusted(t.real)) continue;
    if (t.given !== t.real && input.isTrusted(t.given) && input.isStoredForm(t.given)) push(add, t.real);
    else push(ask, t.real);
  }
  if (ask.length > 0) return { kind: "ask", paths: ask };
  return { kind: "trusted", paths, add };
}

// ---------------------------------------------------------------------------
// The lookup: the real path of the main checkout, in a child process
// ---------------------------------------------------------------------------

const LOOKUP_TIMEOUT_MS = 10_000;
/** `git worktree list` prints about 250 bytes per worktree, and a repository can have a thousand (one per task). */
const LOOKUP_STDOUT_CAP = 4 * 1024 * 1024;

/**
 * Every `GIT_*` variable of the core, set to undefined for `childEnv`. A core
 * started from a hook or a shell that exports `GIT_DIR`, `GIT_WORK_TREE`,
 * `GIT_COMMON_DIR`, `GIT_CEILING_DIRECTORIES`, `GIT_INDEX_FILE` and the like
 * would otherwise make every folder resolve to the same repository, and one
 * "Trust" would cover them all. The lookup finds the repository from the folder alone.
 */
function stripGitEnv(): Record<string, undefined> {
  const out: Record<string, undefined> = {};
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("GIT_")) out[key] = undefined;
  return out;
}

/** The most of what git says went wrong that is read: the first lines say it, and the rest may name any file. */
const LOOKUP_STDERR_CAP = 64 * 1024;

let lookupTimeoutMs = LOOKUP_TIMEOUT_MS;

/** A pipe of a child, to its end: null when it held more than `cap` bytes, or with `cut` only its first ones. */
async function readPipe(pipe: ReadableStream<Uint8Array>, cap: number, cut = false): Promise<string | null> {
  const reader = pipe.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    if (!value) continue;
    total += value.length;
    if (cut && total > cap) continue;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

interface ChildAnswer { code: number; stdout: string; stderr: string }

/**
 * What a child said, whatever its exit code; null when it could not run, was ended at the time limit or printed too much. A git
 * that met another one adding a worktree is asked again: with two tasks started together, the list fails for that instant only.
 */
async function askChild(argv: string[], cwd: string): Promise<ChildAnswer | null> {
  return retryWorktreeRace(() => askChildOnce(argv, cwd), (said) => (said && said.code !== 0 ? said.stderr : ""));
}

async function askChildOnce(argv: string[], cwd: string): Promise<ChildAnswer | null> {
  let proc: ReturnType<typeof coreSpawn>;
  try {
    proc = coreSpawn(argv, {
      cwd,
      env: childEnv({ ...stripGitEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return null;
  }
  const kill = (): void => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  };
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    kill();
  }, lookupTimeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([
      readPipe(proc.stdout as ReadableStream<Uint8Array>, LOOKUP_STDOUT_CAP).then((text) => {
        if (text === null) kill();
        return text;
      }),
      readPipe(proc.stderr as ReadableStream<Uint8Array>, LOOKUP_STDERR_CAP, true),
    ]);
    const code = await proc.exited;
    return late || stdout === null ? null : { code, stdout, stderr: stderr ?? "" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `argv` in `cwd` through `coreSpawn`, with no `GIT_*` variable of the core; its stdout, or null when it could not run, timed
 * out, printed more than 4 MB or exited non-zero. Never throws. For short questions about a task's folder, such as git's.
 */
export async function lookupChild(argv: string[], cwd: string): Promise<string | null> {
  const said = await askChild(argv, cwd);
  return said?.code === 0 ? said.stdout : null;
}

const WORKTREE_BLOCK_FIELD = /^(?:HEAD [0-9a-f]+|branch .+|detached|bare|locked.*|prunable.*)$/;

/**
 * The worktrees out of `git worktree list --porcelain -z`, main one first: fields are
 * NUL-separated and a block ends at an empty field, so a path with a newline in
 * it (or any other byte but NUL) stays inside its own field and cannot inject
 * one. The first block must be exactly the shape of a worktree entry (null
 * otherwise); a later block that is not is left out.
 */
export function parseWorktreeList(output: string): string[] | null {
  const blocks: string[][] = [[]];
  for (const field of output.split("\0")) {
    if (field === "") {
      if (blocks[blocks.length - 1]!.length > 0) blocks.push([]);
      continue;
    }
    blocks[blocks.length - 1]!.push(field);
  }
  const paths: string[] = [];
  for (const [i, block] of blocks.entries()) {
    const first = block[0];
    const valid = first?.startsWith("worktree ") === true && block.slice(1).every((f) => WORKTREE_BLOCK_FIELD.test(f));
    const p = valid ? first!.slice("worktree ".length) : "";
    if (valid && p && path.isAbsolute(p)) paths.push(path.resolve(p));
    else if (i === 0) return null;
  }
  return paths.length > 0 ? paths : null;
}

/** `dir` as the filesystem names it (symlinks resolved), by a child that `cd`s there. Windows has no protected folders: resolved in-process. */
async function folderRealPath(dir: string): Promise<string | null> {
  if (IS_WINDOWS) {
    try {
      return realpathSync.native(dir);
    } catch {
      return null;
    }
  }
  const out = await lookupChild(["/bin/sh", "-c", 'cd -- "$1" 2>/dev/null && pwd -P', "sh", dir], path.parse(dir).root || "/");
  if (out === null) return null;
  const line = out.endsWith("\n") ? out.slice(0, -1) : out;
  return line && !line.includes("\n") && path.isAbsolute(line) ? path.resolve(line) : null;
}

/**
 * The repository a folder is in: `top`, the root of the checkout the folder belongs to, and `main`, its main checkout (the same
 * path for a plain checkout).
 *
 * `bare`: `main` is a bare repository, which has no checkout. It is still the key of trust and of approvals, but no file of
 * the project is in it: what Claude keeps in the main checkout is looked up in `top` then.
 *
 * `recalled`: what git says now, where this is what it said before (`claude-ext/known-repos.ts`). Another folder may be there by
 * now. Never set by a lookup.
 */
export interface RepoRoots {
  top: string;
  main: string;
  bare: boolean;
  recalled?: "unknown" | "broken";
}

/**
 * Why a folder certainly has no repository to be filed under.
 *
 *   outside     no repository holds it
 *   elsewhere   git answers for a repository this folder is no checkout of: its `.git` points at one it is not a worktree of
 *               (a submodule, a `gitdir:` line), or it is inside a bare repository or a `.git`
 *   broken      there is a `.git`, and git or the files themselves say that it is no repository git can read
 */
export type NoRepository = "outside" | "elsewhere" | "broken";

/**
 * `unknown`: git could not say. It was refused (macOS gives Git a protected folder or an external volume only for what the
 * user does in the app), timed out, could not start, or said something this module does not know. It is NOT one of the three
 * above: what is worked out from it would be filed under the wrong folder, so nothing may be stored or concluded from it.
 */
export type RepoLookup = RepoRoots | NoRepository | "unknown";

export const isRepository = (l: RepoLookup): l is RepoRoots => typeof l === "object";

/** What a failed git said, in the C locale. Null: something else, which decides nothing. */
function whyGitFailed(stderr: string): "none" | "gitfile" | "bare" | "broken" | null {
  const line = stderr.split("\n").find((l) => l.startsWith("fatal: "))?.slice("fatal: ".length) ?? "";
  // An older git begins it with a capital.
  if (/^not a git repository \(or any/i.test(line)) return "none";
  // A gitfile git cannot follow: "not a git repository: (null)" before 2.56, its own words since.
  if (/^not a git repository: /i.test(line) || line.startsWith("gitfile does not point to a valid repository: ")) return "gitfile";
  if (line.startsWith("this operation must be run in a work tree") || line.startsWith("cannot use bare repository")) return "bare";
  if (line.startsWith("invalid gitfile format: ") || line.startsWith("Expected git repo version") || line.startsWith("unknown repository extension")
    || line.startsWith("detected dubious ownership in repository") || line.startsWith("unsafe repository (")
    // Only the repository's own file: a broken one of the user's own makes git fail in every folder.
    || /^bad config line \d+ in file (?:.*\/)?\.git\/(?:.*\/)?config(?:\.worktree)?$/.test(line)) return "broken";
  return null;
}

/** The folder a file system starts at, when git stopped looking there. */
const mountPointOf = (stderr: string): string | null => /^fatal: not a git repository \(or any parent up to mount point (.+)\)$/im.exec(stderr)?.[1] ?? null;

/** The most of a `.git` file, a `HEAD` or a `commondir`. */
const GIT_FILE_MAX_BYTES = 64 * 1024;

/**
 * Whether the files themselves show that git can read no repository in `dir`, a folder a `.git` is or names. False also when
 * they cannot be read: macOS refuses Git with the same words as for a folder with no repository, and there the files are fine.
 */
async function gitFolderIsBroken(dir: string): Promise<boolean> {
  const head = await readTaskDirFile(path.join(dir, "HEAD"), GIT_FILE_MAX_BYTES);
  if (head.kind === "missing" || (head.kind === "error" && head.folder === true)) return true;
  if (head.kind === "error") return false;
  if (!/^(?:ref:\s*refs\/|[0-9a-f]{40}(?:[0-9a-f]{24})?\s*$)/.test(head.text)) return true;
  const common = await readTaskDirFile(path.join(dir, "commondir"), GIT_FILE_MAX_BYTES);
  if (common.kind === "error") return false;
  const holds = common.kind === "ok" ? path.resolve(dir, common.text.trim()) : dir;
  for (const part of ["objects", "refs"]) {
    const found = await readTaskDirFile(path.join(holds, part), GIT_FILE_MAX_BYTES);
    if (found.kind !== "error") return true;
  }
  return false;
}

/** `gitFolderIsBroken` for a `.git` that is there: a folder, or a file that names one. */
async function dotGitIsBroken(dotGit: string): Promise<boolean> {
  const file = await readTaskDirFile(dotGit, GIT_FILE_MAX_BYTES);
  // There, and nothing behind it: a link to a folder that is gone.
  if (file.kind === "missing") return true;
  if (file.kind === "error") return file.folder === true && (await gitFolderIsBroken(dotGit));
  const target = /^gitdir: ([\s\S]+?)[\r\n]*$/.exec(file.text)?.[1];
  return target === undefined || (await gitFolderIsBroken(path.resolve(path.dirname(dotGit), target)));
}

/**
 * One letter for each path given: Y something is there, N nothing is, U the look failed, so nothing can be said. `[ -e ]`
 * cannot tell the last two apart; what `ls` says can, and only in the C locale (`askChild`).
 */
const LOOK_FOR_EACH = `PATH="/bin:/usr/bin:$PATH"
for p do
  if said=$(ls -d -- "$p" 2>&1 >/dev/null); then printf Y; else
    case $said in *": No such file or directory") printf N;; *) printf U;; esac
  fi
done`;

/**
 * Every `.git` in `real` and the folders above it, up to the root, or to where git itself stops (`mount`). Null when one of them
 * could not be looked at: there may be one.
 */
async function dotGitsUpFrom(real: string, mount: string | null): Promise<string[] | null> {
  const looked: string[] = [];
  for (let dir = real; ; dir = path.dirname(dir)) {
    looked.push(path.join(dir, ".git"));
    if (dir === mount || path.dirname(dir) === dir) break;
  }
  if (IS_WINDOWS) {
    const there = await Promise.all(looked.map(taskDirLexists));
    return there.includes(null) ? null : looked.filter((_, i) => there[i]);
  }
  const signs = await lookupChild(["/bin/sh", "-c", LOOK_FOR_EACH, "sh", ...looked], path.parse(real).root || "/");
  return signs === null || signs.length !== looked.length || signs.includes("U") ? null : looked.filter((_, i) => signs[i] === "Y");
}

/**
 * The worktrees of the repository `top` is the checkout of, from a git before 2.36, which has no `worktree list -z`. Null when
 * they cannot be told: that git prints a path as it is, so one with a line break reads like more lines. The main checkout is
 * the one that decides a key, so it must also be where `rev-parse` says the repository is.
 */
async function olderWorktreeList(top: string): Promise<string | null> {
  const [listed, common] = await Promise.all([
    lookupChild(["git", "worktree", "list", "--porcelain"], top),
    lookupChild(["git", "rev-parse", "--git-common-dir"], top),
  ]);
  if (listed === null || common === null || !common.endsWith("\n")) return null;
  const dir = path.resolve(top, common.slice(0, -1));
  const main = path.basename(dir) === ".git" ? path.dirname(dir) : dir;
  const fields = listed.replaceAll("\n", "\0");
  return parseWorktreeList(fields)?.[0] === main ? fields : null;
}

/** The exit code of git for a switch it does not know. */
const GIT_USAGE = 129;

/**
 * The repository `dir` is in, why it certainly has none, or `unknown`. Never throws, never reads the folder in-process.
 *
 * "None" needs a positive sign, for a refused git fails as fast, as often and largely with the same words as one that found
 * nothing: git's own text where it names the cause, else that no folder up to the root holds a `.git`, or that each one there
 * is visibly no repository. Where none holds one, that is the answer also when git cannot run at all (it is not installed, the
 * user's own configuration is broken): a folder with no `.git` above it is in no repository whatever git would say. The table
 * of what git says is in claude-trust.git.test.ts. The oldest git it works with is 2.7.
 */
export async function lookupRepoRoots(dir: string): Promise<RepoLookup> {
  const given = path.resolve(dir);
  const [listed, shown] = await Promise.all([
    askChild(["git", "worktree", "list", "--porcelain", "-z"], given),
    askChild(["git", "rev-parse", "--show-toplevel"], given),
  ]);
  if (shown?.code === 0) {
    const said = shown.stdout.endsWith("\n") ? shown.stdout.slice(0, -1) : shown.stdout;
    // Before 2.25 what `bare` below says: a repository, and no checkout here.
    if (said === "") return "elsewhere";
    const top = path.resolve(said);
    const list = listed?.code === 0 ? listed.stdout : listed?.code === GIT_USAGE && !top.includes("\n") ? await olderWorktreeList(top) : null;
    const worktrees = list === null ? null : parseWorktreeList(list);
    if (list === null || worktrees === null) return "unknown";
    // `git worktree list` is the answer of the repository the folder's own `.git` points to, and a `.git` file can point at
    // any repository (`gitdir: ../trusted/.git`). The folder takes that repository's key only when it really is part of it:
    // its own top level is the main checkout or one of the listed worktrees. A subfolder shares its top level's answer.
    if (!worktrees.includes(top)) return "elsewhere";
    // The first block is the main checkout's; `bare` is a field of its own there, never part of the path.
    const bare = list.split("\0\0", 1)[0]!.split("\0").slice(1).includes("bare");
    return { top, main: worktrees[0]!, bare };
  }
  const why = whyGitFailed(shown?.stderr ?? "");
  const whyListed = whyGitFailed(listed?.stderr ?? "");
  // The list is printed in a bare repository too, and where there is none git says that before it looks at a switch.
  const lists = listed?.code === 0 || listed?.code === GIT_USAGE || whyListed === "bare";
  if (why === "bare" || lists) return why === "bare" && lists ? "elsewhere" : "unknown";
  if (why === "broken" && whyListed === "broken") return "broken";

  const real = await folderRealPath(given);
  const marks = real === null ? null : await dotGitsUpFrom(real, mountPointOf(shown?.stderr ?? ""));
  if (marks === null) return "unknown";
  if (marks.length === 0) return "outside";
  // Git says it of a `.git` it was not let read too, so the files have to show it.
  if ((why !== "none" && why !== "gitfile") || whyListed !== why) return "unknown";
  for (const mark of marks) if (!(await dotGitIsBroken(mark))) return "unknown";
  return "broken";
}

/**
 * The key of `dir`'s repository: the main checkout (a linked worktree, a subfolder: the repository's own main folder), else the
 * folder's real path where it certainly has none. Null when that could not be told.
 */
export async function resolveRepoKey(dir: string): Promise<string | null> {
  const given = path.resolve(dir);
  const repo = await lookupRepoRoots(given);
  if (repo === "unknown") return null;
  return isRepository(repo) ? repo.main : folderRealPath(given);
}

/**
 * The trust key of `dir`: `resolveRepoKey`'s, and the folder's own real path also when git could not say. The card then names
 * exactly that folder, and an answer covers no other: a repository trusted before is asked about again at worst, and a folder
 * git has nothing to say about can still be trusted. Null when the folder cannot be reached. Never throws, never reads the
 * folder in-process.
 */
export async function resolveTrustKey(dir: string): Promise<string | null> {
  return (await resolveRepoKey(dir)) ?? folderRealPath(path.resolve(dir));
}

const RESOLVE_CONCURRENCY = 4;

async function resolveTargets(folders: readonly string[]): Promise<TrustTarget[]> {
  const out: TrustTarget[] = [];
  for (let i = 0; i < folders.length; i += RESOLVE_CONCURRENCY) {
    const chunk = folders.slice(i, i + RESOLVE_CONCURRENCY);
    const reals = await Promise.all(chunk.map((f) => resolveTrustKey(f)));
    chunk.forEach((given, k) => out.push({ given, real: reals[k] ?? null }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The grant
// ---------------------------------------------------------------------------

declare const grantBrand: unique symbol;

/**
 * Proof that the folders of one run were trusted. `launchClaude` takes it as a
 * required parameter; only `ensureClaudeTrust` and `answerClaudeTrust` make
 * one. A structurally equal object is not a grant (`assertClaudeTrustGrant`).
 */
export interface ClaudeTrustGrant {
  readonly [grantBrand]: true;
  readonly taskId: string;
  readonly runId: string;
  /** The real paths that were checked. */
  readonly paths: readonly string[];
}

const minted = new WeakSet<object>();

function mintGrant(taskId: string, runId: string, paths: readonly string[]): ClaudeTrustGrant {
  const grant = Object.freeze({ taskId, runId, paths: Object.freeze([...paths]) }) as unknown as ClaudeTrustGrant;
  minted.add(grant);
  return grant;
}

/** True for a grant made here, for this task and run when `expect` is given. */
export function isClaudeTrustGrant(value: unknown, expect?: { taskId: string; runId: string }): value is ClaudeTrustGrant {
  if (typeof value !== "object" || value === null || !minted.has(value)) return false;
  const g = value as { taskId: string; runId: string };
  return !expect || (g.taskId === expect.taskId && g.runId === expect.runId);
}

/** What `launchClaude` calls first: refuses a missing, forged or another run's grant. */
export function assertClaudeTrustGrant(value: unknown, expect: { taskId: string; runId: string }): asserts value is ClaudeTrustGrant {
  if (!isClaudeTrustGrant(value, expect)) throw new Error("Claude was not given trust for this run's folders");
}

// ---------------------------------------------------------------------------
// The waiting runs
// ---------------------------------------------------------------------------

export type TrustWaitResult =
  /** Trusted: the run goes on. */
  | { kind: "granted"; grant: ClaudeTrustGrant }
  /** "Don't trust": the caller stops this run (card Ready). The next run asks again. */
  | { kind: "denied" }
  /** Stop, delete, archive or a harness switch took the run away while the card was open. The card is to be withdrawn. */
  | { kind: "withdrawn" };

export type EnsureTrustResult =
  | { kind: "granted"; grant: ClaudeTrustGrant }
  /**
   * A card is needed: the caller shows `claudeTrustPromptText(paths)` with
   * `CLAUDE_TRUST_CHOICES`, answers it with `answerClaudeTrust`, and
   * continues, stops or drops the card by what `wait` resolves. The run's
   * `awaiting_trust` is set. `wait` has no timer.
   */
  | { kind: "needs-card"; taskId: string; runId: string; paths: string[]; wait: Promise<TrustWaitResult> }
  /** There is no running run row to hold (it ended or never existed): nothing was asked. */
  | { kind: "no-run" };

type WaiterState = "waiting" | "answering" | "releasing" | "done";

interface Waiter {
  taskId: string;
  runId: string;
  /** The new paths the card lists. */
  paths: string[];
  /** Every key checked for the run, for the grant. */
  allPaths: string[];
  state: WaiterState;
  settle(result: TrustWaitResult): void;
  wait: Promise<TrustWaitResult>;
}

/** By run id. In memory: after a restart, boot calls `ensureClaudeTrust` again for each run with `awaiting_trust`. */
const waiters = new Map<string, Waiter>();

function needsCard(w: Waiter): EnsureTrustResult {
  return { kind: "needs-card", taskId: w.taskId, runId: w.runId, paths: [...w.paths], wait: w.wait };
}

/** The run row with its host columns (the shared `Run` type does not carry them yet; `toRun` always sets them). */
async function readRun(runId: string): Promise<(Run & RunHostFields) | null> {
  return (await runs.get(runId)) as (Run & RunHostFields) | null;
}

/** Clear the run's flag. A run row that is gone is not an error. */
async function clearAwaiting(runId: string): Promise<void> {
  await runs.setAwaitingTrust(runId, false);
}

/** Done: out of the map, its wait settled. The caller has set `state` to "done". */
function finish(w: Waiter, result: TrustWaitResult): void {
  if (waiters.get(w.runId) === w) waiters.delete(w.runId);
  w.settle(result);
}

export interface EnsureTrustInput {
  taskId: string;
  runId: string;
  /** The source paths of a multi-repository task's repositories; empty for a single-folder task. */
  repositories: readonly string[];
  /** The task's folder (its source repository, or the folder outside git). Used when `repositories` is empty. */
  workdir: string;
}

/** The folders a run's trust is asked about, absolute, each once. */
function trustFolders(input: Pick<EnsureTrustInput, "repositories" | "workdir">): string[] {
  return [...new Set((input.repositories.length > 0 ? input.repositories : [input.workdir]).filter((p) => p.length > 0).map((p) => path.resolve(p)))];
}

/** The real paths of `folders` and the stored answers, as one decision. It reads only: recording and asking are the caller's. */
async function decideFolders(folders: readonly string[]): Promise<{ targets: TrustTarget[]; decision: TrustDecision }> {
  const targets = await resolveTargets(folders);
  const forms = [...new Set(targets.flatMap((t) => (t.real === null ? [] : t.given === t.real ? [t.real] : [t.real, t.given])))];
  let trusted = new Set<string>();
  let storedForms = new Set<string>();
  if (forms.length > 0) {
    try {
      const missing = new Set(await trust.missing(forms));
      trusted = new Set(forms.filter((p) => !missing.has(p)));
      const given = forms.filter((p) => trusted.has(p) && targets.some((t) => t.given === p && t.real !== p));
      if (given.length > 0) storedForms = new Set(await trust.migrated(given));
    } catch (err) {
      // The list could not be read: nothing is known to be trusted.
      console.warn("[agetor] could not read the trusted repositories; taking them as not trusted:", err);
    }
  }
  return { targets, decision: decideTrust({ agentKind: CLAUDE_AGENT_KIND, targets, isTrusted: (p) => trusted.has(p), isStoredForm: (p) => storedForms.has(p) }) };
}

/**
 * The folders the user has to trust for a task besides its `workdir`, asked by every launch and by {@link isClaudeTrusted}.
 * A project's orchestrator works in an empty folder Agetor made for it: what counts for it is the project's own folders.
 */
export async function trustRepositoriesOf(task: Pick<Task, "repositories" | "multiRepo" | "crewLeadOf">): Promise<string[]> {
  if (task.crewLeadOf) return ((await crews.get(task.crewLeadOf))?.folders ?? []).map((f) => f.path);
  return isMultiRepoTask(task) ? (task.repositories ?? []).map((r) => r.path) : [];
}

/**
 * Whether every repository of a Claude task (or its folder) is trusted already: the decision of `ensureClaudeTrust` and nothing
 * else of it. It records no path, asks no one and makes no grant, so it lets nothing launch. False when any folder is not
 * trusted and on any failure. The one trust check of the Claude extensions manager (`claude-ext/`).
 */
export async function isClaudeTrusted(task: Pick<Task, "workdir" | "repositories" | "multiRepo" | "crewLeadOf">): Promise<boolean> {
  try {
    const folders = trustFolders({ repositories: await trustRepositoriesOf(task), workdir: task.workdir });
    if (folders.length === 0) return false;
    return (await decideFolders(folders)).decision.kind === "trusted";
  } catch {
    return false;
  }
}

/**
 * Before any Claude launch. Looks up the real path of each repository's main
 * checkout, then the stored answers:
 *  - every one trusted (or Claude already ran there): a grant; the real paths
 *    that were only matched by their stored form are added.
 *  - some new: `needs-card` with those paths. `awaiting_trust` is set on the
 *    run (so a core restart shows the same card for the same run) and the run
 *    waits on `wait`. A second call for a run that already waits returns the
 *    same wait.
 * The run row must exist and be `running` when a card is needed.
 */
export async function ensureClaudeTrust(input: EnsureTrustInput): Promise<EnsureTrustResult> {
  const existing = waiters.get(input.runId);
  if (existing && existing.state !== "done") return needsCard(existing);

  const folders = trustFolders(input);
  if (folders.length === 0) throw new Error("ensureClaudeTrust: there is no folder to check");

  const { targets, decision } = await decideFolders(folders);
  if (decision.kind === "not-needed") throw new Error("ensureClaudeTrust is for Claude launches only");

  if (decision.kind === "trusted") {
    if (decision.add.length > 0) {
      try {
        await trust.add(decision.add, TRUST_SOURCE_RAN_HERE);
      } catch (err) {
        // The stored form already answered; failing to record the real path only means it is looked up again next time.
        console.warn("[agetor] could not record the trusted repository:", err);
      }
    }
    // A restart can leave the flag set for a card another answer made unnecessary.
    const run = await readRun(input.runId);
    if (run?.awaitingTrust) await clearAwaiting(input.runId);
    return { kind: "granted", grant: mintGrant(input.taskId, input.runId, decision.paths) };
  }

  const run = await readRun(input.runId);
  if (!run || run.status !== "running") return { kind: "no-run" };
  // A second caller may have registered while this one looked the paths up.
  const raced = waiters.get(input.runId);
  if (raced && raced.state !== "done") return needsCard(raced);

  let settle!: (r: TrustWaitResult) => void;
  const wait = new Promise<TrustWaitResult>((resolve) => {
    settle = resolve;
  });
  const waiter: Waiter = {
    taskId: input.taskId,
    runId: input.runId,
    paths: decision.paths,
    allPaths: [...new Set(targets.map((t) => t.real ?? t.given))],
    state: "waiting",
    settle,
    wait,
  };
  // Registered before the first await below: a withdrawal that arrives while the flag is written finds it.
  waiters.set(input.runId, waiter);
  const set = await runs.setAwaitingTrust(input.runId, true);
  if (waiter.state === "done") {
    // Withdrawn meanwhile: its own cleanup wrote the flag off before ours landed, so write it off again.
    await clearAwaiting(input.runId);
  } else if (!set) {
    waiter.state = "done";
    finish(waiter, { kind: "withdrawn" });
    return { kind: "no-run" };
  }
  return needsCard(waiter);
}

export type TrustAnswerResult =
  /** The answer was applied. `released`: every run whose wait resolved `granted` (this one and others that waited for the same folders). */
  | { kind: "answered"; outcome: "trusted" | "denied"; released: string[] }
  /** This run is not waiting (answered already, withdrawn, or the core restarted and boot has not asked again). Nothing was stored. */
  | { kind: "not-waiting" };

/**
 * The user's answer to a run's trust card (the app, the CLI, or the phone's
 * signed decision).
 *
 * "trust": the card's paths are remembered, then every waiting run whose
 * paths are all trusted now is released, each only after checking that its run
 * still waits (`awaiting_trust` set, still `running`); one whose run is gone is
 * dropped as withdrawn. "dont-trust": this run only; nothing is stored, so the
 * next run asks again.
 */
export async function answerClaudeTrust(runId: string, answer: "trust" | "dont-trust"): Promise<TrustAnswerResult> {
  const w = waiters.get(runId);
  if (!w || w.state !== "waiting") return { kind: "not-waiting" };

  // Every waiter this call moves out of "waiting" goes back to it if the call fails, so a database error
  // never strands a card (a retry finds it waiting). One that finished stays finished.
  const touched: Waiter[] = [w];
  w.state = "answering";
  try {
    if (answer === "dont-trust") {
      await clearAwaiting(runId);
      if (w.state !== "answering") return { kind: "not-waiting" }; // withdrawn meanwhile
      w.state = "done";
      finish(w, { kind: "denied" });
      return { kind: "answered", outcome: "denied", released: [] };
    }

    await trust.add(w.paths, TRUST_SOURCE_CARD);
    const released: string[] = [];
    // This run first, then the others, in the order they started waiting.
    const candidates = [w, ...[...waiters.values()].filter((o) => o !== w)];
    for (const c of candidates) {
      if (c !== w && c.state !== "waiting") continue;
      if (c === w && c.state !== "answering") continue;
      if (c !== w && (await trust.missing(c.paths)).length > 0) continue;
      // Still waiting? The row says so, not this process's memory alone.
      const row = await readRun(c.runId);
      if (c !== w && c.state !== "waiting") continue;
      if (c === w && c.state !== "answering") continue;
      if (!row || row.status !== "running" || !row.awaitingTrust) {
        c.state = "done";
        finish(c, { kind: "withdrawn" });
        continue;
      }
      if (c !== w) touched.push(c);
      c.state = "releasing";
      await clearAwaiting(c.runId);
      if (c.state !== "releasing") continue; // withdrawn while the flag was written
      c.state = "done";
      finish(c, { kind: "granted", grant: mintGrant(c.taskId, c.runId, c.allPaths) });
      released.push(c.runId);
    }
    return { kind: "answered", outcome: "trusted", released };
  } finally {
    for (const t of touched) if (t.state === "answering" || t.state === "releasing") t.state = "waiting";
  }
}

/**
 * Stop, delete, archive or a harness switch while the card is open: the flag is
 * cleared and the wait resolves `withdrawn` (the caller withdraws the card). A
 * later "Trust" for the same folders from another task does not start this run.
 * Returns whether this run was waiting.
 */
export async function withdrawClaudeTrust(runId: string): Promise<boolean> {
  const w = waiters.get(runId);
  if (!w || w.state === "done") {
    // No waiter in this process (a restart, or never asked): the stored flag still must not outlive the run.
    await clearAwaiting(runId);
    return false;
  }
  w.state = "done";
  finish(w, { kind: "withdrawn" });
  await clearAwaiting(runId);
  return true;
}

/** `withdrawClaudeTrust` for every run of a task. Returns the run ids that were waiting. */
export async function withdrawClaudeTrustForTask(taskId: string): Promise<string[]> {
  const ids = [...waiters.values()].filter((w) => w.taskId === taskId && w.state !== "done").map((w) => w.runId);
  for (const id of ids) await withdrawClaudeTrust(id);
  return ids;
}

/** Test seam: the runs waiting for an answer now (production reads the cards from the interactions registry, never from here), and forget every waiter without touching the database. */
export const __testing = {
  dotGitsUpFrom,
  listWaiting(): Array<{ taskId: string; runId: string; paths: string[] }> {
    return [...waiters.values()]
      .filter((w) => w.state !== "done")
      .map((w) => ({ taskId: w.taskId, runId: w.runId, paths: [...w.paths] }));
  },
  /** How long one lookup child may take; null puts the real limit back. */
  setLookupTimeoutMs(ms: number | null): void {
    lookupTimeoutMs = ms ?? LOOKUP_TIMEOUT_MS;
  },
  resetWaiters(): void {
    for (const w of waiters.values()) w.settle({ kind: "withdrawn" });
    waiters.clear();
  },
};
