import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { coreSpawn } from "./core-spawn.ts";
import { preferences } from "./db-async.ts";
import {
  WORKTREES_ROOT_HISTORY_PREF,
  WORKTREES_ROOT_PREF,
  type WorktreesRootInfo,
} from "../shared/worktrees-root.ts";

export { WORKTREES_ROOT_HISTORY_PREF, WORKTREES_ROOT_PREF };

/**
 * The folder task workspaces (git worktrees) are created in, and the set of
 * folders agetor treats as its own when it tears one down
 * (docs/architecture/task-lifecycle.md § Workspace folder).
 *
 * - `DEFAULT_WORKTREES_DIR` (`<dataDir>/worktrees`) is always owned.
 * - The `worktreesRoot` preference, set from Settings → General, moves where
 *   NEW worktrees go. Tasks keep the path recorded on their row.
 * - Every folder the preference held before is remembered in the server-managed
 *   `worktreesRootHistory`, so a task created under an earlier folder can still
 *   be torn down (the `rm -rf` fallback and the ownership guards accept it).
 *
 * The preference rows live in SQLite, which any program running as the user
 * (an agent included) can write. So a stored folder is trusted only when it
 * passes the same checks as a Settings write and carries {@link WORKTREES_ROOT_MARKER},
 * which agetor writes into a folder when it adopts it; anything else is
 * ignored with a log line. A configured folder also only ever lists or
 * deletes UUID-named children (task ids), see {@link isTaskIdSegment}.
 *
 * Everything here is synchronous against an in-memory cache, loaded once at
 * boot by {@link loadWorktreesRoot} (before `reconcileOrphans`) and updated by
 * {@link setWorktreesRoot}, because the guards in `worktree.ts` are sync.
 */
export const DEFAULT_WORKTREES_DIR = path.join(dataDir, "worktrees");

/** Written by agetor into every folder it adopts as a worktrees root. */
export const WORKTREES_ROOT_MARKER = ".agetor-worktrees-root";

const MARKER_TEXT =
  "This folder holds task workspaces (git worktrees) created by the orchestrator.\n"
  + "Each subfolder is named after a task id. Do not keep other files here.\n";

/** How many earlier folders are remembered for teardown. */
export const WORKTREES_ROOT_HISTORY_MAX = 20;

/** Files a folder may already hold and still count as empty. */
const IGNORABLE_ENTRIES = new Set([".DS_Store", WORKTREES_ROOT_MARKER]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `segment` has the shape of a task id (`crypto.randomUUID()`). */
export function isTaskIdSegment(segment: string): boolean {
  return UUID_RE.test(segment);
}

let configured: string | null = null;
let history: string[] = [];

/** Where new task worktrees (and multi-repository workspaces) are created. */
export function worktreesDir(): string {
  return configured ?? DEFAULT_WORKTREES_DIR;
}

/** Whether `root` is the built-in default folder (agetor's own data dir). */
export function isDefaultWorktreesRoot(root: string): boolean {
  return path.resolve(root) === path.resolve(DEFAULT_WORKTREES_DIR);
}

/**
 * Every folder agetor owns task workspaces in: the default, the configured
 * one and the trusted earlier ones, resolved and without duplicates.
 */
export function ownedWorktreesRoots(): string[] {
  const out: string[] = [];
  for (const r of [DEFAULT_WORKTREES_DIR, configured, ...history]) {
    if (!r) continue;
    const resolved = path.resolve(r);
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

function lexicallyInside(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The owned root `p` lies under, or null. `p` equal to a root counts only with
 * `allowRoot` (a guard that deletes must never act on a root itself).
 */
export function owningWorktreesRoot(p: string, opts?: { allowRoot?: boolean }): string | null {
  if (!p || p.includes("\0")) return null;
  const resolved = path.resolve(p);
  for (const root of ownedWorktreesRoots()) {
    if (!lexicallyInside(root, resolved)) continue;
    if (resolved === root && !opts?.allowRoot) continue;
    return root;
  }
  return null;
}

/**
 * `roots` plus every owned root not already in it: the session scans hide a
 * session whose cwd is under one (claude-session-scan.ts), and
 * `discoverAgetorWorktreeRoots` only knows each data dir's default folder.
 */
export function withOwnedWorktreesRoots(roots: readonly string[]): string[] {
  const out = [...roots];
  const seen = new Set(roots.map((r) => path.resolve(r)));
  for (const r of ownedWorktreesRoots()) {
    if (!seen.has(r)) out.push(r);
  }
  return out;
}

/** Whether `p` is strictly inside one of the owned roots. */
export function isInsideOwnedWorktreesRoot(p: string): boolean {
  return owningWorktreesRoot(p) !== null;
}

/** Whether `p` is exactly one of the owned roots. */
export function isOwnedWorktreesRoot(p: string): boolean {
  return ownedWorktreesRoots().includes(path.resolve(p));
}

// ── validation ──────────────────────────────────────────────────────────────

export interface WorktreesRootCheckContext {
  home: string;
  dataDir: string;
  /** Owned roots the candidate may equal but must not overlap. */
  otherRoots: readonly string[];
}

/** `realpath` of the nearest existing ancestor plus the lexical tail. */
function realish(p: string): string {
  let dir = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(dir), ...tail.reverse());
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return path.resolve(p);
      tail.push(path.basename(dir));
      dir = parent;
    }
  }
}

function overlaps(a: string, b: string): boolean {
  return lexicallyInside(a, b) || lexicallyInside(b, a);
}

/**
 * The lexical checks: absolute, normalized, not `/`, not the home folder or
 * one of its ancestors, not the data dir or an ancestor of it, no `.git`
 * segment, and no overlap with another owned root (equal is fine). Pure, so a
 * stored value from SQLite gets exactly the same answer as a Settings write.
 * Returns the normalized path or an error sentence.
 */
export function checkWorktreesRootShape(
  raw: string,
  ctx: WorktreesRootCheckContext,
): { ok: true; path: string } | { ok: false; error: string } {
  let input = raw.trim();
  if (!input) return { ok: false, error: "choose a folder" };
  if (input.includes("\0")) return { ok: false, error: "the folder path is not valid" };
  if (input === "~" || input.startsWith("~/")) input = path.join(ctx.home, input.slice(1));
  if (!path.isAbsolute(input)) return { ok: false, error: "the folder must be an absolute path" };
  const segments = input.split(/[\\/]+/).filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) {
    return { ok: false, error: "the folder path must not contain . or .. segments" };
  }
  if (segments.some((s) => s.toLowerCase() === ".git")) {
    return { ok: false, error: "the folder must not be inside a repository's .git folder" };
  }
  const normalized = path.resolve(input);
  if (normalized === path.parse(normalized).root) {
    return { ok: false, error: "the folder can't be the root of the disk" };
  }
  for (const form of [normalized, realish(normalized)]) {
    if (lexicallyInside(form, ctx.home) || lexicallyInside(form, realish(ctx.home))) {
      return { ok: false, error: "the folder can't be your home folder or one that contains it" };
    }
    if (lexicallyInside(form, ctx.dataDir) || lexicallyInside(form, realish(ctx.dataDir))) {
      return { ok: false, error: "the folder can't be the app's data folder or one that contains it" };
    }
    for (const other of ctx.otherRoots) {
      const otherForms = [path.resolve(other), realish(other)];
      if (otherForms.includes(form)) continue;
      if (otherForms.some((o) => overlaps(o, form))) {
        return { ok: false, error: `the folder overlaps another workspace folder (${other})` };
      }
    }
  }
  return { ok: true, path: normalized };
}

/** The repository `dir` sits in, if any: `{ gitDir: true }` inside a `.git`
 *  folder or a bare repository, `{ toplevel }` inside a work tree. */
export type GitProbe = (dir: string) => Promise<{ gitDir: boolean; toplevel: string | null } | null>;

async function runGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string }> {
  try {
    const proc = coreSpawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" }) as Bun.Subprocess<
      "ignore",
      "pipe",
      "pipe"
    >;
    const timer = setTimeout(() => proc.kill(), 5_000);
    try {
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { ok: exitCode === 0, stdout: stdout.trim() };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, stdout: "" };
  }
}

/** Git runs in a disclaimed child (`coreSpawn`), like every git call. */
export const defaultGitProbe: GitProbe = async (dir) => {
  const res = await runGit(["rev-parse", "--is-inside-git-dir", "--is-inside-work-tree"], dir);
  if (!res.ok) return null;
  const [insideGitDir, insideWorkTree] = res.stdout.split("\n").map((s) => s.trim());
  if (insideGitDir === "true") return { gitDir: true, toplevel: null };
  if (insideWorkTree !== "true") return null;
  const top = await runGit(["rev-parse", "--show-toplevel"], dir);
  return { gitDir: false, toplevel: top.ok && top.stdout ? top.stdout : dir };
};

function nearestExistingDir(p: string): string | null {
  let dir = p;
  for (;;) {
    try {
      if (statSync(dir).isDirectory()) return dir;
      return null; // a file in the way: the folder can never be created
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

export interface WorktreesRootValidation {
  path: string;
  /** False when the folder doesn't exist yet and would be created. */
  exists: boolean;
}

/**
 * Every check a folder must pass to become (or stay) the worktrees root: the
 * shape rules of {@link checkWorktreesRootShape}; if it exists, a directory
 * that is empty or already carries {@link WORKTREES_ROOT_MARKER}; if not, a
 * nearest existing ancestor that is a directory; and not inside a git
 * repository (its work tree or its `.git`). Writability is proved by
 * {@link adoptWorktreesRoot}, which writes the marker. Never throws.
 */
export async function validateWorktreesRoot(
  raw: string,
  ctx: WorktreesRootCheckContext,
  probe: GitProbe = defaultGitProbe,
): Promise<{ ok: true; value: WorktreesRootValidation } | { ok: false; error: string }> {
  const shape = checkWorktreesRootShape(raw, ctx);
  if (!shape.ok) return shape;
  const target = shape.path;
  let exists = false;
  try {
    const st = statSync(target);
    if (!st.isDirectory()) return { ok: false, error: "that path is a file, not a folder" };
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    let entries: string[];
    try {
      entries = readdirSync(target);
    } catch {
      return { ok: false, error: "the folder can't be read" };
    }
    const marked = entries.includes(WORKTREES_ROOT_MARKER);
    if (!marked && entries.some((e) => !IGNORABLE_ENTRIES.has(e))) {
      return { ok: false, error: "the folder must be empty (or one used for workspaces before)" };
    }
  }
  const probeDir = exists ? target : nearestExistingDir(path.dirname(target));
  if (!probeDir) return { ok: false, error: "the folder can't be created there" };
  const repo = await probe(probeDir);
  if (repo?.gitDir) return { ok: false, error: "the folder must not be inside a repository's .git folder" };
  if (repo) {
    return { ok: false, error: `the folder is inside the git repository at ${repo.toplevel}; choose one outside any repository` };
  }
  return { ok: true, value: { path: target, exists } };
}

/**
 * Create the folder if needed (0700) and write the marker, which also proves
 * the folder is writable. Returns an error sentence on failure.
 */
export function adoptWorktreesRoot(root: string): string | null {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch (e) {
    return `the folder can't be created: ${e instanceof Error ? e.message : String(e)}`;
  }
  const marker = path.join(root, WORKTREES_ROOT_MARKER);
  try {
    // A symlink planted at the marker's name must not redirect the write.
    if (existsSync(marker) && lstatSync(marker).isFile()) return null;
    if (existsSync(marker)) return "the folder holds something unexpected where its marker file goes";
    writeFileSync(marker, MARKER_TEXT, { mode: 0o600, flag: "wx" });
    return null;
  } catch (e) {
    return `the folder isn't writable: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function hasMarker(root: string): boolean {
  try {
    return lstatSync(path.join(root, WORKTREES_ROOT_MARKER)).isFile();
  } catch {
    return false;
  }
}

function checkContext(others: readonly string[]): WorktreesRootCheckContext {
  return { home: homedir(), dataDir, otherRoots: [DEFAULT_WORKTREES_DIR, ...others] };
}

function parseHistory(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
  } catch {
    return [];
  }
}

// ── load and set ────────────────────────────────────────────────────────────

/**
 * Load the preference into the in-memory cache. Called at boot after the
 * database is ready and before `reconcileOrphans`. A stored folder that fails
 * validation, or exists without the marker, is ignored (new worktrees go to
 * the default) and logged; an earlier folder is trusted only while it still
 * carries the marker. Never throws.
 */
export async function loadWorktreesRoot(
  opts: { log?: (m: string) => void; probe?: GitProbe } = {},
): Promise<void> {
  const log = opts.log ?? ((m: string) => console.log(m));
  let storedRoot: string | null = null;
  let storedHistory: string[] = [];
  try {
    storedRoot = await preferences.get(WORKTREES_ROOT_PREF);
    storedHistory = parseHistory(await preferences.get(WORKTREES_ROOT_HISTORY_PREF));
  } catch (e) {
    log(`[agetor] workspace folder: preferences unreadable, using the default (${e instanceof Error ? e.message : String(e)})`);
  }
  const trustedHistory: string[] = [];
  for (const h of storedHistory.slice(0, WORKTREES_ROOT_HISTORY_MAX)) {
    const shape = checkWorktreesRootShape(h, checkContext(trustedHistory));
    if (shape.ok && !isDefaultWorktreesRoot(shape.path) && hasMarker(shape.path) && !trustedHistory.includes(shape.path)) {
      trustedHistory.push(shape.path);
    }
  }
  let root: string | null = null;
  if (storedRoot) {
    const others = trustedHistory.filter((h) => h !== path.resolve(storedRoot!));
    const v = await validateWorktreesRoot(storedRoot, checkContext(others), opts.probe);
    if (!v.ok) {
      log(`[agetor] workspace folder ${storedRoot} ignored: ${v.error}; new worktrees go to ${DEFAULT_WORKTREES_DIR}`);
    } else if (!isDefaultWorktreesRoot(v.value.path)) {
      const err = adoptWorktreesRoot(v.value.path);
      if (err) log(`[agetor] workspace folder ${v.value.path} ignored: ${err}; new worktrees go to ${DEFAULT_WORKTREES_DIR}`);
      else root = v.value.path;
    }
  }
  configured = root;
  history = trustedHistory.filter((h) => h !== root);
}

let setChain: Promise<unknown> = Promise.resolve();

/**
 * Change where new worktrees go. `null` (or the default path) returns to the
 * default. The folder is validated, created if missing and marked; the
 * previous custom folder moves to the history so its tasks can still be torn
 * down. Writes are serialized. Existing tasks are never moved.
 */
export function setWorktreesRoot(
  raw: string | null,
  opts: { probe?: GitProbe } = {},
): Promise<{ ok: true; info: WorktreesRootInfo } | { ok: false; error: string }> {
  const run = async (): Promise<{ ok: true; info: WorktreesRootInfo } | { ok: false; error: string }> => {
    let next: string | null = null;
    if (raw !== null && raw.trim() !== "") {
      const shape = checkWorktreesRootShape(raw, checkContext(history));
      if (!shape.ok) return shape;
      if (!isDefaultWorktreesRoot(shape.path)) {
        // An earlier folder may be picked again: it is not an overlap with itself.
        const others = history.filter((h) => h !== shape.path);
        const v = await validateWorktreesRoot(shape.path, checkContext(others), opts.probe);
        if (!v.ok) return v;
        const err = adoptWorktreesRoot(v.value.path);
        if (err) return { ok: false, error: err };
        next = v.value.path;
      }
    }
    const previous = configured;
    let nextHistory = history.filter((h) => h !== next);
    if (previous && previous !== next && !nextHistory.includes(previous)) nextHistory = [previous, ...nextHistory];
    nextHistory = nextHistory.slice(0, WORKTREES_ROOT_HISTORY_MAX);
    await preferences.set(WORKTREES_ROOT_HISTORY_PREF, JSON.stringify(nextHistory));
    if (next) await preferences.set(WORKTREES_ROOT_PREF, next);
    else await preferences.delete(WORKTREES_ROOT_PREF);
    configured = next;
    history = nextHistory;
    return { ok: true, info: worktreesRootInfo() };
  };
  const p = setChain.then(run, run);
  setChain = p.catch(() => {});
  return p;
}

/** What `GET /worktrees-root` and Settings show. */
export function worktreesRootInfo(): WorktreesRootInfo {
  return {
    path: worktreesDir(),
    defaultPath: DEFAULT_WORKTREES_DIR,
    isDefault: configured === null,
    previous: [...history],
  };
}

/** Test seam: set the cache directly (no preference write, no validation). */
export function __setWorktreesRootForTests(next: { root?: string | null; history?: string[] }): void {
  if ("root" in next) configured = next.root ? path.resolve(next.root) : null;
  if (next.history) history = next.history.map((h) => path.resolve(h));
}
