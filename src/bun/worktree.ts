import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { childEnv, coreSpawn, currentGitHelperAuthority } from "./core-spawn.ts";
import { isWorktreeRaceError, retryWorktreeRace } from "./git-worktree-race.ts";
import { readTextNoFollow } from "./no-follow.ts";
import { readFileBytes } from "./core-file-read.ts";
import { removeTaskDirWorkspaceIfOnlyScratch, taskDirLexists, taskDirRealpath, taskDirWorkspaceHasOnlyScratch } from "./task-dir-fs.ts";
import { MAX_DIFF_FILES, parseGitDiff } from "./git-diff.ts";
import { LEGACY_BRANCH_PREFIX, validateBranchName } from "../shared/types.ts";
import type { BranchInfo, Task, TaskDiff, TaskRepository, WorktreeTeardownResult } from "../shared/types.ts";
import { MAX_BLOB_PREVIEW_BYTES } from "../shared/attachments.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import { lexicallyInsideRoot, pinnedBranchesFor } from "./task-repos.ts";
import type { ApiCaller } from "./route-policy.ts";

export type { BranchInfo };

export const WORKTREES_DIR = path.join(dataDir, "worktrees");

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

const GIT_TIMEOUT_MS = 30_000;

/**
 * Run `git` against a working directory. Resolves with `ok` reflecting exit
 * status for a normal invocation — but CAN throw synchronously, since it's a
 * thin wrapper over `coreSpawn` (`Bun.spawn` semantics), which throws when the `git`
 * binary isn't on `PATH` or `cwd` doesn't exist. Callers that need a true non-throwing
 * contract (e.g. `gitWritableRoots`) must wrap their own call in try/catch.
 * Spawning directly (not Bun.$) so we don't pay shell-parsing cost or
 * worry about argument quoting on user-supplied paths/branch names.
 *
 * A hard kill fires after `timeoutMs` (default 30 s) so a hung credential
 * prompt or a stalled pack-objects can't block agetor indefinitely.
 *
 * A command that failed only because another git process was adding or removing
 * a worktree of the same repository is run again (`git-worktree-race.ts`).
 */
interface GitOptions {
  /** Extra child env, overlaid on the scrubbed live env. */
  env?: Record<string, string | undefined>;
  /** False keeps this git call on the direct disclaim path (caller authority). */
  gitHelper?: boolean;
  /** Preserve stdout bytes, including trailing spaces and embedded newlines. */
  rawStdout?: boolean;
}

async function git(
  args: string[],
  cwd: string,
  timeoutMs = GIT_TIMEOUT_MS,
  opts: GitOptions = {},
): Promise<GitResult> {
  return retryWorktreeRace(() => gitOnce(args, cwd, timeoutMs, opts), raceStderr);
}

const raceStderr = (res: GitResult): string => (res.ok ? "" : res.stderr);

/** One run of {@link git}, for a command that can't simply be repeated. */
async function gitOnce(
  args: string[],
  cwd: string,
  timeoutMs = GIT_TIMEOUT_MS,
  opts: GitOptions = {},
): Promise<GitResult> {
  // Through the disclaim wrapper: a repo's own config (`core.fsmonitor`, hooks,
  // filters) is agent-plantable and must not run with Agetor's macOS identity
  // (docs/plans/master-token-agent-read.md, P2/P3).
  const proc = coreSpawn(
    ["git", ...args],
    {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(opts.env ? { env: { ...childEnv(), ...opts.env } } : {}),
    },
    opts.gitHelper === undefined ? undefined : { gitHelper: opts.gitHelper },
  ) as Bun.Subprocess<"ignore", "pipe", "pipe">;
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return {
      ok: exitCode === 0,
      stdout: opts.rawStdout ? stdout : stdout.trim(),
      stderr: stderr.trim(),
      exitCode,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Like `git`, but for reading raw blob bytes (e.g. `git show <sha>:<path>`)
 * whose content may not be valid UTF-8 — images and PDFs, in particular.
 * `git`'s `text()` collection would mangle those bytes via replacement-
 * character substitution, so this variant collects stdout as an
 * `ArrayBuffer` instead. Same never-throws contract and 30s default timeout
 * as `git`.
 */
async function gitRaw(
  args: string[],
  cwd: string,
  timeoutMs = GIT_TIMEOUT_MS,
  opts: GitOptions = {},
): Promise<{ ok: boolean; exitCode: number; bytes: Uint8Array<ArrayBuffer>; stderr: string }> {
  // Through the disclaim wrapper: a repo's own config (`core.fsmonitor`, hooks,
  // filters) is agent-plantable and must not run with Agetor's macOS identity
  // (docs/plans/master-token-agent-read.md, P2/P3).
  const proc = coreSpawn(
    ["git", ...args],
    {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
    opts.gitHelper === undefined ? undefined : { gitHelper: opts.gitHelper },
  ) as Bun.Subprocess<"ignore", "pipe", "pipe">;
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [buf, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: exitCode === 0, exitCode, bytes: new Uint8Array(buf), stderr: stderr.trim() };
  } finally {
    clearTimeout(timer);
  }
}

export async function isGitRepo(dir: string, opts: { gitHelper?: boolean } = {}): Promise<boolean> {
  if (!existsSync(dir)) return false;
  const res = await git(["rev-parse", "--is-inside-work-tree"], dir, GIT_TIMEOUT_MS, opts);
  return res.ok && res.stdout === "true";
}

/**
 * Whether `dir` has uncommitted changes (staged, unstaged, or untracked).
 * Returns null when we can't tell — missing dir, not a git repo, or a git
 * command failure. Callers should treat null as "unknown" rather than false
 * so we never claim "clean" for a working tree we couldn't actually inspect.
 */
export async function hasUncommittedChanges(dir: string): Promise<boolean | null> {
  if (!existsSync(dir)) return null;
  if (!(await isGitRepo(dir))) return null;
  const res = await git(["status", "--porcelain"], dir);
  if (!res.ok) return null;
  return res.stdout.trim().length > 0;
}

/**
 * How many commits on `dir`'s HEAD would be pushed — i.e. haven't reached
 * the branch's remote yet. Three tiers, from most to least authoritative:
 *
 * 1. `@{u}..HEAD` — the branch has a configured upstream, so this is the
 *    literal "what would `git push` send" count. Success here is definitive.
 * 2. No upstream (the common case for a fresh `agetor/<id>-<slug>` branch
 *    that's never been pushed): fall back to `baseRef..HEAD` when a baseRef
 *    is known. A branch with no upstream has never been pushed, so every
 *    commit ahead of the base it was cut from is, by construction, unpushed.
 * 3. No upstream and no baseRef to compare against: return `0` rather than
 *    `null`. This is "unknown but not blocking" — we can't compute a real
 *    ahead count, but callers already have `hasChanges` to decide whether
 *    there's anything actionable, so a silent `0` is preferable to `null`
 *    forcing every caller to special-case "ahead is unknown."
 *
 * `null` is reserved for cases where we can't even attempt the comparison —
 * missing dir or not a git repo — mirroring `hasUncommittedChanges`'s
 * null-means-"couldn't inspect" contract.
 */
export async function getAheadCount(dir: string, baseRef: string | null): Promise<number | null> {
  if (!existsSync(dir)) return null;
  if (!(await isGitRepo(dir))) return null;

  const upstream = await git(["rev-list", "--count", "@{u}..HEAD"], dir);
  if (upstream.ok) {
    const count = Number.parseInt(upstream.stdout, 10);
    if (!Number.isNaN(count)) return count;
    return null;
  }

  // A "-"-leading ref would parse as a rev-list flag; skip the comparison
  // rather than trust upstream validation (mirrors gitPull's guard), falling
  // through to the unknown-but-not-blocking 0 below.
  if (baseRef && !baseRef.startsWith("-")) {
    const base = await git(["rev-list", "--count", `${baseRef}..HEAD`], dir);
    if (base.ok) {
      const count = Number.parseInt(base.stdout, 10);
      if (!Number.isNaN(count)) return count;
    }
    return null;
  }

  return 0;
}

export interface RemoteSyncState {
  hasUpstream: boolean;
  ahead: number | null;
  behind: number | null;
}

/**
 * Whether `dir`'s current branch has a configured upstream and, if so, how
 * many commits it is ahead/behind that upstream. Drives the "Open PR" gate —
 * a PR only makes sense once the branch exists on the remote and local HEAD
 * has nothing left to push.
 *
 * Deliberately local-only: no `fetch`/`ls-remote`, so this reflects the
 * remote-tracking ref as of the last fetch/push rather than the literal
 * current remote state. That's exactly right for "did my push already
 * land" — `git push` updates the local tracking ref synchronously, so
 * right after a push this is accurate with zero network latency.
 *
 * `hasUpstream: false` (both counts `null`) covers missing dir, not a git
 * repo, or no upstream configured for HEAD — "no upstream" is itself a
 * meaningful, definitive answer (unlike `getAheadCount`'s `null`-means-
 * "unknown" contract, there's no fallback tier here to attempt first).
 * A git failure on the count step (upstream resolved but `rev-list` failed)
 * degrades to `{hasUpstream: true, ahead: null, behind: null}` rather than
 * collapsing back to `hasUpstream: false` — the upstream unambiguously
 * exists, only the counts are unknown.
 */
export async function remoteSyncState(dir: string): Promise<RemoteSyncState> {
  const NO_UPSTREAM: RemoteSyncState = { hasUpstream: false, ahead: null, behind: null };
  if (!existsSync(dir)) return NO_UPSTREAM;
  if (!(await isGitRepo(dir))) return NO_UPSTREAM;

  const upstream = await git(["rev-parse", "--abbrev-ref", "@{u}"], dir);
  if (!upstream.ok || !upstream.stdout) return NO_UPSTREAM;

  // `--left-right --count @{u}...HEAD` prints "<behind>\t<ahead>" — commits
  // only reachable from @{u} (left) vs only reachable from HEAD (right).
  const counts = await git(["rev-list", "--left-right", "--count", "@{u}...HEAD"], dir);
  if (!counts.ok) return { hasUpstream: true, ahead: null, behind: null };

  const [behindRaw, aheadRaw] = counts.stdout.split(/\s+/);
  const behind = Number.parseInt(behindRaw ?? "", 10);
  const ahead = Number.parseInt(aheadRaw ?? "", 10);
  if (Number.isNaN(behind) || Number.isNaN(ahead)) {
    return { hasUpstream: true, ahead: null, behind: null };
  }
  return { hasUpstream: true, ahead, behind };
}

/**
 * The repo's default branch as a ref usable directly with `merge-base` /
 * `rev-parse` — `origin/main`-shaped when the remote advertises one, a bare
 * local `main`/`master` otherwise. Most to least authoritative:
 *
 * 1. `git rev-parse --abbrev-ref origin/HEAD` — the remote's advertised
 *    default (e.g. resolves to `origin/main`). Used verbatim when it
 *    succeeds and isn't the literal unresolved `origin/HEAD` (that string
 *    comes back when the symbolic ref exists but doesn't point anywhere
 *    useful, e.g. no remote configured).
 * 2. No `origin/HEAD` — try local `main`, then `master`, via
 *    `git show-ref --verify --quiet refs/heads/<b>` (exit 0 = branch exists).
 * 3. Neither resolves: return `null` rather than guessing.
 *
 * Callers must treat `null` as *unknown*, never as "there is no default
 * branch". Assumes `dir` is already known to be a git repo — the two callers
 * below both check first, so this doesn't re-spawn `isGitRepo`.
 */
async function resolveDefaultBranchRef(dir: string): Promise<string | null> {
  const originHead = await git(["rev-parse", "--abbrev-ref", "origin/HEAD"], dir);
  if (originHead.ok && originHead.stdout.length > 0 && originHead.stdout !== "origin/HEAD") {
    return originHead.stdout;
  }
  for (const candidate of ["main", "master"]) {
    const ref = await git(["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], dir);
    if (ref.ok) return candidate;
  }
  return null;
}

/**
 * Whether `dir`'s HEAD has already landed on the source repo's default
 * branch — i.e. is an ancestor of it, so the worktree's work is safe to
 * throw away. `null` means "couldn't determine" and must never be presented
 * as merged; callers should treat it as unknown, same contract as
 * `hasUncommittedChanges`/`getAheadCount`.
 *
 * Once `resolveDefaultBranchRef` picks a candidate, `git merge-base
 * --is-ancestor HEAD <default>` maps exit code 0 → `true` (HEAD is an
 * ancestor, i.e. merged), exit code 1 → `false` (diverged/not merged), and
 * any other exit code (git error) → `null`.
 *
 * Runs with `cwd` = `dir`; a linked worktree shares the source repo's refs
 * via its common git dir, so this resolves correctly without needing the
 * source repo's own path.
 */
export async function isMergedIntoDefaultBranch(dir: string): Promise<boolean | null> {
  if (!existsSync(dir)) return null;
  if (!(await isGitRepo(dir))) return null;

  const defaultBranch = await resolveDefaultBranchRef(dir);

  if (!defaultBranch || defaultBranch.startsWith("-")) return null;

  const res = await git(["merge-base", "--is-ancestor", "HEAD", defaultBranch], dir);
  if (res.exitCode === 0) return true;
  if (res.exitCode === 1) return false;
  return null;
}

export interface HeadBranchState {
  /** Short name of the branch `dir` currently has checked out (`main`,
   *  `feat/thing`). `null` on a detached HEAD, a missing dir, or a non-repo —
   *  all three mean "there is no branch to open a PR from". */
  branch: string | null;
  /** `branch` IS the repo's default branch, so a PR from it would degenerate
   *  to base == head. **`false` also covers "couldn't tell"** (no
   *  `origin/HEAD`, no local `main`/`master`) — the caller is a UI gate, and
   *  hiding the affordance on an unresolvable default is the worse failure:
   *  a bogus base == head PR is rejected loudly by GitHub with the branch
   *  pickers right there, whereas a silently missing button reads as the
   *  feature being broken. */
  isDefaultBranch: boolean;
}

/**
 * The branch `dir` is on and whether it's the repo default. Drives the "Create
 * PR" gate for `isolation: "none"` tasks, which have no agetor-managed
 * `task.branch` to key off — the user's own checkout is the head branch.
 *
 * Local-only (no network), same as `remoteSyncState`, since it's polled
 * alongside it every 5s per open run panel.
 */
export async function headBranchState(dir: string): Promise<HeadBranchState> {
  const NONE: HeadBranchState = { branch: null, isDefaultBranch: false };
  if (!existsSync(dir)) return NONE;
  if (!(await isGitRepo(dir))) return NONE;

  // `--abbrev-ref HEAD` prints the literal "HEAD" on a detached checkout.
  const head = await git(["rev-parse", "--abbrev-ref", "HEAD"], dir);
  if (!head.ok || !head.stdout || head.stdout === "HEAD") return NONE;
  const branch = head.stdout;

  const defaultRef = await resolveDefaultBranchRef(dir);
  if (!defaultRef) return { branch, isDefaultBranch: false };
  // `resolveDefaultBranchRef` returns a remote-qualified ref (`origin/main`)
  // in its first tier and a bare local name (`main`) in its second, so strip
  // one leading remote segment before comparing against a local branch name.
  const defaultName = defaultRef.startsWith("origin/") ? defaultRef.slice("origin/".length) : defaultRef;
  return { branch, isDefaultBranch: branch === defaultName };
}

/**
 * The branch `dir` currently has checked out, read straight from git
 * (`symbolic-ref`), distinguishing the three outcomes callers care about:
 *   • `{ ok: true, branch: "<name>" }` — on a named branch;
 *   • `{ ok: true, branch: null }`     — detached HEAD (nothing to record);
 *   • `{ ok: false, error }`           — the dir is missing, isn't a repo, or
 *                                         git failed/timed out (unknown).
 *
 * Unlike `headBranchState` this does no default-branch lookup and does not
 * collapse "detached" and "couldn't tell" into one value, so a refresh point
 * can decide to write `null` (detached) versus leave the stored value alone
 * (unknown). Never throws; 5 s timeout.
 */
export async function readCheckoutBranch(
  dir: string,
): Promise<{ ok: true; branch: string | null } | { ok: false; error: string }> {
  if (!existsSync(dir)) return { ok: false, error: `directory does not exist: ${dir}` };
  try {
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], dir, 5_000);
    if (head.ok) {
      return head.stdout ? { ok: true, branch: head.stdout } : { ok: true, branch: null };
    }
    // `--quiet` makes a detached HEAD exit 1 with no output; any other failure
    // (128 = not a repo / corrupt, a killed timeout, ...) is "unknown".
    if (head.exitCode === 1 && !head.stdout && !head.stderr) return { ok: true, branch: null };
    return { ok: false, error: head.stderr || head.stdout || `git exited ${head.exitCode}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The repo's default branch as a bare local name (`main`), or null when it
 * can't be resolved. Wraps `resolveDefaultBranchRef` (which can return the
 * remote-qualified `origin/main`) and strips the remote/refs prefix so the
 * result is comparable against a local branch name. `root` should be the repo
 * root (or any dir inside the repo). Never throws.
 *
 * Deliberately NOT process-cached (unlike `repoRoot`): a repo's default branch
 * can change mid-session (`git symbolic-ref refs/remotes/origin/HEAD`), and a
 * stale value in a teardown plan could delete the branch that is now the
 * default. Callers that resolve it once per repository per operation memoize
 * locally instead (`teardownBranchesForTask`).
 */
export async function resolveDefaultBranchName(root: string): Promise<string | null> {
  try {
    if (!existsSync(root)) return null;
    const ref = await resolveDefaultBranchRef(root);
    if (!ref) return null;
    const name = ref
      .replace(/^refs\/remotes\/origin\//, "")
      .replace(/^refs\/heads\//, "")
      .replace(/^origin\//, "");
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/** Why `planTeardownBranches` refused to delete a candidate branch. */
export interface TeardownBranchExclusion {
  branch: string;
  reason: "default-branch" | "pr-head" | "held-by-task";
}

/** Which input the second (non-task) branch name came from. */
export type TeardownBranchSource = "live" | "last-seen" | "task-branch" | "none";

/**
 * Pure planner for which git branches deleting a task should remove.
 *
 * Candidates are `taskBranch` (the branch agetor created — never for a PR-head
 * task, `branchSource: "existing"`, whose branch is the user's own) and, when
 * it is a different name, the branch the worktree is actually on: `liveBranch`
 * when readable, else the `lastSeen` value recorded on the task row. Any
 * candidate equal to the repo default (`defaultBranch`, or the literal
 * `main`/`master` when the default couldn't be resolved) or held by another
 * task (`heldByOthers`) is dropped and reported in `excluded` instead.
 *
 * Takes every other row's names as input rather than looking them up: this
 * module must not import `tasks` from db.ts (init cycle, see terminals.ts).
 */
export function planTeardownBranches(input: {
  taskBranch: string | null;
  branchSource: "created" | "existing" | null | undefined;
  liveBranch: string | null;
  lastSeen: string | null;
  defaultBranch: string | null;
  heldByOthers: Set<string>;
}): { branches: string[]; source: TeardownBranchSource; excluded: TeardownBranchExclusion[] } {
  const { taskBranch, branchSource, liveBranch, lastSeen, defaultBranch, heldByOthers } = input;
  const excluded: TeardownBranchExclusion[] = [];
  const candidates: string[] = [];
  const exclude = (branch: string, reason: TeardownBranchExclusion["reason"]): void => {
    if (!excluded.some((e) => e.branch === branch && e.reason === reason)) {
      excluded.push({ branch, reason });
    }
  };
  const consider = (branch: string): void => {
    const isDefault = defaultBranch !== null
      ? branch === defaultBranch
      : branch === "main" || branch === "master";
    if (isDefault) exclude(branch, "default-branch");
    else if (heldByOthers.has(branch)) exclude(branch, "held-by-task");
    else if (!candidates.includes(branch)) candidates.push(branch);
  };

  if (taskBranch) {
    if (branchSource === "existing") exclude(taskBranch, "pr-head");
    else consider(taskBranch);
  }

  // The "other" name: live wins over last-seen, and only counts when it is a
  // different branch from the task's own.
  let source: TeardownBranchSource = taskBranch ? "task-branch" : "none";
  const other = liveBranch ?? lastSeen;
  if (other && other !== taskBranch) {
    source = liveBranch ? "live" : "last-seen";
    consider(other);
  }

  return { branches: candidates, source, excluded };
}

// A directory's git top-level is stable for the lifetime of the process, so
// resolved roots are memoized — discovery (/agent-discovery) resolves the same
// workdir on every refresh and would otherwise spawn a `git rev-parse` for
// both the commands and the extensions pass. Only *successful* lookups are cached:
// a null (not-a-repo) result is left uncached so a mid-session `git init` is
// still picked up on the next call.
const repoRootCache = new Map<string, string>();

/** Cache keys are per caller authority: an app-resolved root cannot answer a non-app lookup (or vice versa). */
function repoRootCacheKey(dir: string, gitHelper: boolean): string {
  return `${gitHelper ? "app" : "direct"}\0${dir}`;
}

/**
 * macOS privacy denial of a git command on a removable volume (or another
 * protected folder). A disclaimed platform binary gets a silent EPERM from
 * TCC when the AgetorGit helper is not available or the user denied its
 * prompt; matching git's wording lets `listBranches` report the actionable
 * cause instead of pretending the repository has no branches.
 */
const GIT_ACCESS_DENIED_RE = /operation not permitted|permission denied|unable to read current working directory/i;

export function isGitAccessDeniedText(text: string): boolean {
  return GIT_ACCESS_DENIED_RE.test(text);
}

export function gitAccessDeniedMessage(
  detail?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = detail?.trim();
  const suffix = raw ? ` (Git: ${raw})` : "";
  if (platform === "darwin") {
    return `Git could not access this repository. If macOS blocked Git, allow Agetor access to Files & Folders — including Removable Volumes for an external disk — in System Settings → Privacy & Security, then try again.${suffix}`;
  }
  return `Git could not access this repository: permission denied.${suffix}`;
}

export class GitAccessError extends Error {
  constructor(detail?: string) {
    super(gitAccessDeniedMessage(detail));
    this.name = "GitAccessError";
  }
}

async function repoRootLookup(
  dir: string,
  opts: { fresh?: boolean; gitHelper?: boolean } = {},
): Promise<{ root: string | null; failure: GitResult | null }> {
  const gitHelper = opts.gitHelper ?? currentGitHelperAuthority();
  const cacheKey = repoRootCacheKey(dir, gitHelper);
  // A repository deleted after its first lookup must not keep answering from
  // the cache: every caller then runs git with that root as its cwd, and a
  // spawn in a missing cwd throws (ENOENT) instead of failing, which aborted
  // whole teardown jobs. Re-check the disk before trusting a cached root.
  if (!existsSync(dir)) {
    repoRootCache.delete(cacheKey);
    return { root: null, failure: null };
  }
  if (!opts.fresh) {
    const cached = repoRootCache.get(cacheKey);
    if (cached !== undefined) {
      if (existsSync(cached)) return { root: cached, failure: null };
      repoRootCache.delete(cacheKey);
    }
  }
  const res = await git(
    ["rev-parse", "--show-toplevel"],
    dir,
    GIT_TIMEOUT_MS,
    { gitHelper },
  );
  if (!res.ok) return { root: null, failure: res };
  repoRootCache.set(cacheKey, res.stdout);
  return { root: res.stdout, failure: null };
}

/**
 * Return the absolute path of the repo root for `dir`, or null if `dir`
 * isn't a git working tree. We base worktrees off the root, not subdirectories.
 */
export async function repoRoot(
  dir: string,
  opts: { gitHelper?: boolean } = {},
): Promise<string | null> {
  return (await repoRootLookup(dir, opts)).root;
}

export interface RepoMetadataPaths {
  root: string;
  gitDir: string;
  commonDir: string;
}

/**
 * Decode one path printed by `git rev-parse`: Git writes the path followed by
 * one LF. Strip only that terminator so trailing spaces and embedded newlines
 * survive; reject missing/NUL output and C-style quoted output, whose decoded
 * spelling would name a different path than the one we would probe.
 */
export function parseGitPathOutput(raw: string): string | null {
  if (!raw.endsWith("\n") || raw.includes("\0")) return null;
  const value = raw.slice(0, -1);
  if (value.length === 0) return null;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return null;
  return value;
}

type GitPathResult =
  | { kind: "ok"; value: string }
  | { kind: "none" }
  | { kind: "denied"; failure: GitResult }
  | { kind: "ambiguous" };

async function gitPathValue(
  args: string[],
  dir: string,
  opts: { gitHelper?: boolean },
): Promise<GitPathResult> {
  const res = await git(args, dir, GIT_TIMEOUT_MS, { ...opts, rawStdout: true });
  if (!res.ok) {
    const text = `${res.stderr}\n${res.stdout}`;
    return isGitAccessDeniedText(text) ? { kind: "denied", failure: res } : { kind: "none" };
  }
  const value = parseGitPathOutput(res.stdout);
  return value === null ? { kind: "ambiguous" } : { kind: "ok", value };
}

/**
 * The filesystem roots a git command for `dir` may read: the checkout root,
 * its (worktree-specific) git dir and the shared common dir. Each path is
 * resolved by its own `rev-parse` invocation with raw stdout so path bytes and
 * field boundaries are preserved. A linked worktree's `.git` pointer can leave
 * the authorized directory for a protected backing repository; the CLI path
 * gate probes these resolved paths before branch listing so AgetorGit's grant
 * cannot disclose refs outside the caller's permitted tree.
 */
export async function repoMetadataPaths(
  dir: string,
  opts: { gitHelper?: boolean } = {},
): Promise<RepoMetadataPaths | null> {
  if (!existsSync(dir)) return null;
  const values: string[] = [];
  for (const flag of ["--show-toplevel", "--git-dir", "--git-common-dir"]) {
    const result = await gitPathValue(
      ["rev-parse", "--path-format=absolute", flag],
      dir,
      opts,
    );
    if (result.kind === "denied") throw new GitAccessError(result.failure.stderr || result.failure.stdout);
    if (result.kind === "ambiguous") throw new GitAccessError("ambiguous repository metadata path output");
    if (result.kind === "none") return null;
    values.push(result.value);
  }
  return {
    root: path.resolve(dir, values[0]!),
    gitDir: path.resolve(dir, values[1]!),
    commonDir: path.resolve(dir, values[2]!),
  };
}

/**
 * Git directories that live OUTSIDE `cwd` and therefore must be granted to a
 * codex `workspace-write` sandbox's writable roots for `git commit` (and any
 * other ref/object-writing command) to succeed.
 *
 * For a linked worktree, `cwd`'s `.git` is a *file* pointing at
 * `<source-repo>/.git/worktrees/<id>`, and the objects + refs a commit writes
 * live in the shared `<source-repo>/.git` (the "common dir") — entirely
 * outside the worktree root that codex makes writable by default. Without this,
 * codex's sandbox blocks the write and `git commit` fails inside an agetor
 * worktree. The per-worktree gitdir is a child of the common dir, so a single
 * writable root at the common dir covers both. (The same logic also covers an
 * isolation=none task whose workdir is a subdirectory of the repo, where
 * `.git` sits above the writable cwd.)
 *
 * Returns the absolute git common dir when it isn't contained in `cwd`;
 * returns `[]` for an ordinary checkout where `.git` already sits inside the
 * writable cwd, or when `cwd` isn't a git repo / git is unavailable
 * (non-throwing — callers just get no extra roots).
 *
 * Multi-repository workspaces (issue #291,
 * docs/architecture/multi-repo-tasks.md): the agent's cwd is the task
 * workspace root, which is NOT itself a git checkout — it holds one linked
 * worktree per repository, whose shared `.git` lives in each source repo. A
 * bare `git rev-parse` there fails, so the caller passes the task's own
 * repository checkouts (`workspaceRepos`, from the task row, never from the
 * disk). A checkout's common dir is granted only when it is exactly the
 * common dir of the source repository the entry names; nothing is discovered
 * by scanning the cwd. Scanning let an agent plant a child checkout whose
 * `.git` lives anywhere (`git init --separate-git-dir`, a `git worktree add`
 * of some other repo) and get full access on its next turn, and it read the
 * workspace in-process (D25). No `workspaceRepos` on a non-git cwd → `[]`.
 *
 * Async, via the file's shared `git()` helper (`Bun.spawn` + its own 5s
 * timeout here) rather than a sync `child_process.spawnSync` — the codex
 * spawn paths this feeds (`buildCodexCommand` → `spawnAgent`) run on the same
 * thread that serves `Bun.serve` + the whole orchestrator, so a sync fork
 * would stall every concurrent HTTP/SSE connection for the life of the git
 * call. `--path-format=absolute` (git ≥ 2.31) yields an absolute path
 * directly; the `path.resolve` is belt-and-suspenders for any git that
 * ignores the flag.
 *
 * Containment is checked against the realpath'd cwd: git canonicalizes symlinks
 * in the path it reports (e.g. `/tmp` → `/private/tmp` on macOS), so comparing
 * the reported common dir against a non-canonical `cwd` would otherwise flag an
 * ordinary `.git`-inside-cwd checkout as "outside" and add a redundant root.
 */
export async function gitWritableRoots(
  cwd: string,
  workspaceRepos?: ReadonlyArray<{ worktreePath: string; repoPath: string }>,
): Promise<string[]> {
  const self = await gitCommonDirOutside(cwd);
  if (self !== null) return self ? [self] : [];
  if (!workspaceRepos || workspaceRepos.length === 0) return [];
  const found = await mapBounded([...workspaceRepos], MULTI_REPO_CONCURRENCY, async (entry) => {
    // Only the task's own checkouts under its own workspace qualify.
    if (!entry.worktreePath || !entry.repoPath) return null;
    if (path.resolve(entry.worktreePath) === path.resolve(cwd)) return null;
    if (!lexicallyInsideRoot(cwd, entry.worktreePath)) return null;
    let root: string | null = null;
    try { root = await repoRoot(entry.repoPath); } catch { root = null; }
    if (!root) return null;
    const source = await gitCommonDirOf(root);
    if (!source) return null;
    const checkout = await checkoutCommonDir(entry.worktreePath);
    return checkout !== null && checkout === source ? source : null;
  });
  return [...new Set(found.filter((r): r is string => r !== null))];
}

/**
 * The common dir of `cwd`'s checkout when it lives OUTSIDE `cwd`, `""` when
 * the checkout's `.git` is already inside (no extra root needed), or `null`
 * when `cwd` isn't a git checkout / git is unavailable.
 */
async function gitCommonDirOutside(cwd: string): Promise<string | "" | null> {
  let res: GitResult;
  try {
    res = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, 5_000);
  } catch {
    // `git()` itself can throw synchronously (`Bun.spawn` throws on a
    // missing `git` binary or a `cwd` that no longer exists) even though
    // THIS function's own contract is non-throwing — a codex spawn on a host
    // without git must proceed unescalated, not hard-fail. Same outcome as
    // every other "can't tell" branch.
    return null;
  }
  if (!res.ok) return null;
  const out = res.stdout;
  if (!out) return null;
  const commonDir = path.resolve(cwd, out);
  // A task's directory is resolved only by task-dir-fs (a disclaimed child). Unresolvable (missing): compare as-is.
  const realCwd = (await taskDirRealpath(cwd)) ?? cwd;
  const rel = path.relative(realCwd, commonDir);
  const insideCwd = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  return insideCwd ? "" : commonDir;
}

/**
 * The absolute git common dir of the repository at `dir`, as git reports it
 * (`--path-format=absolute` canonicalizes symlinks, so two answers compare as
 * plain strings). `null` when `dir` isn't a repository or git failed. Never
 * throws.
 */
async function gitCommonDirOf(dir: string): Promise<string | null> {
  try {
    const res = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir, 5_000);
    if (!res.ok || !res.stdout || res.stdout.includes("\n")) return null;
    return path.resolve(dir, res.stdout);
  } catch {
    return null;
  }
}

/**
 * The canonical form of a path under `WORKTREES_DIR`, built from the
 * realpath of `WORKTREES_DIR` (agetor's own directory) plus the lexical tail,
 * so nothing inside a task's directory is resolved in-process (D25). Paths
 * outside `WORKTREES_DIR` (tests, legacy rows) are resolved best-effort by
 * task-dir-fs. `.native` here and there also expands Windows 8.3 short names
 * (`RUNNER~1`), which git always reports in the long form.
 */
async function canonicalCheckoutPath(dir: string): Promise<string> {
  const abs = path.resolve(dir);
  if (lexicallyInsideRoot(WORKTREES_DIR, abs)) {
    let base = WORKTREES_DIR;
    try { base = realpathSync.native(WORKTREES_DIR); } catch { /* not created yet */ }
    return path.join(base, path.relative(path.resolve(WORKTREES_DIR), abs));
  }
  return (await taskDirRealpath(abs)) ?? abs;
}

/**
 * The git common dir of the checkout whose top level is exactly `dir`, or
 * `null` when `dir` is not the top of a readable checkout (not a repo, a
 * subdirectory of some other checkout, a symlink to one, a broken or
 * unreadable `.git`, git failing). Git runs in a child (`git()` → `coreSpawn`),
 * so the checkout's own `.git` pointer is never read in-process.
 *
 * Used to prove a directory is a checkout OF a given repository by comparing
 * this against {@link gitCommonDirOf} of that repository: a linked worktree, a
 * worktree of a bare repository and a checkout whose repository is itself a
 * linked worktree all share their source's common dir, which a parse of the
 * `.git` pointer's path shape cannot tell apart. Never throws.
 */
async function checkoutCommonDir(dir: string): Promise<string | null> {
  let res: GitResult;
  try {
    res = await git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], dir, 5_000);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const lines = res.stdout.split("\n");
  if (lines.length !== 2 || !lines[0] || !lines[1]) return null;
  if (path.resolve(lines[0]) !== (await canonicalCheckoutPath(dir))) return null;
  return path.resolve(dir, lines[1]);
}

/** True when `dir` is the top of a checkout of the repository whose common dir is `sourceCommonDir`. */
async function isCheckoutOfRepo(dir: string, sourceCommonDir: string | null): Promise<boolean> {
  if (!sourceCommonDir) return false;
  return (await checkoutCommonDir(dir)) === sourceCommonDir;
}

/**
 * Resolve a ref (branch name, tag, "HEAD", or partial sha) to a full 40-char sha
 * relative to `dir`. Returns null if `dir` isn't a git repo or the ref doesn't
 * exist — callers turn that into a user-facing error.
 */
export async function resolveRef(dir: string, ref: string): Promise<string | null> {
  const res = await git(["rev-parse", "--verify", `${ref}^{commit}`], dir);
  if (!res.ok) return null;
  return /^[0-9a-f]{40}$/.test(res.stdout) ? res.stdout : null;
}

/**
 * The branch NAME a requested base ref resolves to at task creation, recorded
 * as `Task.baseBranch` so Create all PRs can target it later (the pinned sha is
 * `baseRef`). `develop` and `refs/heads/develop` give `develop`;
 * `origin/release/1.2` gives `release/1.2`; a tag, a sha, a missing ref, a name
 * that isn't a valid branch name, or a leading `-` (never passed to git) give
 * null. `HEAD` gives the checked-out branch, but only when its remote-tracking
 * ref (the upstream remote, else `origin`) exists locally: a purely local
 * branch can't be a PR base, and nothing here touches the network. A picked
 * branch that exists only locally is recorded and reported at PR time.
 */
/**
 * The branch HEAD points at, or null when detached or not a valid branch name.
 * Reads the FULL symbolic ref and strips exactly `refs/heads/`: `--short`
 * answers `heads/<name>` when a tag shares the branch's name, which names no
 * branch.
 */
async function checkedOutBranch(dir: string): Promise<string | null> {
  const cur = await git(["symbolic-ref", "--quiet", "HEAD"], dir);
  const full = cur.ok ? cur.stdout.trim() : "";
  if (!full.startsWith("refs/heads/")) return null;
  const name = full.slice("refs/heads/".length);
  return name && validateBranchName(name).ok ? name : null;
}

/** `name` when its remote-tracking ref (its upstream's remote, else origin) exists, else null. */
async function branchIfOnRemote(dir: string, name: string): Promise<string | null> {
  const upstream = await git(["config", "--get", `branch.${name}.remote`], dir);
  const remote = upstream.ok && upstream.stdout.trim() && upstream.stdout.trim() !== "." ? upstream.stdout.trim() : "origin";
  const has = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${name}^{commit}`], dir);
  return has.ok ? name : null;
}

/**
 * The pinned base sha and the recorded base branch name for a task created
 * from `requestedRef`, both from ONE identity. For `HEAD` the checked-out
 * branch is read once and both the sha (`refs/heads/<name>`) and the name come
 * from it, so a checkout that changes mid-create can't pair one branch's
 * commit with another branch's name. A detached HEAD pins its commit with no
 * name; a tag or sha keeps `baseBranch: null` (see `resolveBaseBranchName`).
 */
export async function resolveBaseRefAndBranch(
  dir: string,
  requestedRef: string,
): Promise<{ sha: string | null; baseBranch: string | null }> {
  const ref = requestedRef.trim();
  if (ref === "HEAD") {
    const name = await checkedOutBranch(dir);
    if (!name) return { sha: await resolveRef(dir, "HEAD"), baseBranch: null };
    const sha = await resolveRef(dir, `refs/heads/${name}`);
    return { sha, baseBranch: sha ? await branchIfOnRemote(dir, name) : null };
  }
  const sha = await resolveRef(dir, ref);
  return { sha, baseBranch: sha ? await resolveBaseBranchName(dir, ref) : null };
}

export async function resolveBaseBranchName(dir: string, requestedRef: string): Promise<string | null> {
  const ref = requestedRef.trim();
  if (!ref || ref.startsWith("-")) return null;
  if (ref === "HEAD") {
    const name = await checkedOutBranch(dir);
    return name ? await branchIfOnRemote(dir, name) : null;
  }
  const res = await git(["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", ref], dir);
  if (!res.ok) return null;
  const full = res.stdout.split("\n")[0]?.trim() ?? "";
  let name: string | null = null;
  if (full.startsWith("refs/heads/")) name = full.slice("refs/heads/".length);
  else if (full.startsWith("refs/remotes/")) {
    // refs/remotes/<remote>/<branch…>: the remote name is one path segment.
    const rest = full.slice("refs/remotes/".length);
    const slash = rest.indexOf("/");
    name = slash > 0 ? rest.slice(slash + 1) : null;
  }
  if (!name || name === "HEAD" || !validateBranchName(name).ok) return null;
  return name;
}

/**
 * Whether `startTask` should lazily pin the task-level `baseRef` from the
 * task's own `workdir` after preparing it. Multi-repository rows (issue #291)
 * deliberately have no scalar `baseRef` — each entry pins its own — and their
 * `worktreePath` is the non-git workspace root, so resolving HEAD there would
 * spawn a `git rev-parse` that is guaranteed to fail and is then discarded on
 * every start/retry. Extracted so the decision is unit-tested directly.
 */
export function shouldLazyPinBaseRef(
  baseRef: string | null | undefined,
  prepared: Pick<PreparedWorkdir, "worktreePath" | "repositories">,
): boolean {
  // `prepared.repositories` is present exactly when the multi path ran (one
  // entry included, for a multi task with repositories removed down to one).
  if (prepared.repositories) return false;
  return !baseRef && Boolean(prepared.worktreePath);
}

/**
 * Fill in any per-repository `baseRef` that was never pinned (a row created
 * before a path was a git repository, or a hand-edited/legacy row). The
 * single-repository lazy pin reads the task's own `workdir`; a multi row has
 * no such scalar, so each entry resolves against its own path — the same
 * commit `prepareRepoWorktree` used for that repository's worktree.
 *
 * Returns a new array (entries with an existing pin are passed through
 * unchanged). A repository whose HEAD can't be resolved keeps its null
 * `baseRef` rather than failing the caller, matching the single-repo pin.
 */
export async function pinMissingRepositoryBaseRefs(
  repos: TaskRepository[],
): Promise<TaskRepository[]> {
  // Bounded like every other per-repository fan-out: one `git rev-parse` per
  // unpinned entry, at most MULTI_REPO_CONCURRENCY at once.
  return mapBounded(repos, MULTI_REPO_CONCURRENCY, async (repo) => {
    if (repo.baseRef) return repo;
    let sha: string | null = null;
    try {
      sha = await resolveRef(repo.path, "HEAD");
    } catch {
      // Missing/deleted repository, or git itself unavailable: keep the null
      // pin like the single-repository lazy pin does.
    }
    return sha ? { ...repo, baseRef: sha } : repo;
  });
}

/**
 * List branches at `dir`, sorted by most recent commit first. Includes both
 * local branches (`refs/heads/…`) and remote-tracking branches (`refs/remotes/<remote>/…`),
 * so a fresh clone with only `main` checked out still surfaces every `origin/*`
 * branch in the picker.
 *
 * Dedup rule: when a local and a remote-tracking branch share the same short
 * name (e.g. `main` and `origin/main`), only the local one is kept — the
 * pinned-base sha will resolve identically and we don't want two visually
 * indistinguishable rows.
 *
 * Branches created by agetor itself (under `refs/heads/agetor/…`) are excluded
 * so the picker shows the user's own branches, not the per-task ones we manage.
 * The branch currently checked out in `dir` (if any) is flagged so the UI can
 * float it to the top regardless of recency. `HEAD` pointer aliases such as
 * `origin/HEAD` are skipped.
 */
export async function listBranches(
  dir: string,
  opts?: { exclude?: Set<string>; repo?: RepoMetadataPaths; gitHelper?: boolean },
): Promise<BranchInfo[]> {
  const exclude = opts?.exclude;
  let root: string;
  let gitOpts: GitOptions = opts?.gitHelper === undefined ? {} : { gitHelper: opts.gitHelper };
  if (opts?.repo) {
    // Caller already resolved and gated these paths; pin ref/HEAD reads to
    // them so a later .git change cannot redirect the enumeration.
    root = opts.repo.root;
    gitOpts = {
      ...gitOpts,
      env: { GIT_DIR: opts.repo.gitDir, GIT_COMMON_DIR: opts.repo.commonDir },
    };
  } else {
    const lookup = await repoRootLookup(dir, { fresh: true, gitHelper: opts?.gitHelper });
    if (!lookup.root) {
      const failure = lookup.failure;
      if (failure && isGitAccessDeniedText(`${failure.stderr}\n${failure.stdout}`)) {
        throw new GitAccessError(failure.stderr || failure.stdout);
      }
      return [];
    }
    root = lookup.root;
  }
  const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root, GIT_TIMEOUT_MS, gitOpts);
  const currentName = head.ok ? head.stdout : null;
  // Tab-separated to keep parsing simple — branch names can't contain tabs.
  // `%(HEAD)` marks the current branch with `*`. Querying both heads and
  // remotes in one pass keeps the sort stable. `%(upstream:short)` /
  // `%(upstream:track)` give the configured upstream + a "[ahead N, behind M]"
  // string, computed locally against the remote-tracking ref (no network), so
  // the behind/ahead counts reflect the last fetch.
  const res = await git(
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname)\t%(refname:short)\t%(committerdate:unix)\t%(upstream:short)\t%(upstream:track)",
      "refs/heads/",
      "refs/remotes/",
    ],
    root,
    GIT_TIMEOUT_MS,
    gitOpts,
  );
  if (!res.ok) {
    if (isGitAccessDeniedText(`${res.stderr}\n${res.stdout}`)) {
      throw new GitAccessError(res.stderr || res.stdout);
    }
    return [];
  }

  // First pass: collect the local head short-names. A remote-tracking ref is
  // only surfaced when it has no local counterpart — and we decide that up front
  // rather than via first-seen dedup because `--sort=-committerdate` can place a
  // remote ref AHEAD of its own local branch when the local branch is behind.
  // First-seen dedup would then keep `origin/main` and drop local `main`,
  // mislabeling the row as remote (losing its `current`/`behind`/`upstream`).
  const localNames = new Set<string>();
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    if (
      parts[0]!.startsWith("refs/heads/") &&
      !parts[1]!.startsWith(LEGACY_BRANCH_PREFIX) &&
      !exclude?.has(parts[1]!)
    ) {
      localNames.add(parts[1]!);
    }
  }

  const seenRemote = new Set<string>();
  const branches: BranchInfo[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const fullRef = parts[0]!;
    const shortName = parts[1]!;
    const ts = Number(parts[2]) * 1000;
    // `for-each-ref` emits all 4 trailing tabs, so these fields are always
    // present (possibly empty). split("\t") keeps trailing empties.
    const upstreamShort = parts[3] ?? "";
    const track = parts[4] ?? "";
    const isRemote = fullRef.startsWith("refs/remotes/");
    if (isRemote) {
      // `origin/HEAD -> origin/main` shows up as a pointer alias; the real
      // `origin/main` row already covers it.
      if (shortName.endsWith("/HEAD")) continue;
      // Strip the `<remote>/` prefix to compare against local names + other
      // remotes (so `origin/main` and a local `main` don't both show).
      const bare = shortName.replace(/^[^/]+\//, "");
      if (localNames.has(bare)) continue; // a local branch with this name wins
      if (seenRemote.has(bare)) continue; // first remote-tracking ref wins among remotes
      seenRemote.add(bare);
    } else {
      // Branches agetor manages itself aren't the user's own — hide them. Local
      // short-names are unique, so no further dedup is needed for heads. Legacy
      // per-task branches carry the `agetor/` prefix; custom-nomenclature ones
      // (feature/…, fix/…) are recognized via the caller-supplied `exclude` set
      // of pinned task branches.
      if (shortName.startsWith(LEGACY_BRANCH_PREFIX)) continue;
      if (exclude?.has(shortName)) continue;
    }
    // Upstream tracking. Only meaningful for local branches with a configured
    // upstream that still exists. `track` looks like "[ahead 2, behind 3]",
    // "[behind 1]", "[gone]", or "" (in sync). An empty `upstreamShort` means
    // no upstream is set; "[gone]" means the upstream ref was deleted — both
    // leave the counts null ("can't compare") rather than 0 ("up to date").
    let upstream: string | null = null;
    let ahead: number | null = null;
    let behind: number | null = null;
    if (!isRemote && upstreamShort && track !== "[gone]") {
      upstream = upstreamShort;
      ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
    }
    branches.push({
      name: shortName,
      committedAt: Number.isFinite(ts) ? ts : 0,
      current: !isRemote && shortName === currentName,
      remote: isRemote,
      upstream,
      ahead,
      behind,
    });
  }
  return branches;
}

/**
 * Fetch every remote for the repo containing `dir`, pruning deleted
 * remote-tracking refs so the branch picker mirrors the remote exactly. After
 * this resolves, `listBranches` surfaces any newly-fetched `origin/*` branches.
 *
 * Network-bound, so it gets a longer budget than the default 30 s git()
 * timeout. A repo with no remotes succeeds with no output. Returns
 * `{ ok: false, error }` when `dir` isn't a git repo or the fetch failed — the
 * stderr (where git writes auth/network errors) is surfaced for the UI.
 */
export async function gitFetch(
  dir: string,
  opts: { caller?: ApiCaller | null } = {},
): Promise<{ ok: boolean; error?: string }> {
  const gitOpts: GitOptions = { gitHelper: opts.caller === "app" };
  const root = await repoRoot(dir, { gitHelper: opts.caller === "app" });
  if (!root) return { ok: false, error: "not a git repository" };
  const res = await git(["fetch", "--all", "--prune"], root, 120_000, gitOpts);
  if (!res.ok) return { ok: false, error: res.stderr || `git fetch failed (exit ${res.exitCode})` };
  return { ok: true };
}

/**
 * Fetch a single branch from `origin` into `dir`'s repo — a targeted refresh
 * used before resolving or checking out a pre-existing branch (e.g. a PR's
 * head branch), so `origin/<branch>` reflects the remote even if it was
 * pushed after the last full fetch. Unlike `gitFetch` (`--all --prune`), this
 * touches only the one ref. Callers treat this as best-effort — the ref may
 * already exist locally, so a failure here isn't necessarily fatal.
 */
export async function fetchBranch(dir: string, branch: string): Promise<{ ok: boolean; error?: string }> {
  if (branch.startsWith("-")) return { ok: false, error: `invalid branch name: ${branch}` };
  const root = await repoRoot(dir);
  if (!root) return { ok: false, error: "not a git repository" };
  const res = await git(["fetch", "origin", branch], root, 120_000);
  if (!res.ok) return { ok: false, error: res.stderr || `git fetch failed (exit ${res.exitCode})` };
  return { ok: true };
}

/**
 * The ref a task starts from when it should start from what the team has, not
 * from what the user has checked out: `branch` (null: the default branch) as
 * `origin` has it now. Without a remote, or when it can't be reached, it is
 * the copy this computer has, and `note` says so.
 */
export async function freshBase(dir: string, branch: string | null): Promise<{ ref: string; note: string | null }> {
  const root = (await repoRoot(dir)) ?? dir;
  const name = branch?.trim().replace(/^origin\//, "") || (await resolveDefaultBranchName(root));
  if (!name) return { ref: "HEAD", note: "its default branch isn't known, so the task starts from the branch it has checked out" };
  if (!(await git(["remote", "get-url", "origin"], root)).ok) {
    return { ref: name, note: `it has no remote, so the task starts from the local ${name}` };
  }
  const fetched = await fetchBranch(root, name);
  const tracked = await resolveRef(root, `refs/remotes/origin/${name}`);
  return {
    ref: tracked ? `origin/${name}` : name,
    note: fetched.ok ? null : `${name} could not be fetched, so the task starts from the copy this computer has`,
  };
}

/**
 * Fast-forward a single local `branch` in the repo containing `dir` to its
 * upstream. Always fast-forward-only, so a pull never creates a merge commit or
 * leaves conflicts in the user's repo — a diverged branch fails with a clear
 * message instead.
 *
 * Two cases:
 *  - `branch` is the branch checked out at the repo root → `git pull --ff-only`
 *    (fetches its upstream and fast-forwards in place, updating tracking refs).
 *  - `branch` is any other local branch → refresh its remote-tracking ref over
 *    the network, then fast-forward the local ref from it *without* a checkout.
 *
 * Network-bound, so it gets the same longer budget as `gitFetch`. Returns
 * `{ ok: false, error }` when `dir` isn't a git repo, the branch has no
 * upstream, the fetch failed, or the branch has diverged (non-ff). The stderr
 * (where git writes auth/network/ff errors) is surfaced for the UI.
 */
export async function gitPull(
  dir: string,
  branch: string,
  opts: { caller?: ApiCaller | null } = {},
): Promise<{ ok: boolean; error?: string }> {
  // Defense-in-depth: branch names from listBranches can never start with "-"
  // (git's ref-format rules forbid it), but guard anyway so a "-"-leading value
  // can't be read as a flag by the git invocations below. (We avoid git's
  // `--end-of-options` here because `git rev-parse` echoes it back into stdout
  // rather than consuming it, which would corrupt the upstream parse.)
  if (branch.startsWith("-")) return { ok: false, error: `invalid branch name: ${branch}` };
  const gitOpts: GitOptions = { gitHelper: opts.caller === "app" };
  const root = await repoRoot(dir, { gitHelper: opts.caller === "app" });
  if (!root) return { ok: false, error: "not a git repository" };

  const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], root, 5_000, gitOpts);
  const current = head.ok ? head.stdout : null;

  if (branch === current) {
    // Checked-out branch: fetch + fast-forward in place (also updates tracking refs).
    const res = await git(["pull", "--ff-only"], root, 120_000, gitOpts);
    if (!res.ok) return { ok: false, error: res.stderr || res.stdout || `git pull failed (exit ${res.exitCode})` };
    return { ok: true };
  }

  // Non-checked-out local branch: resolve its upstream, refresh the tracking ref
  // from the network, then fast-forward the local ref from the tracking ref.
  const up = await git(["rev-parse", "--abbrev-ref", `${branch}@{upstream}`], root, 5_000, gitOpts);
  if (!up.ok) return { ok: false, error: `"${branch}" has no upstream to pull from` };
  const upstream = up.stdout; // e.g. "origin/main"
  const slash = upstream.indexOf("/");
  if (slash < 0) return { ok: false, error: `"${branch}" has an unexpected upstream "${upstream}"` };
  const remote = upstream.slice(0, slash);
  const remoteBranch = upstream.slice(slash + 1);

  // Update refs/remotes/<remote>/<remoteBranch> from the network.
  const fetched = await git(["fetch", remote, remoteBranch], root, 120_000, gitOpts);
  if (!fetched.ok) return { ok: false, error: fetched.stderr || `git fetch failed (exit ${fetched.exitCode})` };

  // `git fetch .` from the local repo is fast-forward-only — it refuses a non-ff
  // update, which is exactly the divergence guard we want. Fast-forwarding from
  // the freshly-updated tracking ref keeps the behind indicator honest afterwards
  // (a direct `<remoteBranch>:<branch>` fetch would leave the tracking ref stale).
  const ff = await git(
    ["fetch", ".", `refs/remotes/${remote}/${remoteBranch}:refs/heads/${branch}`],
    root,
    10_000,
    gitOpts,
  );
  if (!ff.ok) {
    return { ok: false, error: ff.stderr || `"${branch}" has diverged from ${upstream}; fast-forward not possible` };
  }
  return { ok: true };
}

/**
 * Push a local `branch` to the repo's remote and set its upstream, so a branch
 * that only exists locally (e.g. an agetor worktree branch) can be turned into a
 * pull request. The target remote is the branch's existing upstream remote if it
 * has one, else `origin`, else the first configured remote.
 *
 * Network-bound, so it gets the same longer budget as `gitFetch`/`gitPull`.
 * Returns `{ ok: false, error }` when `dir` isn't a git repo, has no remote, or
 * the push failed (rejected, auth, network) — the git stderr is surfaced for the
 * UI. On success, `remote` names the remote the branch was pushed to.
 */
export async function gitPush(
  dir: string,
  branch: string,
  opts: { caller?: ApiCaller | null } = {},
): Promise<{ ok: boolean; error?: string; remote?: string }> {
  // Defense-in-depth against a "-"-leading value being read as a git flag,
  // mirroring gitPull's guard.
  if (branch.startsWith("-")) return { ok: false, error: `invalid branch name: ${branch}` };
  const gitOpts: GitOptions = { gitHelper: opts.caller === "app" };
  const root = await repoRoot(dir, { gitHelper: opts.caller === "app" });
  if (!root) return { ok: false, error: "not a git repository" };

  const remote = await pushRemote(root, branch, gitOpts);
  if (!remote) return { ok: false, error: "no git remote configured to push to" };

  // `--set-upstream` so subsequent PR creation and the behind indicator have a
  // tracking ref to work against. The leading-dash guard above is what keeps the
  // branch arg from being read as a flag (git push has no `--end-of-options`).
  const res = await git(["push", "--set-upstream", remote, branch], root, 120_000, gitOpts);
  if (!res.ok) return { ok: false, error: res.stderr || res.stdout || `git push failed (exit ${res.exitCode})` };
  return { ok: true, remote };
}

/** The branch's existing upstream remote, else `origin`, else the first configured one. Null: there is none. */
async function pushRemote(root: string, branch: string, gitOpts: GitOptions = {}): Promise<string | null> {
  const up = await git(["rev-parse", "--abbrev-ref", `${branch}@{upstream}`], root, 5_000, gitOpts);
  if (up.ok && up.stdout.includes("/")) return up.stdout.slice(0, up.stdout.indexOf("/"));
  const remotes = await git(["remote"], root, 5_000, gitOpts);
  const list = remotes.ok ? remotes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
  return list.includes("origin") ? "origin" : (list[0] ?? null);
}

/** Whether the repository holds a commit, whoever made it. */
export const hasCommit = async (dir: string, sha: string): Promise<boolean> =>
  /^[0-9a-f]{7,64}$/i.test(sha) && (await git(["cat-file", "-e", `${sha}^{commit}`], dir)).ok;

/**
 * How many commits the checkout in `dir` has that `sha` lacks, without merges, those of the default branch, and those
 * `sha` has in another form (a host can rebase a branch before it merges it). Null when that can't be told: `sha` is not
 * here, and `origin` doesn't give it.
 */
export async function commitsSince(dir: string, sha: string): Promise<number | null> {
  if (!(await hasCommit(dir, sha)) && !(/^[0-9a-f]{40,64}$/i.test(sha) && (await fetchBranch(dir, sha)).ok)) return null;
  const list = async (...args: string[]): Promise<string[] | null> => {
    const res = await git(["rev-list", "--no-merges", ...args], dir);
    return res.ok ? res.stdout.split("\n").filter(Boolean) : null;
  };
  const own = await list("--cherry-pick", "--right-only", `${sha}...HEAD`);
  if (!own || own.length === 0) return own && 0;
  const base = await resolveDefaultBranchRef(dir);
  const notOnBase = base ? await list("HEAD", "--not", base, "--") : own;
  return notOnBase && own.filter((c) => notOnBase.includes(c)).length;
}

/** Whether a branch was ever pushed from here or fetched, as far as this repository knows. */
export async function isOnRemote(dir: string, branch: string): Promise<boolean> {
  const res = await git(["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/*/${branch}`], dir);
  return res.ok && res.stdout.trim() !== "";
}

/** Delete a branch on the remote `gitPush` would push it to. The local one stays. */
export async function gitDeleteRemoteBranch(dir: string, branch: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (branch.startsWith("-")) return { ok: false, error: `invalid branch name: ${branch}` };
  const root = await repoRoot(dir);
  const remote = root && (await pushRemote(root, branch));
  if (!root || !remote) return { ok: false, error: "no git remote configured to delete it from" };
  const res = await git(["push", remote, "--delete", `refs/heads/${branch}`], root, 120_000);
  return res.ok ? { ok: true } : { ok: false, error: res.stderr || res.stdout || `git push failed (exit ${res.exitCode})` };
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";
}

export function branchName(task: Pick<Task, "id" | "title">): string {
  return `${LEGACY_BRANCH_PREFIX}${task.id.replace(/-/g, "").slice(0, 12)}-${slugify(task.title)}`;
}

/**
 * Whether a failed `git worktree add` means "that branch name is taken" — a
 * create-time uniqueness race we can recover from by re-pinning. Git words it
 * differently depending on which add form was used:
 *   • `worktree add <path> <branch>`    → "'X' is already used by worktree at …"
 *                                          (older git: "is already checked out at …")
 *   • `worktree add -b <branch> <path>` → "a branch named 'X' already exists"
 *
 * Deliberately excludes `"'<path>' already exists"` — a stale worktree directory,
 * where renaming the branch would not help and the error should surface as-is.
 */
export function isBranchNameTakenError(output: string): boolean {
  return /is already used by worktree|already checked out|a branch named .* already exists/i
    .test(output);
}

/**
 * Return a branch name based on `desired` that is free within the repo at
 * `root`: not already a local branch AND not in `taken` (the set of names
 * pinned on other task rows, which may not exist as refs yet because branches
 * are created lazily at start-time). Appends `-2`, `-3`, … until a free name
 * is found. Guards against two tasks with the same title+type — and therefore
 * the same computed name — colliding on one branch.
 */
export async function ensureUniqueBranch(
  root: string,
  desired: string,
  taken: Set<string>,
): Promise<string> {
  const free = async (name: string): Promise<boolean> => {
    if (taken.has(name)) return false;
    const res = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], root, 5_000);
    return !res.ok; // rev-parse fails (non-zero) when the ref doesn't exist
  };
  if (await free(desired)) return desired;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${desired}-${n}`;
    if (await free(candidate)) return candidate;
  }
  return desired; // give up after 10k collisions — practically unreachable
}

export function worktreePath(task: Task): string {
  return path.join(WORKTREES_DIR, task.id);
}

/**
 * The workspace root a multi-repository task's worktrees live under.
 *
 * A multi row mirrors its workspace in BOTH `workdir` and `worktreePath`, so a
 * pipeline step — which copies its parent's workspace onto its own row — must
 * reuse that path instead of deriving a fresh `<WORKTREES_DIR>/<step-id>` from
 * its own id (that would materialize a second, empty workspace and strand the
 * parent's repositories). Falls back to the canonical per-task path when the
 * mirrored path is absent or is not exactly `<WORKTREES_DIR>/<task.id>` or
 * `<WORKTREES_DIR>/<task.pipelineParentId>` (a hand-edited/corrupt row must
 * never widen the ownership boundary).
 */
export function workspacePathFor(task: Task): string {
  const mirrored = task.worktreePath ?? task.workdir;
  // Require a direct child of WORKTREES_DIR: the root itself must never be
  // adopted as a workspace (a hand-edited/corrupt row pointing at
  // `WORKTREES_DIR` would make teardown rmdir the whole managed directory and
  // preparation mkdir it). Deeper descendants are equally invalid — every
  // workspace is exactly `<WORKTREES_DIR>/<task-id>`. And the folder must be
  // this task's own or its pipeline parent's: `workdir` is PATCHable, and
  // trusting any direct child let a task pointed at another task's workspace
  // adopt (and on teardown delete) that task's checkouts.
  if (mirrored) {
    const resolved = path.resolve(mirrored);
    const owner = path.basename(resolved);
    if (
      path.dirname(resolved) === path.resolve(WORKTREES_DIR)
      && (owner === task.id || (task.pipelineParentId != null && owner === task.pipelineParentId))
    ) {
      return mirrored;
    }
  }
  return worktreePath(task);
}

/**
 * The ids whose workspace a task may own: its own and, for a pipeline step,
 * its pipeline parent's (the step runs in the parent's workspace).
 */
function workspaceOwnerIds(task: Pick<Task, "id" | "pipelineParentId">): string[] {
  return task.pipelineParentId ? [task.id, task.pipelineParentId] : [task.id];
}

/**
 * Whether `wt` is exactly `<WORKTREES_DIR>/<owner>/<name>` for one of the
 * task's owner ids (see {@link workspaceOwnerIds}) — the only shape a
 * multi-repository checkout ever has. Teardown refuses anything else, so a
 * `..`-bearing or hand-edited path stored on the row can never point a
 * recursive delete outside the task's own workspace.
 */
export function isOwnedRepositoryCheckoutPath(
  task: Pick<Task, "id" | "pipelineParentId">,
  name: string,
  wt: string,
): boolean {
  if (!isSafeSegment(name) || !wt || wt.includes("\0")) return false;
  if (!lexicallyInsideRoot(WORKTREES_DIR, wt)) return false;
  const resolved = path.resolve(wt);
  // A lexically normalized path that differs from the stored one carried
  // `.`/`..`/doubled separators — refuse rather than normalize.
  if (resolved !== wt) return false;
  return workspaceOwnerIds(task).some(
    (owner) => isSafeSegment(owner) && resolved === path.join(path.resolve(WORKTREES_DIR), owner, name),
  );
}

/** The `GET /worktrees` row id for one repository of a multi-repo task. */
export function worktreeIdForRepo(taskId: string, repoName: string): string {
  return `${taskId}__${repoName}`;
}

/** A single path segment that is safe to join onto a trusted root. */
function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0
    && segment !== "."
    && segment !== ".."
    && !segment.includes("/")
    && !segment.includes("\\")
    && path.basename(segment) === segment
  );
}

export interface ResolvedWorktreeRef {
  /** Absolute path of the worktree directory. */
  path: string;
  /** Owning task id (parsed from a nested `<taskId>__<slug>` id too). */
  taskId: string;
  /** Repository slug for a nested id, else null. */
  repoName: string | null;
}

/**
 * The single id-to-path guard for `DELETE /worktrees/:id` and
 * `GET /worktrees/:id/git-status` (issue #291). Accepts either a direct child
 * id (`<taskId>`, today's layout) or a nested multi-repo id
 * (`<taskId>__<slug>`). Every segment must be non-empty, not `.`/`..`, free of
 * `/` and `\`, and equal its own basename; the final path must be a direct
 * child of its parent, and the parent a direct child of `WORKTREES_DIR`. Any
 * violation is refused rather than normalized.
 */
export function resolveWorktreeRef(
  id: string,
): { ok: true; value: ResolvedWorktreeRef } | { ok: false; error: string } {
  if (!isSafeSegment(id)) return { ok: false, error: "invalid worktree id" };
  const sepAt = id.indexOf("__");
  if (sepAt < 0) {
    const full = path.join(WORKTREES_DIR, id);
    if (path.dirname(full) !== WORKTREES_DIR) return { ok: false, error: "invalid worktree id" };
    return { ok: true, value: { path: full, taskId: id, repoName: null } };
  }
  const taskId = id.slice(0, sepAt);
  const repoName = id.slice(sepAt + 2);
  // Task ids are UUIDs and never contain an underscore, so the first `__` is
  // the unambiguous boundary even when the slug itself contains `__`.
  if (!isSafeSegment(taskId) || !isSafeSegment(repoName)) {
    return { ok: false, error: "invalid worktree id" };
  }
  const parent = path.join(WORKTREES_DIR, taskId);
  const full = path.join(parent, repoName);
  if (path.dirname(parent) !== WORKTREES_DIR || path.dirname(full) !== parent) {
    return { ok: false, error: "invalid worktree id" };
  }
  return { ok: true, value: { path: full, taskId, repoName } };
}

/** A `.git` pointer file is one `gitdir: <path>` line; anything bigger is not one. */
const GIT_POINTER_MAX_BYTES = 8 * 1024;

/**
 * Best-effort parse of a linked worktree's `.git` file — for a worktree
 * (unlike an ordinary checkout) `.git` is a *file* containing a single line
 * `gitdir: <repo>/.git/worktrees/<id>`, pointing back at the source repo's
 * common dir. Used for orphaned worktree dirs (no task row to read `workdir`
 * from) so the worktrees list can still show which repo they came from.
 *
 * Plain fs only — no git subprocess. Returns null when `.git` is missing,
 * isn't a pointer file, or the path doesn't match the expected
 * `.git/worktrees/<id>` shape.
 */
export function parseWorktreeGitPointer(worktreeDir: string): string | null {
  try {
    // Everything under the worktrees dir is agent-writable, and `GET /worktrees`
    // is open to the CLI token: never follow a planted symlink (the worktree
    // dir or its `.git`) into a protected folder in-process, never block on a
    // FIFO, and never slurp more than a pointer file's worth (no-follow.ts).
    if (!lstatSync(worktreeDir).isDirectory()) return null;
    const gitFile = path.join(worktreeDir, ".git");
    // On Windows O_NOFOLLOW is a no-op; refuse a planted symlink explicitly
    // before the no-follow read so the parser never follows one.
    if (lstatSync(gitFile).isSymbolicLink()) return null;
    const contents = readTextNoFollow(gitFile, { maxBytes: GIT_POINTER_MAX_BYTES }).trim();
    const match = /^gitdir:\s*(.+)$/.exec(contents);
    if (!match) return null;
    const gitdir = match[1]!.trim();
    // Git writes this pointer with `/` separators even on Windows (a
    // `gitdir: C:/repo/.git/worktrees/<id>` line), but a hand-edited or
    // MSYS-created checkout may use `\`. Accept both and return the prefix
    // exactly as it appeared, so a native Windows path stays native and a
    // scripted POSIX path stays POSIX.
    const pointer = /^(.*)[\\/]\.git[\\/]worktrees[\\/]([^\\/]+)$/.exec(gitdir);
    if (!pointer) return null;
    // Exactly ONE segment follows the marker: `.git/worktrees/<id>`.
    // A submodule checked out inside a linked worktree points at
    // `<repo>/.git/worktrees/<id>/modules/<sub>` — the same marker, with a
    // deeper tail. Treating that as a linked worktree would split one
    // single-repository worktree into bogus nested repository rows (and,
    // for an orphan, attribute its checkout to the submodule path).
    if (!pointer[1] || !pointer[2]) return null;
    return pointer[1];
  } catch {
    return null;
  }
}

export interface PreparedWorkdir {
  /** Where the agent should actually `spawn` from. */
  cwd: string;
  /** Set when a worktree was used. */
  branch: string | null;
  /** Set when a worktree was used. */
  worktreePath: string | null;
  /** Human-readable note for the run log. */
  note: string;
  /**
   * The branch actually checked out in `cwd` at the moment of the call: the
   * live name when an existing worktree was reused (which may differ from
   * `branch` if the user or an agent switched it — drift is tolerated, never
   * corrected), the branch the worktree was just created/re-attached on
   * otherwise. `null` for a detached HEAD, an unreadable checkout, or when no
   * worktree is involved (`isolation: "none"`). Callers record it as the
   * task's last-seen checkout; `branch` stays "the branch agetor created".
   */
  checkoutBranch: string | null;
  /**
   * Whether `checkoutBranch` is an actual reading of the worktree: `true` for
   * a successful read (a detached HEAD included) and for a worktree that was
   * just created or re-attached; `false` when the reuse-path read failed or no
   * worktree is involved. Callers must only record `checkoutBranch` when this
   * is `true` — an unknown read stored as `null` would erase the recorded
   * drifted branch (the badge, delete-time teardown and unarchive restore all
   * read it), matching `readCheckoutBranch`'s own keep-on-failure contract.
   * See `recordableCheckout`.
   */
  checkoutKnown: boolean;
  /**
   * A non-fatal problem worth surfacing in the run log — currently only: the
   * recorded checkout branch could not be restored on re-attach, so the
   * worktree came back on `task.branch` instead.
   */
  warning?: string;
  /**
   * For a multi-repository task, the materialized entries (each with its
   * branch/worktree/baseRef). `cwd` is the task workspace root. Absent for a
   * single-repository task.
   */
  repositories?: TaskRepository[];
  /**
   * Multi-repository only: names of the `repositories` entries whose live
   * branch read failed on the reuse path. Their `checkoutBranch` is the input
   * snapshot, not a reading, so a caller recording last-seen checkouts must
   * skip them (the multi-repository counterpart of `checkoutKnown: false`).
   * Absent when every read succeeded.
   */
  unknownCheckouts?: string[];
}

/**
 * The value a caller should record as the task's last-seen checkout after a
 * `prepareWorkdir`, or `undefined` when there is nothing to record — no
 * worktree (`isolation: "none"`), or the reuse-path read failed. Keeping the
 * stored value on `undefined` is what stops a transient git failure from
 * erasing a recorded drifted branch.
 */
export function recordableCheckout(prepared: PreparedWorkdir): string | null | undefined {
  if (!prepared.worktreePath || !prepared.checkoutKnown) return undefined;
  return prepared.checkoutBranch;
}

/** Returned instead of PreparedWorkdir when the worktree cannot be set up. */
export interface PrepareError {
  error: string;
}

export type PrepareResult = PreparedWorkdir | PrepareError;

/**
 * Materialize a per-task git worktree if `task.isolation === "worktree"` and
 * `task.workdir` is inside a git repo. Idempotent: reuses an existing worktree
 * when one is already recorded on the task and still exists on disk.
 *
 * Returns `PrepareError` (instead of silently falling back) when isolation is
 * on but the worktree cannot be created — running the agent unisolated against
 * the user's live working tree when they asked for isolation is worse than a
 * clear error. Callers should surface the message and abort the run.
 */
export async function prepareWorkdir(
  task: Task,
  opts?: {
    /**
     * Branch names already pinned on other task rows. Used by the collision
     * recovery below so a re-pin can't steal a name a not-yet-started task is
     * holding (those have no git ref yet, so a ref-only search can't see them).
     */
    takenBranches?: Set<string>;
  },
): Promise<PrepareResult> {
  if (task.isolation !== "worktree") {
    return { cwd: task.workdir, branch: null, worktreePath: null, note: "isolation: none", checkoutBranch: null, checkoutKnown: false };
  }

  const root = await repoRoot(task.workdir);
  if (!root) {
    return {
      error: `worktree isolation is on but "${task.workdir}" is not inside a git repo — change isolation to "none" or point workdir at a git repo`,
    };
  }

  // Reuse if previously created and still on disk.
  if (task.worktreePath && task.branch && existsSync(task.worktreePath)) {
    // Branch drift is tolerated, never corrected. A user (or the agent itself)
    // may have switched this worktree onto another branch; we read the live
    // name purely to report it. We deliberately do NOT `git checkout
    // task.branch`: a checkout can fail on conflicting uncommitted edits, and
    // when it succeeds it silently switches the branch under a live agent or
    // an open terminal. `task.branch` stays "the branch agetor created"; the
    // live name travels back as `checkoutBranch` for callers to record. A
    // failed read is unknown (`checkoutKnown: false`) — it must not fail the
    // prepare, and callers must not record it over the stored value.
    const live = await readCheckoutBranch(task.worktreePath);
    const checkoutBranch = live.ok ? live.branch : null;
    let where: string;
    if (!live.ok) where = `on ${task.branch}`;
    else if (checkoutBranch === null) where = `(detached HEAD; task branch ${task.branch})`;
    else if (checkoutBranch !== task.branch) where = `on ${checkoutBranch} (task branch ${task.branch})`;
    else where = `on ${task.branch}`;
    return {
      cwd: task.worktreePath,
      branch: task.branch,
      worktreePath: task.worktreePath,
      note: `reusing worktree at ${task.worktreePath} ${where}`,
      checkoutBranch,
      checkoutKnown: live.ok,
    };
  }

  mkdirSync(WORKTREES_DIR, { recursive: true });
  const wt = worktreePath(task);
  // Branch name: pinned at create time (task.branch is set by createTask for
  // worktree-isolation tasks). Fall back to computing it for legacy rows
  // created before the pinning was added.
  return prepareRepoWorktree({
    root,
    worktreePath: wt,
    branch: task.branch ?? branchName(task),
    branchSource: task.branchSource,
    baseRef: task.baseRef,
    recordedCheckout: task.checkoutBranch ?? null,
    takenBranches: opts?.takenBranches ?? new Set(),
    reattach: Boolean(task.worktreePath),
    fetchExisting: true,
  });
}

/** Inputs for {@link prepareRepoWorktree} — the body of `prepareWorkdir`'s
 *  creation path, extracted so a multi-repository task can run it once per
 *  repository (issue #291). */
export interface PrepareRepoWorktreeArgs {
  /** The source repo's git top-level. */
  root: string;
  /** The linked-worktree directory to create (`<workspace>/<slug>`). */
  worktreePath: string;
  /** The branch to attempt first (a create-time collision may re-pin it). */
  branch: string;
  branchSource: "created" | "existing";
  /** Pinned base sha, or null to use the repo's HEAD. */
  baseRef: string | null;
  /** The branch agetor last recorded for this worktree, if any. */
  recordedCheckout: string | null;
  /** Branch names pinned on other tasks, to avoid a collision-recovery steal. */
  takenBranches: Set<string>;
  /**
   * True when this worktree materialized before (the task/worktree entry has a
   * path). Disables collision recovery: a re-attach failure must stay a hard
   * error so a previous run's commits are never silently orphaned.
   */
  reattach: boolean;
  /** Fetch a `branchSource: "existing"` branch from origin first (single-repo). */
  fetchExisting?: boolean;
}

export interface PreparedRepoWorktree extends PreparedWorkdir {
  branch: string;
  /** True when THIS call minted the branch (safe to delete on rollback). */
  createdBranch: boolean;
}

/**
 * Materialize ONE repository's linked worktree at `worktreePath` using
 * `branch`, restoring the recorded checkout when it still exists and falling
 * back to the shared branch name. This is today's `prepareWorkdir` creation
 * body, parameterized so the multi-repository path reuses exactly the same
 * reuse/drift/re-attach/collision semantics per repository.
 */
export async function prepareRepoWorktree(
  args: PrepareRepoWorktreeArgs,
): Promise<PreparedRepoWorktree | PrepareError> {
  // For a task pinned to a pre-existing branch (e.g. a PR's head branch),
  // refresh it from origin before deciding how to materialize the worktree —
  // best-effort, since the branch may already be present locally with no
  // remote at all. Multi-repo entries are always `"created"` in v1.
  // Before the lock: a slow network must not hold up the repository's other tasks.
  if (args.branchSource === "existing" && args.fetchExisting !== false) {
    await fetchBranch(args.root, args.branch);
  }
  return withRepoWorktreeLock(args.root, () => materializeRepoWorktree(args));
}

/** {@link prepareRepoWorktree} from the branch probe on. Runs under {@link withRepoWorktreeLock}. */
async function materializeRepoWorktree(
  args: PrepareRepoWorktreeArgs,
): Promise<PreparedRepoWorktree | PrepareError> {
  const { root, worktreePath: wt, branchSource, baseRef, recordedCheckout, takenBranches, reattach } = args;
  let branch = args.branch;
  // Pinned base sha if set; otherwise use HEAD at start time. The sha makes
  // the start state sticky across re-runs even when HEAD moves.
  const base = baseRef ?? "HEAD";

  // If the branch already exists (e.g. the worktree dir was manually deleted
  // but the branch survived), re-attach rather than reset — using `-B` would
  // forcibly rewind the branch back to `base`, discarding any commits the
  // previous run made.
  let branchExists = (await git(["rev-parse", "--verify", `refs/heads/${branch}`], root, 5_000)).ok;
  // Create-time uniqueness normally keeps two tasks from ever sharing a
  // pinned name. A row created before that guard (or written directly) can
  // still hold another task's pin: the ref exists, `takenBranches` says
  // another task owns that name, and this task has never materialized — a
  // plain `git worktree add wt <branch>` below would silently attach this
  // task to the OTHER task's commits. Re-pin off the base instead. An
  // `existingBranch` task is exempt: that name is the user's PR head, not a
  // name agetor minted (the same rule collision recovery below follows).
  if (branchExists && !reattach && branchSource !== "existing" && takenBranches.has(branch)) {
    branch = await ensureUniqueBranch(root, branch, takenBranches);
    branchExists = false;
  }
  // Prune stale worktree registrations before any `add` — git rejects adding
  // a path it still tracks as a missing-but-registered worktree without a
  // prune step first.
  await git(["worktree", "prune"], root, 10_000);
  // Re-attach prefers the checkout agetor last recorded for this task (e.g. an
  // archived task whose worktree had drifted onto another branch), so unarchive
  // / restore brings the worktree back where the user left it — whenever that
  // branch still exists and differs from the task branch, even if the task
  // branch itself is gone (the work lives on the recorded branch, so recreating
  // `task.branch` from base would bring the worktree back without it). When the
  // recorded branch is missing or the attach fails (say it is checked out
  // elsewhere), fall back to the task branch and say so via `warning`.
  const recorded = recordedCheckout;
  const wantsRecorded = recorded !== null && recorded !== branch;
  const recordedExists = wantsRecorded
    && (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${recorded}`], root, 5_000)).ok;
  let restoredOn: string | null = null;
  let createdBranch = false;
  const warnings: string[] = [];
  let created: GitResult | null = null;
  if (recordedExists) {
    const onRecorded = await git(["worktree", "add", wt, recorded], root);
    if (onRecorded.ok) {
      restoredOn = recorded;
      created = onRecorded;
      // A PR-head task's branch may live only as `origin/<branch>` (fetchBranch
      // refreshes the remote-tracking ref, never a local one), so a missing
      // local ref alone doesn't mean the task branch is gone.
      if (!branchExists) {
        const onOrigin = branchSource === "existing"
          && (await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], root, 5_000)).ok;
        if (!onOrigin) warnings.push(`task branch ${branch} no longer exists — restored on ${recorded}`);
      }
    } else {
      const why = (onRecorded.stderr || onRecorded.stdout).split("\n")[0] ?? "";
      warnings.push(`could not restore recorded checkout ${recorded}${why ? ` (${why})` : ""} — restored on ${branch}`);
    }
  } else if (wantsRecorded) {
    warnings.push(`recorded checkout ${recorded} no longer exists — restored on ${branch}`);
  }
  if (!created) {
    if (branchExists) {
      created = await git(["worktree", "add", wt, branch], root);
    } else if (branchSource === "existing") {
      created = await addWorktreeOnNewBranch(root, wt, branch, `origin/${branch}`, { track: true });
    } else {
      // A re-attach (the task materialized before) whose branch was deleted by
      // hand: the branch comes back fresh from base, without the previous
      // run's commits — say so rather than let it pass silently.
      if (reattach) warnings.push(`task branch ${branch} no longer exists — recreated it from ${base === "HEAD" ? "HEAD" : base.slice(0, 7)}`);
      created = await addWorktreeOnNewBranch(root, wt, branch, base);
      if (created.ok) createdBranch = true;
    }
  }

  // Collision recovery — ONLY on a first materialization (`!reattach`).
  //
  // Branch names are pinned at create time but only materialized here, so two
  // tasks that computed the same name (a create-time uniqueness race — neither
  // branch exists as a ref yet, so the create-time dedup can't see its twin) can
  // end up pointing at one branch. Depending on which task wins, git rejects the
  // loser in one of two ways, so neither `branchExists` arm can be assumed:
  //   • re-attach path (branchExists) → "'X' is already used by worktree at …"
  //   • new-branch path (-b)          → "a branch named 'X' already exists"
  //     (the twin created it between our branchExists probe and this add)
  // Rather than fail the run, pin a fresh unique variant off the base. The
  // re-pinned name flows back via the returned `branch`; startTask persists it.
  //
  // The `!reattach` gate is load-bearing. Once a task HAS materialized,
  // `task.branch` is ours and may hold the previous run's commits; we reach this
  // code again only when the worktree dir was deleted, and the `worktree add`
  // above is a deliberate *re-attach* that preserves those commits (see the `-B`
  // note further up). Re-pinning there would create a fresh branch at `base` and
  // silently orphan that work — so a re-attach failure must stay a hard error
  // (e.g. the user checked the branch out in their main repo; they can free it).
  //
  // `takenBranches` keeps the replacement from stealing a name that another task
  // has pinned but not yet started (no ref exists for those, so a ref-only search
  // would miss them). See `isBranchNameTakenError` for the exact git wordings,
  // and what it deliberately does not match (e.g. a stale worktree directory).
  //
  // Excluded for `branchSource === "existing"`: that branch name is the PR's
  // real head branch, not one agetor minted — re-pinning it to a fresh variant
  // would silently disconnect the task from the branch the user asked for. A
  // collision there (branch checked out elsewhere) surfaces as a hard error.
  if (
    !created.ok &&
    !reattach &&
    branchSource !== "existing" &&
    isBranchNameTakenError(`${created.stderr}\n${created.stdout}`)
  ) {
    const unique = await ensureUniqueBranch(root, branch, takenBranches);
    if (unique !== branch) {
      const retry = await addWorktreeOnNewBranch(root, wt, unique, base);
      if (retry.ok) {
        branch = unique;
        created = retry;
        createdBranch = true;
      }
    }
  }

  if (!created.ok) {
    const detail = created.stderr || created.stdout;
    if (branchSource === "existing") {
      const used = /already used by worktree at '?([^'\n]+)'?/.exec(detail);
      if (used) {
        return {
          error: `'${branch}' is currently checked out in ${used[1]} — switch that working tree to another branch, then start the task again`,
        };
      }
    }
    return {
      error: `worktree creation failed: ${detail}`,
    };
  }

  const warning = warnings.length > 0 ? warnings.join("; ") : undefined;
  if (restoredOn) {
    return {
      cwd: wt,
      branch,
      worktreePath: wt,
      note: `restored worktree at ${wt} on ${restoredOn} (task branch ${branch})`,
      checkoutBranch: restoredOn,
      checkoutKnown: true,
      createdBranch,
      ...(warning ? { warning } : {}),
    };
  }

  const baseLabel = baseRef ? `base: ${baseRef.slice(0, 7)}` : `base: ${root} HEAD`;
  return {
    cwd: wt,
    branch,
    worktreePath: wt,
    note: `created worktree at ${wt} on ${branch} (${baseLabel})`,
    checkoutBranch: branch,
    checkoutKnown: true,
    createdBranch,
    ...(warning ? { warning } : {}),
  };
}

/** How many repositories prepare/teardown in parallel per task. */
export const MULTI_REPO_CONCURRENCY = 4;

/** Bounded `Promise.all` — runs at most `limit` calls at once, preserving order. */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Whether `dir` holds a `.git` entry of any kind (directory, pointer file,
 * symlink — dangling included), checked through task-dir-fs (D25). A failed
 * check reads as "yes": the caller only ever uses `false` to decide that a
 * directory is NOT a checkout and may be cleared.
 */
async function hasGitEntry(dir: string): Promise<boolean> {
  return (await taskDirLexists(path.join(dir, ".git"))) !== false;
}

/**
 * Clear a stale directory sitting at a repository's deterministic workspace
 * child (`<workspace>/<slug>`), so `git worktree add` can materialize the
 * checkout there again.
 *
 * A previous prepare can leave such a directory behind when `git worktree add`
 * fails after creating the path, or when a teardown's `git worktree remove`
 * fails (its `rm` fallback is best-effort). `git worktree add` refuses a
 * non-empty destination and the branch-collision recovery deliberately does
 * not treat "already exists" as a name collision, so without this the task
 * could never start again.
 *
 * Only a directory with NO `.git` entry is ever cleared — that is provably not
 * a checkout, so no uncommitted work can be lost. Anything carrying a `.git`
 * (a checkout of this repository was already adopted by the caller; any other
 * checkout, a broken pointer, an unreadable one) is refused with an error
 * instead: a failed or timed-out read must never turn into `git worktree
 * remove --force` + `rm -rf` of a live checkout. Never recursive-deletes
 * outside `WORKTREES_DIR`.
 */
async function clearWorkspaceChild(target: string, root: string): Promise<string | null> {
  if (!existsSync(target)) return null;
  const resolved = path.resolve(target);
  if (resolved === path.resolve(WORKTREES_DIR) || !lexicallyInsideRoot(WORKTREES_DIR, target)) {
    return `${target} is outside the managed worktrees directory`;
  }
  if (await hasGitEntry(target)) {
    return `${target} already holds a git checkout that is not a readable worktree of ${root} — move or remove it, then start the task again`;
  }
  try { await rm(target, { recursive: true, force: true }); }
  catch { /* best-effort — the add below reports the real failure */ }
  await pruneWorktrees(root);
  return null;
}

/**
 * One in-flight `prepareTaskWorkdir` per task id. Terminal open, start,
 * `sendInput`, unarchive and the pipeline runner can all prepare the same
 * task at once; two overlapping multi-repository prepares would both create
 * checkouts and the loser's all-or-nothing rollback would then remove a
 * checkout (and branch) the winner had just adopted and returned. A later
 * caller waits for the earlier one to settle and then takes the reuse path.
 * The entry is dropped once the last caller in the chain settles, so the map
 * never outgrows the set of tasks being prepared right now.
 */
const prepareChains = new Map<string, Promise<void>>();

export async function withTaskPrepareLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  return inTurn(prepareChains, taskId, fn);
}

/** Run `fn` once every earlier call for the same `key` of `chains` has settled. */
async function inTurn<T>(chains: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => mine);
  chains.set(key, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (chains.get(key) === tail) chains.delete(key);
  }
}

const repoWorktreeChains = new Map<string, Promise<void>>();

/**
 * One `git worktree add` or `prune` at a time per repository, whichever tasks
 * they are for. Git takes no lock of its own there: an add that overlaps
 * another can read its half-written files and fail (`git-worktree-race.ts`),
 * and a prune can delete them. Keyed by the git common dir, which a
 * repository's subfolders and linked worktrees share.
 *
 * `git worktree remove` stays outside: deleting a large checkout takes seconds,
 * and it touches only its own registration, so the retry in `git()` is enough.
 * Never nest it, and never run anything on the network under it.
 */
async function withRepoWorktreeLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  return inTurn(repoWorktreeChains, (await gitCommonDirOf(root)) ?? path.resolve(root), fn);
}

/**
 * `git worktree add -b <branch> <wt> <start>`, run again when it lost the race
 * `git-worktree-race.ts` describes. Git creates the branch before it reads the
 * other worktrees, so a run that lost can leave it behind, and the next one
 * would then say the name is taken. That leftover is deleted first, by a
 * compare-and-delete: a branch another program has moved in the meantime stays,
 * and the name counts as taken, as it would without a race.
 */
async function addWorktreeOnNewBranch(
  root: string,
  wt: string,
  branch: string,
  start: string,
  opts: { track?: boolean } = {},
): Promise<GitResult> {
  // Resolved once, so a HEAD that moves between two runs changes neither where
  // the branch starts nor what the leftover is compared with.
  const resolved = await git(["rev-parse", "--verify", "--quiet", `${start}^{commit}`], root, 5_000);
  const sha = resolved.ok ? resolved.stdout : null;
  // `--track` needs the remote branch's name, not its commit.
  const args = opts.track
    ? ["worktree", "add", "--track", "-b", branch, wt, start]
    : ["worktree", "add", "-b", branch, wt, sha ?? start];
  // A checkout that is there means git was done, and its `post-checkout` hook
  // is what failed: the branch is in use, and there is nothing to run again.
  let checkedOut = false;
  return retryWorktreeRace(async () => {
    const res = await gitOnce(args, root);
    if (isWorktreeRaceError(raceStderr(res))) {
      checkedOut = await hasGitEntry(wt);
      if (sha && !checkedOut) await git(["update-ref", "-d", `refs/heads/${branch}`, sha], root, 5_000);
    }
    return res;
  }, (res) => (checkedOut ? "" : raceStderr(res)));
}

/**
 * Materialize a task's working directory. A single-repository task (or a
 * legacy row, whose `repositories` has one derived entry) delegates to
 * {@link prepareWorkdir} unchanged, so its behavior is byte-identical. A
 * multi-repository task gets a per-task workspace root
 * (`<WORKTREES_DIR>/<task-id>`) with one linked worktree per repository
 * (`<workspace>/<slug>`) and returns the workspace as `cwd`.
 *
 * All-or-nothing: every repository is attempted (at most
 * {@link MULTI_REPO_CONCURRENCY} at a time) so one failure doesn't hide the
 * others; if any fails, every checkout materialized in THIS attempt is
 * removed (a reused-and-still-present one is left alone), any branch minted in
 * this attempt is deleted, and the returned error names every failed
 * repository. `takenBranches` is keyed by source git root.
 *
 * Multi-repository calls for one task id are serialized (see
 * `withTaskPrepareLock`); the single-repository path is untouched.
 */
export async function prepareTaskWorkdir(
  task: Task,
  opts?: { takenBranches?: Map<string, Set<string>> },
): Promise<PrepareResult> {
  const repos = task.repositories ?? [];
  // `isMultiRepoTask`, never the count: a multi task whose repositories were
  // removed down to one still prepares under its workspace root.
  if (!isMultiRepoTask(task) || repos.length === 0) {
    // Preserve the single-repo contract exactly: `takenBranches` was a global
    // set before the repository dimension existed, so fold every root's set.
    const taken = new Set<string>();
    for (const set of opts?.takenBranches?.values() ?? []) for (const b of set) taken.add(b);
    return prepareWorkdir(task, { takenBranches: taken });
  }
  return withTaskPrepareLock(task.id, () => prepareMultiRepoWorkdir(task, repos, opts));
}

async function prepareMultiRepoWorkdir(
  task: Task,
  repos: TaskRepository[],
  opts?: { takenBranches?: Map<string, Set<string>> },
): Promise<PrepareResult> {
  if (task.isolation !== "worktree") {
    return { error: "multi-repository tasks require worktree isolation" };
  }

  const workspace = workspacePathFor(task);
  mkdirSync(workspace, { recursive: true });

  interface Attempt {
    repo: TaskRepository;
    /**
     * This attempt may have put a checkout at `target`, so a rollback owns
     * whatever is there. `"done"`: materialized (or failed) normally;
     * `"threw"`: the worker threw after it started materializing, so the
     * rollback must check what is actually on disk.
     */
    createdHere: false | "done" | "threw";
    result: PreparedRepoWorktree | PrepareError;
    root: string | null;
    target: string | null;
  }

  const attempts = await mapBounded(repos, MULTI_REPO_CONCURRENCY, async (repo): Promise<Attempt> => {
    // A throw anywhere in here (git missing, a malformed row) must become a
    // failed attempt, not a rejected `mapBounded`: the rollback below only
    // runs when every worker settled, and skipping it would strand the
    // checkouts the other workers made.
    let root: string | null = null;
    let target: string | null = null;
    let materializing = false;
    try {
      return await prepareOneRepository(repo, (r, t) => { root = r; target = t; }, () => { materializing = true; });
    } catch (err) {
      return {
        repo,
        createdHere: materializing ? "threw" : false,
        root,
        target,
        result: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  });

  async function prepareOneRepository(
    repo: TaskRepository,
    located: (root: string, target: string) => void,
    startMaterializing: () => void,
  ): Promise<Attempt> {
    const root = await repoRoot(repo.path);
    if (!root) {
      return {
        repo,
        createdHere: false,
        root: null,
        target: null,
        result: { error: `"${repo.path}" is not inside a git repository` },
      };
    }
    const target = path.join(workspace, repo.name);
    if (path.dirname(target) !== workspace || !lexicallyInsideRoot(workspace, target)) {
      return {
        repo,
        createdHere: false,
        root,
        target: null,
        result: { error: `invalid workspace name "${repo.name}"` },
      };
    }
    located(root, target);
    const branch = repo.branch ?? task.branch ?? branchName(task);
    const fail = (error: string): Attempt => ({ repo, createdHere: false, root, target, result: { error } });

    // Reuse an existing checkout exactly like the single-repo path: report the
    // live checkout, never check out or create anything. Whether a directory
    // is a checkout OF this repository is proved by comparing git common dirs
    // (`isCheckoutOfRepo`), which also holds when the selected repository is
    // itself a linked worktree, a worktree of a bare repository, or reached
    // through a symlink. A directory that holds a `.git` but can't be proved
    // to be ours is never cleared — the user gets an error naming it.
    const sourceCommon = await gitCommonDirOf(root);
    let reusable: {
      dir: string;
      live: Awaited<ReturnType<typeof readCheckoutBranch>>;
      adopted: boolean;
    } | null = null;
    if (repo.worktreePath && existsSync(repo.worktreePath)) {
      const live = await readCheckoutBranch(repo.worktreePath);
      if (live.ok || (await isCheckoutOfRepo(repo.worktreePath, sourceCommon))) {
        reusable = { dir: repo.worktreePath, live, adopted: false };
      } else if (await hasGitEntry(repo.worktreePath)) {
        // The recorded checkout is there but git can't read it right now (a
        // timeout, a lock, an edited `.git`). It may hold uncommitted work:
        // fail this repository instead of clearing it.
        return fail(`could not read the recorded checkout at ${repo.worktreePath} (${live.error}) — it was left untouched; fix or remove it, then start the task again`);
      }
      // No `.git` at all: provably not a checkout. Fall through to the
      // deterministic target, which is cleared and re-created below.
    }
    if (!reusable && existsSync(target) && (await isCheckoutOfRepo(target, sourceCommon))) {
      // The row lost its recorded path (a prepare that materialized but was
      // never persisted). The checkout may hold uncommitted work; adopt it.
      reusable = { dir: target, live: await readCheckoutBranch(target), adopted: true };
    }
    if (reusable) {
      const { dir, live, adopted } = reusable;
      const checkoutBranch = live.ok ? live.branch : null;
      // An adopted checkout was never recorded, so its branch is whatever the
      // unrecorded prepare actually created (a `-N` collision variant, say),
      // not the create-time pin: record the live one.
      const recordedBranch = adopted && checkoutBranch ? checkoutBranch : branch;
      let where: string;
      if (!live.ok) where = `on ${recordedBranch}`;
      else if (checkoutBranch === null) where = `(detached HEAD; task branch ${recordedBranch})`;
      else if (checkoutBranch !== recordedBranch) where = `on ${checkoutBranch} (task branch ${recordedBranch})`;
      else where = `on ${recordedBranch}`;
      return {
        repo,
        createdHere: false,
        root,
        target,
        result: {
          cwd: dir,
          branch: recordedBranch,
          worktreePath: dir,
          note: `reusing worktree at ${dir} ${where}`,
          checkoutBranch,
          checkoutKnown: live.ok,
          createdBranch: false,
        },
      };
    }

    // Not reusable. Clear a leftover with no `.git` at the deterministic
    // target before `git worktree add` (see `clearWorkspaceChild`), then
    // materialize it — so this attempt owns whatever now sits at `target`,
    // including the re-attach case where the recorded directory had vanished.
    const blocked = await clearWorkspaceChild(target, root);
    if (blocked) return fail(blocked);
    startMaterializing();
    const result = await prepareRepoWorktree({
      root,
      worktreePath: target,
      branch,
      branchSource: repo.branchSource ?? "created",
      baseRef: repo.baseRef,
      recordedCheckout: repo.checkoutBranch ?? null,
      // `branchesPinnedByOtherTasks` keys every pin by both the selected
      // project path and its git root; union both so a pin from a row that
      // selected either this path or a sibling subdirectory is seen.
      takenBranches: pinnedBranchesFor(opts?.takenBranches, [repo.path, root]),
      reattach: Boolean(repo.worktreePath),
      fetchExisting: false,
    });
    // This branch always materializes `target` (a recorded-but-absent
    // directory is re-attached here too), so it is owned by this attempt for
    // rollback purposes. The branch itself is only deleted when WE minted it.
    return { repo, createdHere: "done", root, target, result };
  }

  const failures = attempts.filter((a) => "error" in a.result);
  if (failures.length > 0) {
    // Roll back only what THIS attempt materialized (a rolled-back branch is
    // one we just minted, so deleting it can't lose the user's work).
    // Best-effort, async, and ordered so two repos never race each other into
    // a deadlock. `git worktree remove` can fail (e.g. the registration was
    // already pruned or the path is a leftover plain directory); mirror
    // `removeOneWorktree`'s rm fallback so a half-built child can't survive
    // and permanently block the next start.
    await mapBounded(attempts, MULTI_REPO_CONCURRENCY, async (a) => {
      try {
        if (!a.createdHere || !a.root) return;
        let wt: string;
        let branch: string | null = null;
        if (a.createdHere === "threw") {
          // The worker threw mid-materialization: whatever sits at the target
          // came from this attempt (the target was empty or cleared first).
          // Remove only a checkout of this repository; the branch may or may
          // not have been minted, so it is kept (a re-run re-attaches it).
          if (!a.target || !existsSync(a.target)) return;
          if (!(await isCheckoutOfRepo(a.target, await gitCommonDirOf(a.root)))) return;
          wt = a.target;
        } else {
          if ("error" in a.result) return;
          wt = a.result.worktreePath ?? path.join(workspace, a.repo.name);
          branch = a.result.createdBranch ? a.result.branch : null;
        }
        await git(["worktree", "remove", "--force", wt], a.root);
        if (branch) await git(["branch", "-D", branch], a.root);
        await pruneWorktrees(a.root);
        if (existsSync(wt) && lexicallyInsideRoot(WORKTREES_DIR, wt)) {
          try { await rm(wt, { recursive: true, force: true }); }
          catch { /* best-effort — the boot sweep still lists the leftover */ }
        }
      } catch {
        /* best-effort per repository — one failure must not skip the rest */
      }
    });
    await removeWorkspaceIfEmpty(workspace);
    return {
      error: `could not prepare ${failures.length} of ${repos.length} repositories:\n${failures
        .map((f) => `- ${f.repo.name} (${f.repo.path}): ${("error" in f.result && f.result.error) || "unknown error"}`)
        .join("\n")}`,
    };
  }

  const preparedEntries: TaskRepository[] = [
    ...attempts.map((a) => {
      const res = a.result as PreparedRepoWorktree;
      return {
        ...a.repo,
        branch: res.branch,
        worktreePath: res.worktreePath ?? path.join(workspace, a.repo.name),
        checkoutBranch: res.checkoutKnown ? res.checkoutBranch : a.repo.checkoutBranch,
      };
    }),
  ];
  // Repositories whose live read failed: their `checkoutBranch` above is the
  // INPUT snapshot, not a reading, so callers must not write it back.
  const unknownCheckouts = attempts
    .filter((a) => !(a.result as PreparedRepoWorktree).checkoutKnown)
    .map((a) => a.repo.name);
  // Each warning names its repository: a multi row's run log otherwise can't
  // say which checkout came back on a different branch.
  const warnings = attempts
    .map((a) => {
      const w = (a.result as PreparedRepoWorktree).warning;
      return w ? `${a.repo.name}: ${w}` : null;
    })
    .filter((w): w is string => Boolean(w));
  const notes = attempts.map((a) => (a.result as PreparedRepoWorktree).note);
  return {
    cwd: workspace,
    branch: null,
    worktreePath: workspace,
    note: `workspace ${workspace} — ${notes.join("; ")}`,
    checkoutBranch: null,
    checkoutKnown: false,
    repositories: preparedEntries,
    ...(unknownCheckouts.length > 0 ? { unknownCheckouts } : {}),
    ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
  };
}

/**
 * True when a task workspace holds nothing but agetor's own scratch: no
 * entries, or only a `.claude` directory containing just
 * `settings.local.json`. `false` for any agent/user artifact (including any
 * other file or directory inside `.claude`), a missing/unreadable root, a
 * symlink on the way, or a failed check.
 *
 * The boot sweep uses this to decide whether a teardown job would still have
 * something to do. Checking only for the `.claude` entry itself treated a
 * workspace left with real agent content inside `.claude` as reclaimable and
 * re-enqueued a no-op teardown on every boot.
 *
 * The workspace root is the agent's cwd, so the check runs through
 * task-dir-fs (D25, docs/architecture/security.md) and never follows a symlink.
 */
export async function workspaceHasOnlyAgetorScratch(dir: string): Promise<boolean> {
  return taskDirWorkspaceHasOnlyScratch(dir);
}

/**
 * Remove a multi-repository workspace root only when nothing else is left in
 * it (never a recursive wipe — an agent may have written notes or artifacts
 * the user still wants). Agetor's own `.claude/settings.local.json` scratch
 * (written by an earlier build on every claude spawn, since the
 * workspace root is the cwd; `git worktree remove` can't clear it because the
 * root is not itself a worktree) is removed first so a completed teardown
 * doesn't strand `<WORKTREES_DIR>/<task-id>` forever. Anything else in
 * `.claude` (or the root) is agent/user data and keeps the directory.
 *
 * The delete runs through task-dir-fs (D25): a child pinned to the verified
 * directory, so a symlinked `.claude` (or one swapped in mid-way) can never
 * redirect it outside the workspace. Never throws.
 *
 * Exported because the Worktrees page's orphan cleanup
 * (`deleteOrphanWorktree` in orchestrator.ts) removes the same nested root
 * after its last repository child is deleted.
 */
export async function removeWorkspaceIfEmpty(dir: string): Promise<void> {
  try {
    await removeTaskDirWorkspaceIfOnlyScratch(dir);
  } catch {
    /* best-effort */
  }
}

// Process at most this many newly-created (untracked) files. Each costs a
// `git diff --no-index` spawn, so cap to keep a runaway scratch dir cheap.
const MAX_UNTRACKED = 200;
/**
 * Compute everything a task changed in its working directory — committed AND
 * uncommitted changes to tracked files, plus newly created (untracked) files
 * synthesized as full additions.
 *
 * For worktree-isolated tasks the diff is against the pinned `baseRef`; for
 * isolation=none tasks it's against the workdir's current `HEAD` (so the user
 * still gets uncommitted changes + untracked files, just without a stable
 * pinned base — there isn't one without isolation).
 *
 * Returns a friendly `note` (and empty `files`) when there's nothing to show.
 * Never throws.
 */
export async function getTaskDiff(
  task: Task,
  repoName?: string | null,
  opts: { caller?: ApiCaller | null } = {},
): Promise<TaskDiff> {
  const gitHelper = opts.caller === "app";
  const gitOpts: GitOptions = { gitHelper };
  let cwd: string;
  let base: string;
  let shortBase: string | null;
  let emptyNote: string;
  let repo: string | null = null;

  if (isMultiRepoTask(task) && (task.repositories?.length ?? 0) > 0) {
    const repos = task.repositories!;
    const entry = repoName ? repos.find((r) => r.name === repoName) : repos[0];
    if (!entry) {
      return { base: null, files: [], unknown: true, note: `Unknown repository "${repoName}".`, repo: repoName ?? null };
    }
    repo = entry.name;
    const entryPath = entry.worktreePath ?? path.join(worktreePath(task), entry.name);
    if (!existsSync(entryPath)) {
      return {
        base: null,
        files: [],
        unknown: true,
        repo,
        note: "This repository hasn't created a worktree yet — run the task to see its changes here.",
      };
    }
    cwd = entryPath;
    base = entry.baseRef ?? "HEAD";
    shortBase = entry.baseRef ? entry.baseRef.slice(0, 7) : null;
    emptyNote = "No changes yet — the worktree matches its base.";
  } else if (task.isolation === "worktree") {
    if (!task.worktreePath || !existsSync(task.worktreePath)) {
      return { base: null, files: [], unknown: true, note: "This task hasn't created a worktree yet — run it to see its changes here." };
    }
    cwd = task.worktreePath;
    base = task.baseRef ?? "HEAD";
    shortBase = task.baseRef ? task.baseRef.slice(0, 7) : null;
    emptyNote = "No changes yet — the worktree matches its base.";
  } else {
    if (!existsSync(task.workdir) || !(await isGitRepo(task.workdir, { gitHelper }))) {
      return { base: null, files: [], unknown: true, note: "Diff isn't available — the task's workdir isn't a git repo." };
    }
    // A fresh `git init` has no HEAD yet — `git diff HEAD` would fail with
    // "ambiguous argument 'HEAD'". Short-circuit with a friendlier note
    // instead of leaking the raw git error.
    const head = await git(["rev-parse", "--verify", "HEAD"], task.workdir, 5_000, gitOpts);
    if (!head.ok) {
      return { base: null, files: [], unknown: true, note: "Diff isn't available yet — the workdir has no commits to diff against." };
    }
    cwd = task.workdir;
    base = "HEAD";
    shortBase = null;
    emptyNote = "No changes yet — the workdir matches HEAD.";
  }

  // Tracked changes (committed + working-tree) vs the base.
  const tracked = await git(["diff", "--no-color", base], cwd, GIT_TIMEOUT_MS, gitOpts);
  if (!tracked.ok) {
    return { base: shortBase, files: [], unknown: true, repo, note: `Could not compute diff: ${tracked.stderr || tracked.stdout || "git diff failed"}` };
  }
  const files = parseGitDiff(tracked.stdout);

  // Newly created files aren't part of `git diff <base>`; surface them as
  // full additions via --no-index (which exits 1 when content differs).
  const listed = await git(["ls-files", "--others", "--exclude-standard", "-z"], cwd, GIT_TIMEOUT_MS, gitOpts);
  if (listed.ok) {
    const rels = listed.stdout.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED);
    // `ls-files` (and the `--no-index` diff below) run in `cwd`, so `rel` is
    // CWD-relative — but tracked entries from `git diff <base>` above are
    // repo-ROOT-relative. For an isolation=none task whose workdir is a repo
    // subdirectory, mixing the two namespaces in one TaskDiff is wrong (it's
    // exactly what getTaskDiffBlob's cwd-fallback exists to paper over).
    // Normalize by prefixing the root→cwd path segment onto the emitted
    // DiffFile.path only; the `--no-index` invocation itself keeps using the
    // cwd-relative `rel`, since that's what exists relative to the cwd git
    // runs in. `path.sep` is "/" here (this app is macOS-only, see
    // README.md's Install section), so the split/join below is a no-op — kept only for
    // symmetry with the `path.relative` call it normalizes, not because it
    // does any actual backslash conversion (a backslash is a legal macOS
    // filename char, so it must never be rewritten).
    //
    // `repoRoot` reports git's canonicalized path (symlinks resolved, e.g.
    // `/tmp` → `/private/tmp` on macOS — see `gitWritableRoots`'s doc
    // comment for the same gotcha), so diffing it against a non-canonical
    // `cwd` would spuriously produce a non-empty prefix even when cwd IS the
    // root. Realpath `cwd` first to compare like-for-like. Skipped entirely
    // when there are no untracked files to prefix — avoids paying a git
    // spawn + a resolving child in the common zero-untracked case.
    let prefix = "";
    if (rels.length > 0) {
      const root = await repoRoot(cwd, { gitHelper });
      const realCwd = (await taskDirRealpath(cwd)) ?? cwd; // as in gitWritableRoots: never resolved in this process
      const rawPrefix = root ? path.relative(root, realCwd).split(path.sep).join("/") : "";
      // GIT_WORK_TREE/bind-mount exotics can leave git's toplevel not a
      // prefix of realpath(cwd), in which case `path.relative` returns a
      // `..`-leading escape. A `../`-prefixed DiffFile.path would be
      // rejected by isSafeRelPath downstream and permanently break that
      // file's preview with no diagnostic — fall back to the old no-prefix
      // behavior instead of emitting an escaping path.
      prefix = rawPrefix.startsWith("..") ? "" : rawPrefix;
    }
    for (const rel of rels) {
      // Git for Windows treats the POSIX device path differently; `NUL` is its
      // null device. `rel` stays a repo path (forward slashes are accepted).
      const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
      const res = await git(["diff", "--no-color", "--no-index", "--", nullDevice, rel], cwd, GIT_TIMEOUT_MS, gitOpts);
      if (res.exitCode !== 0 && res.exitCode !== 1) continue;
      const [parsed] = parseGitDiff(res.stdout);
      const emittedPath = prefix ? `${prefix}/${rel}` : rel;
      files.push(
        parsed
          ? { ...parsed, status: "added", path: emittedPath, oldPath: null }
          : { path: emittedPath, oldPath: null, status: "added", additions: 0, deletions: 0, binary: false, hunks: "", truncated: false },
      );
    }
  }

  if (files.length === 0) {
    return { base: shortBase, files: [], repo, note: emptyNote };
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  if (files.length > MAX_DIFF_FILES) {
    const total = files.length;
    return {
      base: shortBase,
      files: files.slice(0, MAX_DIFF_FILES),
      repo,
      note: `Showing the first ${MAX_DIFF_FILES} of ${total} changed files — the rest are omitted to keep the viewer responsive.`,
    };
  }
  return { base: shortBase, files, repo };
}

// Re-exported so existing/future importers of `MAX_BLOB_PREVIEW_BYTES` from
// this module keep working; `../shared/attachments.ts` is now the canonical
// definition (shared with `github.ts`'s GitHub pull-blob route).
export { MAX_BLOB_PREVIEW_BYTES };

/**
 * True iff `relPath` is safe to `path.join` onto a trusted `cwd`: non-empty,
 * free of null bytes, not itself absolute, and whose normalized form
 * doesn't escape `cwd` (no leading `..` segment once normalized). This is a
 * stricter contract than `/files/preview`'s (which trusts an already-
 * absolute, already-existing path) — `getTaskDiffBlob` (and, via
 * `git-host.ts`'s `pullBlob`, the GitHub pull-blob route) take a
 * repo-relative path from the client, so traversal must be rejected before
 * it ever touches the filesystem or a `git`/API invocation. Rejects
 * lexically-escaping paths only; symlink containment is not enforced,
 * consistent with `/files/preview`'s trust posture (this app has no
 * sandbox — see the repo's CLAUDE.md).
 */
export function isSafeRelPath(relPath: string): boolean {
  if (!relPath) return false;
  if (relPath.includes("\0")) return false;
  if (path.isAbsolute(relPath)) return false;
  const normalized = path.normalize(relPath);
  if (path.isAbsolute(normalized)) return false;
  if (normalized === ".." || normalized.startsWith(`..${path.sep}`)) return false;
  return true;
}

/**
 * Read the raw bytes of one file, on one side of a task's diff, for the
 * binary-preview UI (images/PDFs get an old-vs-new inline preview instead of
 * the plain "binary file — no textual diff" placeholder). Mirrors
 * `getTaskDiff`'s cwd/base selection exactly, so "old"/"new" here are
 * literally the two sides `git diff <base>` compared:
 *
 *  - "new" reads the on-disk file in the task's cwd (the working tree).
 *  - "old" resolves `base` to a commit sha and reads the blob via
 *    `git show <sha>:<relPath>` — raw bytes (`gitRaw`), never text, since
 *    images/PDFs aren't valid UTF-8 and must never round-trip through a
 *    string.
 *
 * Never throws. `relPath` must pass `isSafeRelPath` — this route is
 * repo-dir-relative, not an arbitrary-path reader like `/files/preview`.
 * Renamed files: the caller is responsible for passing whichever path
 * applies to the requested side (e.g. `oldPath` for `side: "old"` on a
 * rename) — this function has no rename awareness of its own.
 */
export async function getTaskDiffBlob(
  task: Task,
  relPath: string,
  side: "old" | "new",
  repoName?: string | null,
  opts: { caller?: ApiCaller | null } = {},
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer>; etag: string } | { ok: false; error: string; status: number }> {
  const gitHelper = opts.caller === "app";
  const gitOpts: GitOptions = { gitHelper };
  let cwd: string;
  let base: string;

  if (isMultiRepoTask(task) && (task.repositories?.length ?? 0) > 0) {
    const repos = task.repositories!;
    const entry = repoName ? repos.find((r) => r.name === repoName) : repos[0];
    if (!entry) return { ok: false, error: "unknown repository", status: 400 };
    const entryPath = entry.worktreePath ?? path.join(worktreePath(task), entry.name);
    if (!existsSync(entryPath)) {
      return { ok: false, error: "this repository hasn't created a worktree yet", status: 404 };
    }
    cwd = entryPath;
    base = entry.baseRef ?? "HEAD";
  } else if (task.isolation === "worktree") {
    if (!task.worktreePath || !existsSync(task.worktreePath)) {
      return { ok: false, error: "this task hasn't created a worktree yet", status: 404 };
    }
    cwd = task.worktreePath;
    base = task.baseRef ?? "HEAD";
  } else {
    if (!existsSync(task.workdir) || !(await isGitRepo(task.workdir, { gitHelper }))) {
      return { ok: false, error: "the task's workdir isn't a git repo", status: 404 };
    }
    cwd = task.workdir;
    base = "HEAD";
  }

  if (!isSafeRelPath(relPath)) {
    return { ok: false, error: "invalid path", status: 400 };
  }

  if (side === "new") {
    // `git diff`/`git ls-files` report tracked paths relative to the repo
    // ROOT, not necessarily `cwd` — for an isolation=none task whose workdir
    // is a subdirectory of the repo, joining `relPath` onto `cwd` directly
    // double-prefixes it and 404s. (The "old" side below is unaffected:
    // `git show <sha>:<relPath>` is root-relative by construction, same as
    // the diff itself.) Resolve the repo root once and join there instead.
    //
    // The cwd-relative fallback below exists for untracked files surfaced via
    // `git ls-files --others` — getTaskDiff's synthetic "added" entries used
    // to emit those CWD-relative, which only resolved under this fallback
    // join. getTaskDiff now normalizes those to root-relative paths at the
    // source, so for any freshly-generated diff the root-relative join above
    // always hits and this fallback is vestigial. It stays anyway: a stale
    // client (open DiffDialog tab, cached response) may still hold a
    // pre-normalization cwd-relative path, and falling back is free.
    const root = await repoRoot(cwd, { gitHelper });
    const rootAbs = root ? path.join(root, relPath) : null;
    const cwdAbs = path.join(cwd, relPath);
    // The file is the agent's, so it is read through `readFileBytes`: a
    // disclaimed child while disclaiming, never the core's own process (D25,
    // D26(j)); without following a symlink at the final component (git shows
    // a symlink as its target text, so the diff never asks for one), and only
    // a regular file (a FIFO/device named `*.png` would hang the read).
    const read = (abs: string) =>
      readFileBytes(abs, { followSymlinks: false, maxBytes: MAX_BLOB_PREVIEW_BYTES });
    let result = await read(rootAbs ?? cwdAbs);
    if (result.kind === "missing" && rootAbs && rootAbs !== cwdAbs) result = await read(cwdAbs);
    switch (result.kind) {
      case "ok":
        return { ok: true, bytes: result.bytes, etag: result.etag };
      case "too-large":
        return { ok: false, error: "too large to preview", status: 413 };
      case "missing":
      case "not-modified":
        return { ok: false, error: "not found", status: 404 };
      case "denied":
        return { ok: false, error: "not readable", status: 403 };
      case "error":
        return { ok: false, error: result.message, status: 500 };
    }
  }

  // side === "old"
  const rev = await git(["rev-parse", "--verify", `${base}^{commit}`], cwd, 10_000, gitOpts);
  if (!rev.ok || !rev.stdout) {
    return { ok: false, error: "could not resolve base", status: 404 };
  }
  const sha = rev.stdout;

  // Check the blob's size before reading it whole into memory.
  const sizeRes = await git(["cat-file", "-s", `${sha}:${relPath}`], cwd, 10_000, gitOpts);
  if (!sizeRes.ok) {
    return { ok: false, error: "not present at base", status: 404 };
  }
  const size = Number(sizeRes.stdout);
  // Fail CLOSED on an unparsable size: `cat-file -s` exited 0 (handled
  // above) but printed something we can't read as a number is "can't
  // confirm this is safe to read into memory," not "assume it's small
  // enough." Two separate branches (rather than one combined condition) so
  // each gets its own clear error/status.
  if (!Number.isFinite(size)) {
    return { ok: false, error: "could not determine blob size", status: 404 };
  }
  if (size > MAX_BLOB_PREVIEW_BYTES) {
    return { ok: false, error: "too large to preview", status: 413 };
  }

  const blob = await gitRaw(["show", `${sha}:${relPath}`], cwd, GIT_TIMEOUT_MS, gitOpts);
  if (!blob.ok) {
    return { ok: false, error: "not present at base", status: 404 };
  }
  // Stable hash (not Bun.hash, whose algorithm
  // is not a cross-version stability contract) of the resolved sha+path,
  // so this etag stays valid for the lifetime of the pinned base.
  const etag = `"${createHash("sha1").update(`${sha}:${relPath}`).digest("hex")}"`;
  return { ok: true, bytes: blob.bytes, etag };
}

/**
 * Best-effort cleanup. Called on task delete; never throws.
 * Removes the worktree directory and deletes the branch.
 *
 * By default only `task.branch` is deleted (never a `branchSource: "existing"`
 * one). Pass `opts.branches` to delete exactly that list instead — each with
 * `git branch -D`, independently and best-effort — which is how delete also
 * removes a branch the worktree had drifted onto (see `planTeardownBranches`,
 * which is responsible for excluding branches that must survive).
 *
 * Two-stage cleanup so we never leak a directory under our owned data dir:
 *   1. Ask git to remove the registered worktree + branch (works in the
 *      common case where `task.workdir` still points at the original repo).
 *   2. If the worktree path still exists and lives under `dataDir/worktrees/`
 *      (which we always construct it to), force-rm it. This catches the case
 *      where the user edited `task.workdir` after the worktree was created,
 *      so git in the new workdir doesn't know about this worktree.
 */
/** Remove one repository's worktree checkout and (optionally) its branches. */
async function removeOneWorktree(root: string | null, wt: string, branches: string[] | null): Promise<void> {
  if (root) {
    await git(["worktree", "remove", "--force", wt], root);
    if (branches) {
      // Caller-planned list: each branch is deleted on its own so one failure
      // (e.g. "checked out at <main repo>") never blocks the rest. A leading
      // "-" would be read as an option, so such a name is skipped.
      for (const b of branches) {
        if (!b || b.startsWith("-")) continue;
        try { await git(["branch", "-D", b], root); }
        catch { /* best-effort */ }
      }
    }
    // Clean up any stale .git/worktrees/<id>/ registrations left by previous
    // partial removes (e.g. workdir was changed after the worktree was created).
    await pruneWorktrees(root);
  }
  const ownedPrefix = WORKTREES_DIR + path.sep;
  // `startsWith` alone accepted `<WORKTREES_DIR>/../anything`; the lexical
  // check normalizes first. (Multi-repository callers have already required
  // the exact owned shape — see `locateRepositoryCheckout`.)
  if (
    wt.startsWith(ownedPrefix)
    && lexicallyInsideRoot(WORKTREES_DIR, wt)
    && path.resolve(wt) !== path.resolve(WORKTREES_DIR)
    && existsSync(wt)
  ) {
    // Async on purpose: a synchronous rmSync over a large worktree (e.g. one
    // with node_modules) would block the event loop for seconds, starving
    // every other HTTP connection and SSE stream.
    try { await rm(wt, { recursive: true, force: true }); }
    catch { /* best-effort */ }
  }
}

export async function removeWorktree(
  task: Task,
  opts?: {
    /** Single-repository: the exact branches to delete. */
    branches?: string[];
    /**
     * Multi-repository: each repository's own teardown plan (the same
     * `TaskTeardownPreview.repositories` the delete confirm read). Without it
     * the plan falls back to each entry's pinned branch, which misses a
     * checkout that drifted onto another branch.
     */
    repositories?: { name: string; branches: string[] }[];
  },
): Promise<void> {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task) && repos.length > 0) {
    // Per repository: remove its checkout and the branches the per-repo plan
    // says agetor owns there. `branchSource: "existing"` never happens for a
    // multi task in v1, but the guard keeps a future per-repo PR head safe.
    const planned = new Map((opts?.repositories ?? []).map((p) => [p.name, p.branches]));
    const workspace = workspacePathFor(task);
    for (const repo of repos) {
      const located = await locateRepositoryCheckout(task, workspace, repo);
      if (!located.wt) continue;
      // The source repository is gone: git can't vouch for the checkout (it
      // may hold the only copy of uncommitted work), so it is left on disk
      // and the other repositories tear down as usual.
      if (!located.root) continue;
      const branches = planned.get(repo.name)
        ?? (repo.branch && repo.branchSource !== "existing" ? [repo.branch] : null);
      await removeOneWorktree(located.root, located.wt, branches);
    }
    // Each nested directory is its own worktree; only the now-empty workspace
    // root is ours to delete (never recursively).
    await removeWorkspaceIfEmpty(workspace);
    return;
  }
  if (!task.worktreePath) return;
  const root = await repoRoot(task.workdir);
  let branches: string[] | null = null;
  if (opts?.branches) branches = opts.branches;
  else if (task.branch && task.branchSource !== "existing") {
    // A `branchSource: "existing"` branch is the user's own (e.g. a PR's head
    // branch) — deleting it here would destroy a branch agetor doesn't own.
    branches = [task.branch];
  }
  await removeOneWorktree(root, task.worktreePath, branches);
}

/**
 * Best-effort `git worktree prune` in `root` — clears the stale
 * `.git/worktrees/<id>` registration left behind after a worktree directory
 * is removed outside of `git worktree remove` (e.g. `deleteOrphanWorktree`,
 * which `rm -rf`s an orphaned dir with no task row to drive a proper
 * removal). Never throws on a git failure.
 *
 * Under the repository's lock: a prune deletes a registration that has no
 * `gitdir` file yet, which is what a `git worktree add` has just created.
 */
export async function pruneWorktrees(root: string): Promise<void> {
  await withRepoWorktreeLock(root, () => git(["worktree", "prune"], root, 10_000));
}

/**
 * Which checkout teardown should act on for one repository entry of a
 * multi-repository task (docs/architecture/multi-repo-tasks.md).
 *
 * - A recorded `worktreePath` is used only when it is exactly
 *   `<WORKTREES_DIR>/<task-id or pipeline-parent-id>/<entry name>`
 *   ({@link isOwnedRepositoryCheckoutPath}); anything else on the row (a
 *   `..`-bearing or hand-edited path) is `refused` and never touched.
 * - With no recorded path, a prepare may still have materialized the checkout
 *   without the row ever being updated (a crash, an archive racing the
 *   start). `<workspace>/<entry name>` is then torn down too, but only when
 *   git proves it is a checkout of that entry's repository — otherwise the
 *   directory is left alone.
 */
async function locateRepositoryCheckout(
  task: Task,
  workspace: string,
  repo: TaskRepository,
): Promise<{ wt: string | null; root: string | null; refused: boolean }> {
  let root: string | null = null;
  try { root = await repoRoot(repo.path); } catch { root = null; }
  if (repo.worktreePath) {
    if (!isOwnedRepositoryCheckoutPath(task, repo.name, repo.worktreePath)) {
      return { wt: null, root, refused: true };
    }
    return { wt: repo.worktreePath, root, refused: false };
  }
  if (!root || !isSafeSegment(repo.name)) return { wt: null, root, refused: false };
  const candidate = path.join(workspace, repo.name);
  if (!isOwnedRepositoryCheckoutPath(task, repo.name, candidate) || !existsSync(candidate)) {
    return { wt: null, root, refused: false };
  }
  const proved = await isCheckoutOfRepo(candidate, await gitCommonDirOf(root));
  return { wt: proved ? candidate : null, root, refused: false };
}

/** Detach one repository's worktree, keeping its branch and refusing a dirty checkout. */
async function detachOneWorktree(
  task: Task,
  workspace: string,
  repo: TaskRepository,
  opts?: { force?: boolean },
): Promise<WorktreeTeardownResult> {
  const { wt, root, refused } = await locateRepositoryCheckout(task, workspace, repo);
  if (refused) return { removed: false, reason: "failed" };
  if (!wt) return { removed: false, reason: "no-worktree" };
  if (!existsSync(wt)) return { removed: false, reason: "already-absent" };
  // The source repository is gone (or no longer a git repository): git can't
  // vouch for the checkout, so even a forced detach leaves it alone.
  if (!root) return { removed: false, reason: "source-missing" };
  if (!opts?.force) {
    const dirty = await hasUncommittedChanges(wt);
    if (dirty !== false) return { removed: false, reason: "dirty" };
  }
  await git(["worktree", "remove", "--force", wt], root);
  // Deliberately no `git branch -D` — the branch survives for a re-attach.
  await pruneWorktrees(root);
  // `wt` passed `isOwnedRepositoryCheckoutPath` (exact owned shape, no `..`).
  if (existsSync(wt)) {
    try { await rm(wt, { recursive: true, force: true }); }
    catch { /* best-effort */ }
  }
  const removed = !existsSync(wt);
  return removed ? { removed } : { removed, reason: "failed" };
}

/**
 * What {@link detachRepositoryForRemoval} did with one repository's checkout.
 * - `detached`: a clean checkout was removed (`git worktree remove`); its
 *   branch is kept.
 * - `absent`: no checkout on disk; the source's stale registration was pruned.
 * - `source-missing`: the source repository is gone (or no longer a git
 *   repository), so git can't vouch for anything — nothing was touched.
 * - `refused`: the recorded path is not agetor's own checkout shape
 *   (`isOwnedRepositoryCheckoutPath`) — nothing was touched.
 * - `dirty`: the checkout has uncommitted changes, or its status couldn't be
 *   read (can't confirm clean) — nothing was touched.
 * - `failed`: the checkout was clean but is still on disk after the removal.
 */
export type RepositoryRemovalDetach =
  | { kind: "detached"; worktreePath: string }
  | { kind: "absent" }
  | { kind: "source-missing" }
  | { kind: "refused" }
  | { kind: "dirty"; worktreePath: string }
  | { kind: "failed"; worktreePath: string };

/**
 * Detach ONE repository's checkout of a multi-repository task before that
 * repository is removed from the task (`removeTaskRepository`,
 * docs/architecture/multi-repo-tasks.md). The same machinery as archive's
 * per-repository detach (`locateRepositoryCheckout`'s owned-path checks, the
 * dirty gate, `git worktree remove --force` + prune, an owned-path `rm`
 * fallback), except that it never forces past a dirty checkout and reports a
 * missing source repository instead of deleting a checkout git can no longer
 * vouch for. Never deletes a branch. Never throws on a git failure.
 */
export async function detachRepositoryForRemoval(
  task: Task,
  repo: TaskRepository,
): Promise<RepositoryRemovalDetach> {
  const { wt, root, refused } = await locateRepositoryCheckout(task, workspacePathFor(task), repo);
  if (refused) return { kind: "refused" };
  // `repoRoot` caches per path, so a source deleted after its first lookup
  // still has a cached root: check the disk too (a git spawn in a missing cwd
  // throws instead of failing).
  if (!root || !existsSync(root)) return { kind: "source-missing" };
  if (!wt || !existsSync(wt)) {
    // Best-effort: drop the source's registration of a checkout that's gone.
    try { await pruneWorktrees(root); } catch { /* best-effort */ }
    return { kind: "absent" };
  }
  const dirty = await hasUncommittedChanges(wt);
  if (dirty !== false) return { kind: "dirty", worktreePath: wt };
  try {
    await git(["worktree", "remove", "--force", wt], root);
    // Deliberately no `git branch -D` — the branch may hold the user's commits.
    await pruneWorktrees(root);
  } catch { /* the rm fallback below and the existence check decide */ }
  // `wt` passed `isOwnedRepositoryCheckoutPath` (exact owned shape, no `..`).
  if (existsSync(wt)) {
    try { await rm(wt, { recursive: true, force: true }); }
    catch { /* best-effort */ }
  }
  return existsSync(wt) ? { kind: "failed", worktreePath: wt } : { kind: "detached", worktreePath: wt };
}

/**
 * Branch-preserving teardown for archive. Unlike `removeWorktree`, this keeps
 * the branch (and thus every commit on it) intact — it only removes the
 * worktree *checkout* from disk, so `prepareWorkdir`'s re-attach path
 * (`task.worktreePath` recorded but the dir is gone, branch still exists) can
 * rematerialize it later at the same deterministic path. This is what lets an
 * archived task's session (claude JSONL, run history, codex thread id — none
 * of which live inside the worktree) be resumed after unarchiving or after a
 * follow-up message.
 *
 * No-op when there's nothing to detach: `task.worktreePath` is null, or the
 * directory is already gone (idempotent — safe to call repeatedly).
 *
 * Skips removal when the worktree has uncommitted changes — `git worktree
 * remove --force` would otherwise permanently discard them with no way back
 * (the branch only has what was committed). `hasUncommittedChanges` returns
 * null whenever it can't get an answer — dir gone (vanished between the two
 * checks), path not a git repo, or `git status` failing on a broken/pruned
 * registration; all of those are "can't confirm clean" → skip removal.
 *
 * Pass `{ force: true }` to skip that dirty gate entirely — the Worktrees
 * page's delete action offers this as an explicit, user-confirmed "discard
 * uncommitted changes" option once the ordinary path above has left a row
 * permanently stuck (dirty checkouts, or a `git status` that keeps failing on
 * a broken registration, would otherwise never clear). Force only ever skips
 * the dirty check — the rest of the body, including the branch-preserving
 * guarantee below, is unchanged: `git branch -D` is never called, forced or
 * not, so the branch and every commit on it survive for a later re-attach.
 *
 * Never throws — best-effort, mirroring `removeWorktree`.
 */
export async function detachWorktree(
  task: Task,
  opts?: { force?: boolean },
): Promise<WorktreeTeardownResult> {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task) && repos.length > 0) {
    const outcomes: { name: string; result: WorktreeTeardownResult }[] = [];
    const workspace = workspacePathFor(task);
    for (const repo of repos) {
      outcomes.push({ name: repo.name, result: await detachOneWorktree(task, workspace, repo, opts) });
    }
    // Only the empty workspace root is removed; a dirty repository's checkout
    // (and the workspace holding it) stays put.
    await removeWorkspaceIfEmpty(workspace);
    // A real per-repository failure (dirty checkout, failed removal) is the
    // reason to report — it is what blocks the delete.
    const failed = outcomes.find(
      (o) =>
        !o.result.removed
        && o.result.reason !== "already-absent"
        && o.result.reason !== "no-worktree",
    );
    if (failed) return { removed: false, reason: failed.result.reason ?? "failed", repositories: outcomes };
    // Every repository checkout can be gone while the root survives on files
    // the agent/user left there. That root is the row the Worktrees page
    // showed (id = task id), so claiming success would make the delete look
    // like a no-op. Report the distinct reason; the client explains it.
    if (existsSync(workspace)) {
      return { removed: false, reason: "workspace-not-empty", repositories: outcomes };
    }
    return { removed: true, repositories: outcomes };
  }
  if (!task.worktreePath) return { removed: false, reason: "no-worktree" };
  if (!existsSync(task.worktreePath)) return { removed: false, reason: "already-absent" };

  if (!opts?.force) {
    const dirty = await hasUncommittedChanges(task.worktreePath);
    if (dirty !== false) return { removed: false, reason: "dirty" };
  }

  const root = await repoRoot(task.workdir);
  if (root) {
    await git(["worktree", "remove", "--force", task.worktreePath], root);
    // Deliberately no `git branch -D` — the whole point of detach is to keep
    // the branch around for a later re-attach.
    await pruneWorktrees(root);
  }
  const ownedPrefix = WORKTREES_DIR + path.sep;
  if (
    task.worktreePath.startsWith(ownedPrefix)
    && existsSync(task.worktreePath)
  ) {
    // Async on purpose: a synchronous rmSync over a large worktree (e.g. one
    // with node_modules) would block the event loop for seconds, starving
    // every other HTTP connection and SSE stream.
    try { await rm(task.worktreePath, { recursive: true, force: true }); }
    catch { /* best-effort */ }
  }
  const removed = !existsSync(task.worktreePath);
  return removed ? { removed } : { removed, reason: "failed" };
}

/**
 * The checkouts of `task` an archive would discard uncommitted work in: a
 * checkout with uncommitted changes, or one whose status can't be read (it
 * can't be proved clean). `null` when there is nothing to lose (no worktree,
 * none on disk, all clean). `repositories` names each such repository of a
 * multi-repository task and is empty for a single one. Uses the same
 * checkout location as {@link detachWorktree}; a checkout the detach would
 * leave alone anyway (refused path, source repository gone) is not counted.
 */
export async function findUncommittedCheckouts(task: Task): Promise<{ repositories: string[] } | null> {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task) && repos.length > 0) {
    const workspace = workspacePathFor(task);
    const names: string[] = [];
    for (const repo of repos) {
      const { wt, root, refused } = await locateRepositoryCheckout(task, workspace, repo);
      if (refused || !wt || !root || !existsSync(wt)) continue;
      if ((await hasUncommittedChanges(wt)) !== false) names.push(repo.name);
    }
    return names.length > 0 ? { repositories: names } : null;
  }
  if (!task.worktreePath || !existsSync(task.worktreePath)) return null;
  return (await hasUncommittedChanges(task.worktreePath)) !== false ? { repositories: [] } : null;
}
