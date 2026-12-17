/**
 * Claude's settings files on disk, for `settings-edit.ts`: which file a target names, how each is read and written, the lock an
 * edit and a launch share, the saved originals "Undo" reads, and the git exclude line of a local file Agetor created.
 *
 * Two kinds of file, never to be mixed (docs/architecture/security.md): an account's own `settings.json` is read no-follow and
 * written by `atomicWriteFile`; a file inside a project folder is only touched through `task-dir-fs.ts`, and so is the
 * repository's exclude file.
 */

import { createHash } from "node:crypto";
import { chmodSync, lstatSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { SettingsTargetKind } from "../../shared/claude-ext.ts";
import { childEnv, coreSpawn } from "../core-spawn.ts";
import { disclaimEnabled } from "../disclaim.ts";
import { atomicWriteFile } from "../harness-file-transfer.ts";
import { isPlainDirBelow, readAccountFileText, readTextNoFollow } from "../no-follow.ts";
import { readTaskDirFile, taskDirIsSymlink, taskDirRealpath, writeTaskDirFileAtomic } from "../task-dir-fs.ts";
import { ExtError, type SettingsTarget } from "./types.ts";

/** A real settings file is a few KB; past this it is not one to rewrite. */
export const SETTINGS_MAX_BYTES = 1024 * 1024;

/** One settings file. `root` is the account's config dir, or the project folder that holds `.claude`. */
export interface SettingsFile {
  kind: SettingsTargetKind;
  root: string;
  path: string;
}

const PROJECT_FILE_NAMES: Record<Exclude<SettingsTargetKind, "user">, string> = {
  local: "settings.local.json",
  "local-worktree": "settings.local.json",
  project: "settings.json",
};

export function userSettingsFile(configDir: string): SettingsFile {
  const root = path.resolve(configDir);
  return { kind: "user", root, path: path.join(root, "settings.json") };
}

export function projectSettingsFile(target: Exclude<SettingsTarget, { kind: "user" }>): SettingsFile {
  const root = path.resolve(target.folder);
  return { kind: target.kind, root, path: path.join(root, ".claude", PROJECT_FILE_NAMES[target.kind]) };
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
 */
export async function withSettingsPathLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = await lockKey(file);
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
   * read. A project's file that is a link is followed, as Claude does, so a list still shows what is in force.
   */
  read(file: SettingsFile): Promise<string | null>;
  /** The same for a file about to be written or removed: a link is refused whichever file it is. */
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
    `${file} is a symbolic link, and Agetor does not edit through links. Edit the file it points to.`,
    { path: file },
  );
}

const REMOVE_SCRIPT = `/bin/rm -f -- "$1"`;

export const settingsFileIo: SettingsFileIo = {
  async read(file) {
    if (file.kind === "user") {
      if (refuseAccountLink(file.path) === "missing") return null;
      try {
        return readAccountFileText(file.path, SETTINGS_MAX_BYTES);
      } catch (e) {
        if (errnoCode(e) === "ENOENT") return null;
        throw unreadable(file.path, (e as Error).message);
      }
    }
    const read = await readTaskDirFile(file.path, SETTINGS_MAX_BYTES);
    if (read.kind === "error") throw unreadable(file.path, read.message);
    return read.kind === "ok" ? read.text : null;
  },

  async readForEdit(file) {
    if (file.kind !== "user") {
      const link = await taskDirIsSymlink(file.path);
      if (link === null) throw unreadable(file.path, "could not tell whether it is a link");
      if (link) throw isLink(file.path);
    }
    return settingsFileIo.read(file);
  },

  async write(file, text) {
    if (file.kind === "user") await atomicWriteFile(file.path, text, { root: file.root });
    else await writeTaskDirFileAtomic(file.path, text, { mkdirParent: true });
  },

  async remove(file) {
    if (file.kind === "user" || !disclaimEnabled()) {
      unlinkSync(file.path);
      return;
    }
    const r = await runChild(["/bin/sh", "-c", REMOVE_SCRIPT, "sh", file.path], "/");
    if (r?.code !== 0) throw new Error(`could not remove ${file.path}`);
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
      if ((await taskDirIsSymlink(file)) !== false) throw new Error("the exclude file is, or may be, a symbolic link");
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
  /** The text before the edit; null when the edit created the file. */
  before: string | null;
  /** `textHash` of what the edit wrote. */
  wrote: string;
}

const BACKUP_DIR = "claude-ext-backups";
const BACKUPS_KEPT = 20;
/** The settings text as a JSON string can be several times its own size. */
const BACKUP_MAX_BYTES = 8 * SETTINGS_MAX_BYTES;
/** `<hash of the path>-<time>`. The only shape ever joined into a path. */
const BACKUP_ID = /^([0-9a-f]{32})-(\d{13})$/;
const BACKUP_FILE = /^(\d{13})\.json$/;

/** A byte order mark is left out: the disclaimed reader drops it, so the same file hashes alike in both modes. */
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
  await atomicWriteFile(path.join(dir, `${time}.json`), JSON.stringify(backup), { root: dataDir });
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
  let backup: SettingsBackup | null = null;
  try {
    if (isPlainDirBelow(dataDir, at.dir)) {
      backup = JSON.parse(readTextNoFollow(at.file, { maxBytes: BACKUP_MAX_BYTES })) as SettingsBackup;
    }
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") console.warn(`[agetor:claude-ext] cannot read ${at.file}: ${errnoCode(e) ?? "not a saved original"}`);
  }
  // Agents can write this folder. The id names the file it belongs to, so an original filed under another one is not used.
  if (!backup || !isBackup(backup) || pathHash(backup.path) !== at.hash) {
    throw new ExtError("not-found", "The original of that change is no longer saved, so it cannot be undone");
  }
  return backup;
}

function isBackup(b: SettingsBackup): boolean {
  const t = b.target as { kind?: unknown; harnessId?: unknown; folder?: unknown } | null | undefined;
  if (typeof b.path !== "string" || typeof b.wrote !== "string" || !(b.before === null || typeof b.before === "string")) return false;
  if (t?.kind === "user") return typeof t.harnessId === "string";
  return typeof t?.kind === "string" && Object.hasOwn(PROJECT_FILE_NAMES, t.kind) && typeof t.folder === "string";
}

/** Forget the original of an edit whose write failed. Best effort. */
export function dropBackup(dataDir: string, id: string): void {
  const at = backupPath(dataDir, id);
  try {
    if (at) unlinkSync(at.file);
  } catch {
    /* already gone */
  }
}
