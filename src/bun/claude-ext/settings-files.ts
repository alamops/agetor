/**
 * Claude's settings files on disk, for `settings-edit.ts`: which file a target names, how each is read and written, the lock an
 * edit and a launch share, the saved originals "Undo" reads, and the git exclude line of a local file Agetor created.
 *
 * Two kinds of file, never to be mixed (docs/architecture/security.md): an account's own `settings.json` is read no-follow and
 * written by `atomicWriteFile`; a file inside a project folder is only touched through `task-dir-fs.ts`, and so is the
 * repository's exclude file.
 */

import { createHash } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { SettingsTargetKind } from "../../shared/claude-ext.ts";
import { isRepository } from "../claude-trust.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { harnesses } from "../db-async.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { atomicWriteFile } from "../harness-file-transfer.ts";
import type { ReplacedOriginal } from "../harness-mirror.ts";
import { isPlainDirBelow, readAccountFileText, readTextNoFollow } from "../no-follow.ts";
import { IS_MAC, IS_WINDOWS } from "../platform.ts";
import {
  checkClaudeDirFile,
  readClaudeDirFile,
  readTaskDirFile,
  removeClaudeDirFile,
  taskDirExists,
  taskDirIsSymlink,
  taskDirOwners,
  taskDirRealpath,
  writeClaudeDirFile,
  writeTaskDirFileAtomic,
  type ClaudeDirResult,
} from "../task-dir-fs.ts";
import { ExtError, type ConfigRead, type SettingsTarget } from "./types.ts";

/** A real settings file is a few KB; past this it is not one to rewrite. */
export const SETTINGS_MAX_BYTES = 1024 * 1024;

/** One settings file. `root` is the account's config dir, or the project folder that holds `.claude`. */
export interface SettingsFile {
  kind: SettingsTargetKind;
  root: string;
  path: string;
}

/** The project's files: in `<folder>/.claude`. */
export type ProjectTarget = Extract<SettingsTarget, { folder: string }>;
type ProjectKind = ProjectTarget["kind"];

const PROJECT_FILE_NAMES: Record<ProjectKind, string> = {
  local: "settings.local.json",
  "local-worktree": "settings.local.json",
  project: "settings.json",
};

export function isProjectKind(kind: unknown): kind is ProjectKind {
  return typeof kind === "string" && Object.hasOwn(PROJECT_FILE_NAMES, kind);
}

/** An account's own `settings.json`, as `user` (the stack's) or `own` (exactly this account's) target. */
export function userSettingsFile(configDir: string, kind: "user" | "own" = "user"): SettingsFile {
  const root = path.resolve(configDir);
  return { kind, root, path: path.join(root, "settings.json") };
}

export function projectSettingsFile(target: ProjectTarget): SettingsFile {
  const root = path.resolve(target.folder);
  return { kind: target.kind, root, path: path.join(root, ".claude", PROJECT_FILE_NAMES[target.kind]) };
}

const isAccountFile = (file: SettingsFile): boolean => file.kind === "user" || file.kind === "own";

/* ── A project folder whose `.claude` is an account's ──────────────────── */

/**
 * Where Claude accounts keep their settings: `~/.claude`, and the config folder of every Claude account as its sessions get it.
 * The home folder is `HOME` as it is now, as Claude reads it; Bun keeps the one it started with.
 */
export async function claudeAccountFolders(): Promise<string[]> {
  const accounts = (await harnesses.list()).filter((h) => h.kind === "claude-code");
  const home = (!IS_WINDOWS && process.env.HOME) || homedir();
  return [path.join(home, ".claude"), ...accounts.map((h) => claudeConfigDirFor(h))];
}

/**
 * The real path of `p`; for a part that is not there yet, the real path of what is there with the rest of `p` after it. It asks
 * the file system in this process, so only for a folder Agetor itself knows (an account's configured one): a path read from a
 * file an agent can write goes through {@link recordedFolderKey}, or it could point the core at a folder macOS protects.
 */
export function realFolderPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(realFolderPath(parent), path.basename(abs));
  }
}

/** macOS and Windows folders are case-blind by default: one folder can be spelled two ways. */
const sameFolderKey = (p: string): string => (IS_MAC || IS_WINDOWS ? p.toLowerCase() : p);

/** What two spellings of one folder have in common: its real path, case-folded where folders are case-blind. As {@link realFolderPath}, for a folder Agetor knows. */
export const folderKeyOf = (dir: string): string => sameFolderKey(realFolderPath(dir));

/**
 * The key of a folder a backup or a journal file names, from its text alone: nothing is looked up. Records keep an account's
 * folder by its real path, so this equals {@link folderKeyOf} of any spelling of that folder.
 */
export const recordedFolderKey = (p: string): string => sameFolderKey(path.resolve(p));

/**
 * Whether `<folder>/.claude` is where a Claude account keeps its own settings (`accounts`, from `claudeAccountFolders`): a task in
 * the home folder, say. Its `settings.json` is then that account's own file, and an edit of it as the project's would go around
 * the account's lock, its stack's copy and the copy's gate. Real paths are compared, and a `.claude` that is not there yet by
 * where a write would make it. Null when the folder could not be looked at.
 */
export async function isAccountSettingsFolder(folder: string, accounts: readonly string[]): Promise<boolean | null> {
  const dir = path.resolve(folder);
  const real = await taskDirRealpath(path.join(dir, ".claude"));
  const parent = real === null ? await taskDirRealpath(dir) : null;
  if (real === null && parent === null) return null;
  const own = sameFolderKey(real ?? path.join(parent!, ".claude"));
  return accounts.some((a) => folderKeyOf(a) === own);
}

/** For a project's file about to be changed: refuses one in an account's own settings folder, and one that could not be told. */
async function refuseAccountFolder(file: SettingsFile): Promise<void> {
  const is = await isAccountSettingsFolder(file.root, await claudeAccountFolders());
  if (is === false) return;
  if (is === null) {
    if (!(await taskDirExists(file.root))) throw folderGone(file.path);
    throw new ExtError("ext-changed", `Agetor could not look at the folder of ${file.path}. Nothing was changed; try again.`);
  }
  throw accountFolderError(file.path);
}

const folderGone = (file: string): ExtError => new ExtError("not-found", `The folder of ${file} is no longer there. Nothing was changed.`);

export function accountFolderError(file: string): ExtError {
  return new ExtError(
    "invalid",
    `${file} is where a Claude account keeps its own settings, so it is not changed as this folder's. Nothing was changed.`,
  );
}

/* ── Where Claude reads a working folder's settings ───────────────────── */

/**
 * The project settings files of a session in `cwd`, as Claude Code finds them (the SDK's settings engine: `projectSettings` and
 * `localSettings` in `@anthropic-ai/claude-agent-sdk`):
 * - `project`: `<cwd>/.claude/settings.json`, the working folder's own, also in a sub-folder of a repository;
 * - `local`: `settings.local.json` in the repository's main checkout, but only where Claude keeps it there: on POSIX, in a real
 *   checkout with a `.git` entry (not the git folder of a submodule or of `--separate-git-dir`, not a bare repository, not the home
 *   folder), when the checkout, its `.git` and its `.claude` (if any) belong to the user Agetor runs as. Otherwise the working
 *   folder's own. Null when that could not be told;
 * - `ownLocal`: with `local` in the main checkout, the working folder's own `settings.local.json`, which Claude reads too, under it;
 * - `localInWorktree`: a worktree's task keeps "Only me, this repository" in the worktree, which goes away with it.
 */
export interface SettingsFolders {
  project: string;
  local: string | null;
  ownLocal: string | null;
  localInWorktree: boolean;
}

export interface SettingsFoldersDeps {
  resolveRepoRoots: ConfigRead["resolveRepoRoots"];
  realpath(p: string): Promise<string | null>;
  owners: typeof taskDirOwners;
  platform: { windows: boolean; uid: number | null; home: string };
}

export const realSettingsFoldersDeps = (resolveRepoRoots: ConfigRead["resolveRepoRoots"]): SettingsFoldersDeps => ({
  resolveRepoRoots,
  realpath: taskDirRealpath,
  owners: taskDirOwners,
  platform: { windows: IS_WINDOWS, uid: typeof process.geteuid === "function" ? process.geteuid() : null, home: homedir() },
});

/** `worktree`: the session runs in a worktree Agetor made, so an unknown main checkout is not the folder itself. */
export async function settingsFoldersOf(cwd: string, worktree: boolean, deps: SettingsFoldersDeps): Promise<SettingsFolders> {
  const here = (local: string | null, inWorktree = false): SettingsFolders =>
    ({ project: cwd, local, ownLocal: null, localInWorktree: inWorktree && local !== null });
  const roots = await deps.resolveRepoRoots(cwd);
  // git could not say, so the folder may be a worktree or a sub-folder of a checkout that keeps it. Never a guess: an edit of the
  // folder's own file would be one Claude reads under the checkout's, or not at all.
  if (roots === "unknown") return here(null);
  // With no repository Claude keeps it in the folder. A worktree Agetor made has one, whatever its `.git` says now.
  if (!isRepository(roots)) return here(worktree ? null : cwd);
  const [realMain, realCwd, realHome] = await Promise.all([deps.realpath(roots.main), deps.realpath(cwd), deps.realpath(deps.platform.home)]);
  if (realMain === null || realCwd === null) return here(null);
  if (realMain === realCwd) return here(cwd);
  const inCwd = here(cwd, worktree);
  if (roots.bare || deps.platform.windows || deps.platform.uid === null || realMain === realHome) return inCwd;
  const owners = await deps.owners(roots.main);
  if (owners === null) return here(null);
  const uid = deps.platform.uid;
  const mine = owners.root === uid && owners.git === uid && (owners.claude === null || owners.claude === uid);
  return mine ? { project: cwd, local: roots.main, ownLocal: cwd, localInWorktree: false } : inCwd;
}

/**
 * The same for a worktree still to be cut from the repository of `workdir`: where a session at its top level will read its
 * settings. The worktree has no path yet, so `project` and `ownLocal` hold a name that stands for it; only `local` is a folder
 * there is, when it is not that name too.
 */
export function settingsFoldersOfNewWorktree(workdir: string, deps: SettingsFoldersDeps): Promise<SettingsFolders> {
  const worktree = path.join(path.resolve(workdir), "a worktree not cut yet");
  return settingsFoldersOf(worktree, true, {
    ...deps,
    resolveRepoRoots: () => deps.resolveRepoRoots(workdir),
    realpath: (p) => (p === worktree ? Promise.resolve(worktree) : deps.realpath(p)),
  });
}

/* ── The path lock ──────────────────────────────────────────────────────── */

const pathTails = new Map<string, Promise<void>>();

/** One key per file, however its folder is spelled: a launch gets the task's folder as stored, an edit the one git reports. */
async function lockKey(file: string): Promise<string> {
  const dir = path.dirname(path.resolve(file));
  const real = await taskDirRealpath(dir);
  if (real !== null) return path.join(real, path.basename(file));
  // `.claude` is not there yet: its parent's real path gives the key it will have once it is.
  const parent = await taskDirRealpath(path.dirname(dir));
  return path.join(parent ?? path.dirname(dir), path.basename(dir), path.basename(file));
}

/**
 * Run `fn` alone among everything Agetor does to one settings file: an edit, an undo, and the cleanup every Claude launch makes
 * (`repairClaudeSettings`). Not re-entrant: `fn` must not lock the same file again. It is always the innermost lock: an edit of
 * an account's file takes the account's lock first, and nothing inside `fn` waits for another lock, so no launch can deadlock.
 * What needs two files at once asks for both here (`withSettingsPathLocks`). A change of a repository's servers holds the lock of
 * the folder's `.mcp.json` while its `claude mcp` commands run, up to three for an edit, so a waiter there can wait for minutes.
 */
export async function withSettingsPathLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  return inPathQueue(await lockKey(file), fn);
}

/** The same for several files at once. They are always taken in one order, so two callers never wait for each other. */
export async function withSettingsPathLocks<T>(files: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(await Promise.all(files.map(lockKey)))].sort();
  return keys.reduceRight<() => Promise<T>>((inner, key) => () => inPathQueue(key, inner), fn)();
}

function inPathQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (pathTails.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  pathTails.set(key, tail);
  void tail.then(() => {
    if (pathTails.get(key) === tail) pathTails.delete(key);
  });
  return run;
}

/* ── Reading and writing ────────────────────────────────────────────────── */

/** What `settings-edit.ts` does to a file, behind one interface so a test can change the file between two steps. */
export interface SettingsFileIo {
  /**
   * The file's text, or null when there is none. Throws `ExtError` for a link at an account's file or a file that cannot be
   * read. A project's file reached through a link (at `.claude` or at the file) is followed, as Claude does, so a list still
   * shows what is in force; `linked` says so, and nothing edits it.
   */
  read(file: SettingsFile): Promise<string | null>;
  /** Whether a project's file is reached through a link: true, false, or null when that could not be told. False for an account's. */
  linked(file: SettingsFile): Promise<boolean | null>;
  /**
   * The same as `read` for a file about to be written or removed: a link is refused (`ext-settings-symlink`) whichever file it
   * is. A project's file is used only where its folder is really `<real project folder>/.claude`, checked again by every write.
   */
  readForEdit(file: SettingsFile): Promise<string | null>;
  write(file: SettingsFile, text: string): Promise<void>;
  remove(file: SettingsFile): Promise<void>;
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/** The reason stays in Agetor's log: it can quote the system tool's own output. */
function unreadable(file: string, reason: string): ExtError {
  console.warn(`[agetor:claude-ext] cannot read ${file}: ${reason}`);
  return new ExtError(
    "ext-settings-unparsable",
    `Agetor could not read ${file}. It must be a regular file you can read, of at most 1 MB.`,
    { path: file },
  );
}

/**
 * An account's `settings.json` that is a symbolic link (a dotfiles setup) is refused whatever the disclaim switch says. The
 * account helpers would follow the link or fail on it depending on that switch, and the write would replace it with a file.
 */
function refuseAccountLink(file: string): "file" | "missing" {
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if (errnoCode(e) === "ENOENT" || errnoCode(e) === "ENOTDIR") return "missing";
    throw unreadable(file, (e as Error).message);
  }
  if (st.isSymbolicLink()) throw isLink(file);
  return "file";
}

function isLink(file: string): ExtError {
  return new ExtError(
    "ext-settings-symlink",
    `${file} is, or is reached through, a symbolic link, and Agetor does not edit through links. Edit the file it leads to.`,
    { path: file },
  );
}

/** What an operation on a project's file in its own `.claude` came to, as the edit's answer. */
function used(file: SettingsFile, r: ClaudeDirResult): string | null {
  switch (r.kind) {
    case "ok":
      return r.text;
    case "missing":
      return null;
    case "link":
      throw isLink(file.path);
    case "error":
      throw unreadable(file.path, r.message);
  }
}

export const settingsFileIo: SettingsFileIo = {
  async read(file) {
    if (isAccountFile(file)) {
      if (refuseAccountLink(file.path) === "missing") return null;
      try {
        return readAccountFileText(file.path, SETTINGS_MAX_BYTES);
      } catch (e) {
        if (errnoCode(e) === "ENOENT") return null;
        throw unreadable(file.path, (e as Error).message);
      }
    }
    const own = await readClaudeDirFile(file.root, path.basename(file.path), SETTINGS_MAX_BYTES);
    if (own.kind !== "link") return used(file, own);
    const read = await readTaskDirFile(file.path, SETTINGS_MAX_BYTES);
    if (read.kind === "error") throw unreadable(file.path, read.message);
    return read.kind === "ok" ? read.text : null;
  },

  async linked(file) {
    if (isAccountFile(file)) return false;
    const r = await checkClaudeDirFile(file.root, path.basename(file.path));
    return r.kind === "link" ? true : r.kind === "error" ? null : false;
  },

  async readForEdit(file) {
    if (isAccountFile(file)) return settingsFileIo.read(file);
    await refuseAccountFolder(file);
    return used(file, await readClaudeDirFile(file.root, path.basename(file.path), SETTINGS_MAX_BYTES));
  },

  async write(file, text) {
    if (isAccountFile(file)) return atomicWriteFile(file.path, text, { root: file.root });
    await refuseAccountFolder(file);
    const wrote = await writeClaudeDirFile(file.root, path.basename(file.path), text);
    // The project folder itself is gone: nothing was written, and nothing is made in its place.
    if (wrote.kind === "missing") throw folderGone(file.path);
    used(file, wrote);
  },

  async remove(file) {
    if (isAccountFile(file)) return unlinkSync(file.path);
    await refuseAccountFolder(file);
    used(file, await removeClaudeDirFile(file.root, path.basename(file.path)));
  },
};

const CHILD_TIMEOUT_MS = 10_000;

/** Run a system tool or git through `coreSpawn`; null when it could not run or took too long. Never throws. */
async function runChild(argv: string[], cwd: string): Promise<{ code: number; stdout: string } | null> {
  // An exported GIT_DIR and the like would point git at another repository than the folder's own.
  const noGit: Record<string, undefined> = {};
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith("GIT_")) noGit[key] = undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const proc = coreSpawn(argv, {
      cwd,
      env: childEnv({ ...noGit, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    }) as Bun.Subprocess<"ignore", "pipe", "ignore">;
    timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, CHILD_TIMEOUT_MS);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return timedOut ? null : { code, stdout };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ── Git's exclude file ─────────────────────────────────────────────────── */

/** `info/exclude` is shared by all worktrees of the repository, and `**` also covers a project in a subfolder. */
const EXCLUDE_LINE = "**/.claude/settings.local.json";
const EXCLUDE_MAX_BYTES = 1024 * 1024;

/**
 * Keep a local settings file Agetor has just created out of the user's commits: one line in the repository's own
 * `info/exclude`, which is never committed, unless git already ignores the file. Nothing outside a repository. An exclude file
 * that could not be written back as it is (a link, patterns that are not UTF-8) is left alone. Never throws: the edit itself is
 * done, and a file git lists as untracked is no reason to report it as failed.
 */
export async function excludeLocalSettings(folder: string): Promise<void> {
  try {
    // --no-index: whether a pattern covers it, without reading the index.
    const ignored = await runChild(["git", "check-ignore", "--quiet", "--no-index", "--", ".claude/settings.local.json"], folder);
    // 0: ignored already. 128: not a repository, or git failed. Only 1 says "not ignored".
    if (ignored?.code !== 1) return;
    // Not `--git-path info/exclude`: git resolves a link there, and the check below would only see what it points to.
    const where = await runChild(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], folder);
    const gitDir = where?.code === 0 ? where.stdout.replace(/\r?\n$/, "") : "";
    if (!path.isAbsolute(gitDir)) return;
    const file = path.join(gitDir, "info", "exclude");
    await withSettingsPathLock(file, async () => {
      // The folder too: through a linked `info` the file itself is a plain one, somewhere else.
      for (const at of [path.dirname(file), file]) {
        if ((await taskDirIsSymlink(at)) !== false) throw new Error("the exclude file or its folder is, or may be, a symbolic link");
      }
      const read = await readTaskDirFile(file, EXCLUDE_MAX_BYTES);
      if (read.kind === "error") throw new Error(read.message);
      const text = read.kind === "ok" ? read.text : "";
      if (text.includes("\uFFFD")) throw new Error("the exclude file is not valid UTF-8 text");
      if (text.split(/\r?\n/).includes(EXCLUDE_LINE)) return;
      const gap = text === "" || text.endsWith("\n") ? "" : "\n";
      await writeTaskDirFileAtomic(file, `${text}${gap}${EXCLUDE_LINE}\n`, { mkdirParent: true });
    });
  } catch (e) {
    console.warn(`[agetor:claude-ext] could not add the local settings file of ${folder} to git's exclude list: ${(e as Error).message}`);
  }
}

/* ── Saved originals ────────────────────────────────────────────────────── */

/** What one edit replaced, in one file so the text and the facts "Undo" checks can never come apart. */
export interface SettingsBackup {
  target: SettingsTarget;
  path: string;
  /** For an account's own file: the real path of its folder as it was then, so that a removal compares it by its text (`recordedFolderKey`). */
  folder?: string;
  /** The text before the edit; null when the edit created the file. */
  before: string | null;
  /** `textHash` of what the edit wrote. */
  wrote: string;
  /**
   * The id of the original of the other project file the same change wrote (a skill switch is in the main checkout's local file
   * and in the worktree's own): undoing this one puts both back, or neither. One step only: what that one names is not followed.
   */
  also?: string;
  /**
   * A skill switch of its own that the same change took out of a stack's backup account, on the original of the stack's first
   * account: `value` as it was stored. Undoing gives it back once the stack's copy has run.
   */
  own?: { harnessId: string; name: string; value: unknown };
  /**
   * The entries of the stack's backup accounts that the copy of the change replaced, on the original of the stack's first account:
   * names and hashes, no values. Undoing gives each account its own back (`AccountWriteOptions.giveBack`).
   */
  replaced?: ReplacedOriginal[];
  /**
   * The stack's other accounts that have the change from its copy (harness ids), on the original of the stack's first account: an undo names the
   * ones it cannot reach any more.
   */
  reached?: string[];
  /** The stack's accounts in which the copy put the stack's value over one of their own, also of something else than the change. */
  overwrote?: string[];
}

/** What can be added to a saved original once the change is whole: the facts an undo needs that were not known when the file was written. */
export type SettingsBackupLink = Pick<SettingsBackup, "also" | "own" | "replaced" | "reached" | "overwrote">;

const BACKUP_DIR = "claude-ext-backups";
const BACKUPS_KEPT = 20;
/** The settings text as a JSON string can be several times its own size. */
const BACKUP_MAX_BYTES = 8 * SETTINGS_MAX_BYTES;
/** `<hash of the path>-<time>`. The only shape ever joined into a path. */
const BACKUP_ID = /^([0-9a-f]{32})-(\d{13})$/;
const BACKUP_FILE = /^(\d{13})\.json$/;

/** A byte order mark is left out: a hash saved while a reader dropped it still matches the file it was taken of. */
export function textHash(text: string): string {
  return createHash("sha256").update(text.replace(/^\uFEFF/, "")).digest("hex");
}

function pathHash(file: string): string {
  return createHash("sha256").update(file).digest("hex").slice(0, 32);
}

/** The times of the originals kept in `dir`, oldest first. */
function backupTimes(dir: string): number[] {
  return readdirSync(dir).flatMap((name) => {
    const m = BACKUP_FILE.exec(name);
    return m ? [Number(m[1])] : [];
  }).sort((a, b) => a - b);
}

/** Save an original and return its id. Call it inside the file's path lock: the ids of one file are numbered there. */
export async function saveBackup(dataDir: string, backup: SettingsBackup): Promise<string> {
  const hash = pathHash(backup.path);
  const base = path.join(dataDir, BACKUP_DIR);
  const dir = path.join(base, hash);
  const plain = isPlainDirBelow(dataDir, dir);
  const times = plain ? backupTimes(dir) : [];
  // Later than every other one, also when the clock went back or two edits share a millisecond.
  const time = Math.max(Date.now(), (times.at(-1) ?? 0) + 1);
  // An account's file is in a folder Agetor knows, so its real path is asked for here and never of a record.
  const record = "folder" in backup.target ? backup : { ...backup, folder: realFolderPath(path.dirname(backup.path)) };
  await atomicWriteFile(path.join(dir, `${time}.json`), JSON.stringify(record), { root: dataDir });
  chmodSync(base, 0o700);
  chmodSync(dir, 0o700);
  for (const old of [...times, time].slice(0, -BACKUPS_KEPT)) unlinkSync(path.join(dir, `${old}.json`));
  return `${hash}-${time}`;
}

function backupPath(dataDir: string, id: string): { file: string; dir: string; hash: string } | null {
  const m = typeof id === "string" ? BACKUP_ID.exec(id) : null;
  if (!m) return null;
  const dir = path.join(dataDir, BACKUP_DIR, m[1]!);
  return { file: path.join(dir, `${m[2]}.json`), dir, hash: m[1]! };
}

/** Throws `ExtError`: `invalid` for an id Agetor never gives out, `not-found` for one it no longer has. */
export function loadBackup(dataDir: string, id: string): SettingsBackup {
  const at = backupPath(dataDir, id);
  if (!at) throw new ExtError("invalid", "That is not the id of a settings change");
  const backup = isPlainDirBelow(dataDir, at.dir) ? readBackup(at.file, at.hash) : null;
  if (!backup) throw new ExtError("not-found", "The original of that change is no longer saved, so it cannot be undone");
  return backup;
}

/** The original in `file`, or null when there is none or it is not one of the settings file whose path hashes to `hash`. */
function readBackup(file: string, hash: string): SettingsBackup | null {
  try {
    const backup = JSON.parse(readTextNoFollow(file, { maxBytes: BACKUP_MAX_BYTES })) as SettingsBackup | null;
    // Agents can write this folder. The id names the file it belongs to, so an original filed under another one is not used.
    return backup && isBackup(backup) && pathHash(backup.path) === hash ? backup : null;
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") console.warn(`[agetor:claude-ext] cannot read ${file}: ${errnoCode(e) ?? "not a saved original"}`);
    return null;
  }
}

function isBackup(b: SettingsBackup): boolean {
  const t = b.target as { kind?: unknown; harnessId?: unknown; folder?: unknown } | null | undefined;
  if (typeof b.path !== "string" || typeof b.wrote !== "string" || !(b.before === null || typeof b.before === "string")) return false;
  if (b.folder !== undefined && !((t?.kind === "user" || t?.kind === "own") && typeof b.folder === "string")) return false;
  if (b.also !== undefined && !(typeof b.also === "string" && isProjectKind(t?.kind))) return false;
  if (b.own !== undefined && !(t?.kind === "user" && typeof b.own?.harnessId === "string" && typeof b.own.name === "string")) return false;
  if (b.replaced !== undefined && !(t?.kind === "user" && Array.isArray(b.replaced) && b.replaced.every(isReplaced))) return false;
  for (const ids of [b.reached, b.overwrote]) {
    if (ids !== undefined && !(t?.kind === "user" && Array.isArray(ids) && ids.every((id) => typeof id === "string"))) return false;
  }
  if (t?.kind === "user" || t?.kind === "own") return typeof t.harnessId === "string";
  return isProjectKind(t?.kind) && typeof t.folder === "string";
}

/** `parts` is absent for a whole entry; read as that, a list that is not one would give back more than the change replaced. */
const isReplaced = (r: ReplacedOriginal | null): boolean =>
  typeof r?.harnessId === "string" && typeof r.file === "string" && typeof r.key === "string" && typeof r.original === "string"
  && (r.parts === undefined || (Array.isArray(r.parts) && r.parts.every((at) => Array.isArray(at) && at.every((name) => typeof name === "string"))));

/** Adds to a saved original what the same change did elsewhere, so that its undo takes that back too. Throws as `loadBackup` does. */
export async function amendBackup(dataDir: string, id: string, link: SettingsBackupLink): Promise<void> {
  const backup = { ...loadBackup(dataDir, id), ...link };
  await atomicWriteFile(backupPath(dataDir, id)!.file, JSON.stringify(backup), { root: dataDir });
}

/** Forget an original that nothing can be undone with: the edit's write failed, or its one undo was made. Best effort. */
export function dropBackup(dataDir: string, id: string): void {
  const at = backupPath(dataDir, id);
  try {
    if (at) unlinkSync(at.file);
  } catch {
    /* already gone */
  }
}

/**
 * Deletes the originals of the own settings files of accounts that no longer exist: they hold whatever the file held, secrets
 * included, and nothing can undo onto them. Those of a file another Claude account keeps its settings in stay, and so do those of
 * a project's file. One that cannot be read as an original goes with the others of its file. Call it once the account's row is
 * deleted. What cannot be deleted is logged by name, and goes when the next account is removed.
 */
export async function dropBackupsOfRemovedAccounts(dataDir: string): Promise<void> {
  const base = path.join(dataDir, BACKUP_DIR);
  if (!isPlainDirBelow(dataDir, base)) return;
  const all = await harnesses.list();
  const ids = new Set(all.map((h) => h.id));
  // Both spellings of each account's folder; a record's folder is compared by its text only, for an agent can write a record.
  const inUse = new Set((await claudeAccountFolders()).flatMap((dir) => [folderKeyOf(dir), recordedFolderKey(dir)]));
  for (const hash of readdirSync(base)) {
    // One settings file's originals at a time: the core has other work to do in between.
    await new Promise((next) => setImmediate(next));
    const dir = path.join(base, hash);
    if (!isPlainDirBelow(dataDir, dir)) continue;
    const saved = backupTimes(dir).map((time) => path.join(dir, `${time}.json`)).map((file) => ({ file, backup: readBackup(file, hash) }));
    const known = saved.flatMap(({ backup }) => (backup ? [backup] : []));
    const left = known.some(({ target, path: of, folder }) => "folder" in target || ids.has(target.harnessId)
      || [path.dirname(of), folder].some((at) => at !== undefined && inUse.has(recordedFolderKey(at))));
    if (known.length === 0 || left) continue;
    for (const { file } of saved) {
      try {
        unlinkSync(file);
      } catch (e) {
        console.warn(`[agetor:claude-ext] cannot delete ${file}: ${errnoCode(e) ?? "error"}`);
      }
    }
    try {
      rmdirSync(dir);
    } catch (e) {
      if (errnoCode(e) !== "ENOTEMPTY") console.warn(`[agetor:claude-ext] cannot delete ${dir}: ${errnoCode(e) ?? "error"}`);
    }
  }
}
