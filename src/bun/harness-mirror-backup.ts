/**
 * Originals saved before a mirror run overwrites or removes something a backup
 * account already had (docs/architecture/harness-stacks.md, plan D9).
 *
 * Layout under `<dataDir>/mirror-backups/<harnessId>/`:
 * - `files/<rel>`: a whole file, byte for byte;
 * - `links/<rel>`: a symlink's target, as text;
 * - `keys/<encoded file>.json`: one JSON object per merged file, key path ->
 *   the original value (a string of block text for TOML).
 *
 * The directory lives in the data dir, never inside an account root (an agent
 * writes those). Directories are 0700, files 0600 and every write is atomic. A
 * file or link that is already backed up is not backed up again, so what is
 * saved is never a value an earlier mirror wrote; of the keys of a merged file
 * the mirror itself says what is the account's own. Backups
 * can hold secrets (an env value the mirror replaced), which is why they are
 * 0600 and are removed with the account.
 *
 * Nothing here trusts a provenance row: refs are recomputed from the harness id
 * and the relative path, never taken from a row's text. Nor does it trust the
 * directory tree: the data dir is agent-writable, so every access resolves its
 * ref through {@link resolveBackupPath}, which lstats each component from
 * `mirror-backups/` down and treats a symlink or non-directory parent as
 * missing (it never follows one). Reads open no-follow handles and are
 * asynchronous; removal walks the tree cooperatively without following links.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { lstat, open, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { assertSafeRelPath, atomicWriteFile, copyRegularFileDetailed } from "./harness-file-transfer.ts";
import { dataDir } from "./db-path.ts";
import { READ_NOFOLLOW } from "./no-follow.ts";
import { isSafePathSegment } from "../shared/harness-mirror.ts";

/** Largest file a backup will hold (matches the mirror's own merged-file cap
 *  scaled up for a skill's bundled assets). The mirror plans a larger file it
 *  would have to back up as a skip, so a preview and a run agree. */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

function backupsRoot(): string {
  return path.join(dataDir, "mirror-backups");
}

function assertSafeId(harnessId: string): void {
  if (!isSafePathSegment(harnessId)) throw new Error("invalid account id for a mirror backup");
}

function harnessDir(harnessId: string): string {
  assertSafeId(harnessId);
  return path.join(backupsRoot(), harnessId);
}

/** Create `dir` and every missing ancestor below the data dir as 0700, refusing
 *  a symlinked or non-directory component. */
function ensureBackupDir(dir: string): void {
  const rel = path.relative(dataDir, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("backup path escapes the data directory");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let cur = dataDir;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      mkdirSync(cur, { mode: 0o700 });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("refusing a backup path through a non-directory");
  }
}

/** The ref (relative to the mirror-backups directory) of a file original. */
export function fileBackupRef(harnessId: string, rel: string): string {
  assertSafeId(harnessId);
  assertSafeRelPath(rel);
  return `${harnessId}/files/${rel}`;
}

function linkBackupRef(harnessId: string, rel: string): string {
  assertSafeId(harnessId);
  assertSafeRelPath(rel);
  return `${harnessId}/links/${rel}`;
}

/** The ref of the saved originals of one merged file's keys (a key row's `backupRef`). */
export function keyBackupRef(harnessId: string, file: string): string {
  assertSafeId(harnessId);
  assertSafeRelPath(file);
  return `${harnessId}/keys/${encodeURIComponent(file)}.json`;
}

function modeRef(harnessId: string, rel: string): string {
  assertSafeId(harnessId);
  assertSafeRelPath(rel);
  return `${harnessId}/modes/${rel}`;
}

function absForRef(ref: string): string {
  const abs = path.resolve(backupsRoot(), ref);
  const rel = path.relative(backupsRoot(), abs);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("backup ref escapes the backups directory");
  return abs;
}

/**
 * Resolve a ref to an absolute path AND verify the chain from the data dir is
 * plain: `mirror-backups/` and every parent directory of the leaf must be a
 * real directory (a missing one is fine: nothing is there). Returns null, with
 * a warning, when a component is a symlink or not a directory. The leaf itself
 * is the caller's business (reads open it no-follow; an unlink or atomic
 * rename only ever touches the link, never its target). Throws on a ref that
 * escapes the store.
 */
function resolveBackupPath(ref: string): string | null {
  const abs = absForRef(ref);
  const rel = path.relative(backupsRoot(), abs);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = backupsRoot();
  const chain = [cur];
  for (const part of parts.slice(0, -1)) {
    cur = path.join(cur, part);
    chain.push(cur);
  }
  for (const dir of chain) {
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      // Missing: so is the leaf. A folder that cannot be looked into fails again where the leaf is opened.
      return abs;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      console.warn(`[harness-mirror] a mirror backup path goes through a non-directory (${path.basename(dir)}) — treated as missing`);
      return null;
    }
  }
  return abs;
}

/** Like {@link resolveBackupPath}, but a write needs a usable path. */
function resolveForWrite(ref: string): string {
  const abs = resolveBackupPath(ref);
  if (abs === null) throw new Error("refusing a backup path through a symlink or non-directory");
  return abs;
}

function exists(p: string | null): boolean {
  if (p === null) return false;
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

async function readBounded(p: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(p, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`not a regular file: ${p}`);
    if (st.size > maxBytes) throw new Error("file too large");
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < buf.length) {
      const { bytesRead } = await handle.read(buf, read, buf.length - read, read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    return buf.subarray(0, read);
  } finally {
    await handle.close();
  }
}

/**
 * Save the regular file at `src` as the original of `rel`, plus its permission
 * bits. Without `force`, an original that is already saved is kept (the true
 * original is never replaced). A caller passes `force` when no provenance row
 * references the saved entry (an orphan from a dropped row or an earlier
 * Restore) or when the account's own edit must become the original; the
 * caller writes its intent row first, so a crash stays recoverable. The copy is
 * chunked and asynchronous, from a no-follow descriptor. Returns the ref.
 */
export async function backupFileOriginal(
  harnessId: string,
  rel: string,
  src: string,
  opts: { force?: boolean } = {},
): Promise<string> {
  const ref = fileBackupRef(harnessId, rel);
  const dest = resolveForWrite(ref);
  if (!opts.force && exists(dest)) return ref;
  const st = lstatSync(src);
  if (!st.isFile()) throw new Error(`not a regular file: ${src}`);
  ensureBackupDir(path.dirname(dest));
  await copyRegularFileDetailed(src, dest, { root: dataDir, maxBytes: MAX_BACKUP_BYTES });
  const modePath = resolveForWrite(modeRef(harnessId, rel));
  ensureBackupDir(path.dirname(modePath));
  // Permission bits only: never a setuid/setgid/sticky bit.
  await atomicWriteFile(modePath, (st.mode & 0o777).toString(8), { mode: 0o600 });
  return ref;
}

/** The saved permission bits of a file original, or null when there are none. Throws when they cannot be read. */
export async function readBackupMode(harnessId: string, rel: string): Promise<number | null> {
  const saved = await readIfThere(modeRef(harnessId, rel), 16);
  const text = saved?.toString("utf8").trim() ?? "";
  return /^[0-7]{1,4}$/.test(text) ? parseInt(text, 8) & 0o777 : null;
}

/** Save a symlink's target as the original of the link at `rel` (see
 *  {@link backupFileOriginal} for `force`). */
export async function backupLinkOriginal(
  harnessId: string,
  rel: string,
  target: string,
  opts: { force?: boolean } = {},
): Promise<string> {
  const ref = linkBackupRef(harnessId, rel);
  const dest = resolveForWrite(ref);
  if (!opts.force && exists(dest)) return ref;
  ensureBackupDir(path.dirname(dest));
  await atomicWriteFile(dest, target, { mode: 0o600 });
  return ref;
}

/**
 * Every saved original of the merged file `file`, by key path; none when nothing was ever saved. Throws when the store is there and
 * cannot be read: taken for empty, the next write would lose every original in it.
 */
export async function readKeyBackups(harnessId: string, file: string): Promise<Record<string, unknown>> {
  const bytes = await readIfThere(keyBackupRef(harnessId, file), MAX_BACKUP_BYTES);
  if (bytes === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    // Not the parser's message: it can quote a saved value.
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`the saved originals of this file (${resolveBackupPath(keyBackupRef(harnessId, file))}) are not valid JSON`);
  return parsed as Record<string, unknown>;
}

/** Make `all` the saved originals of the merged file `file`, in one write; with none left the store goes. Returns its ref. */
export async function writeKeyBackups(harnessId: string, file: string, all: Readonly<Record<string, unknown>>): Promise<string> {
  const ref = keyBackupRef(harnessId, file);
  if (Object.keys(all).length === 0) {
    await unlinkSafe(ref);
    return ref;
  }
  const dest = resolveForWrite(ref);
  ensureBackupDir(path.dirname(dest));
  await atomicWriteFile(dest, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  return ref;
}

async function unlinkSafe(ref: string): Promise<void> {
  const abs = resolveBackupPath(ref);
  if (abs === null) return;
  try {
    await unlink(abs);
  } catch {
    // Not there.
  }
}

/**
 * Delete the saved original behind a provenance row that is being dropped, so
 * no orphan can shadow a later original. Never throws.
 */
export async function removeBackupEntry(harnessId: string, scope: "file" | "key" | "link", p: string, key: string): Promise<void> {
  try {
    if (scope === "file") {
      await unlinkSafe(fileBackupRef(harnessId, p));
      await unlinkSafe(modeRef(harnessId, p));
    } else if (scope === "link") {
      await unlinkSafe(linkBackupRef(harnessId, p));
    } else {
      const { [key]: gone, ...rest } = await readKeyBackups(harnessId, p);
      if (gone !== undefined) await writeKeyBackups(harnessId, p, rest);
    }
  } catch {
    // Best effort: the next copy of that file writes what it saves over an orphan.
  }
}

/** The bytes at `ref`, or null when nothing is there (a missing file, or a path that is not a plain chain). Any other failure is
 *  thrown: an original that cannot be read now is not one that is gone. */
async function readIfThere(ref: string, maxBytes: number): Promise<Buffer | null> {
  const abs = resolveBackupPath(ref);
  if (abs === null) return null;
  try {
    return await readBounded(abs, maxBytes);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/** The bytes of a file or link backup, or null when there is none. Throws when it is there and cannot be read. */
export function readBackup(ref: string): Promise<Buffer | null> {
  return readIfThere(ref, MAX_BACKUP_BYTES);
}

/** The ref a link original is stored under (a row's `backupRef` for a link). */
export function linkRef(harnessId: string, rel: string): string {
  return linkBackupRef(harnessId, rel);
}

/** Remove every saved original of one account (account delete, or a clean
 *  Restore). Refuses a symlinked `mirror-backups/` or `<id>`, never follows a
 *  link inside the tree (fd-relative removal), runs off the main thread and
 *  never throws. */
export async function removeMirrorBackups(harnessId: string): Promise<void> {
  let dir: string;
  try {
    dir = harnessDir(harnessId);
    for (const p of [backupsRoot(), dir]) {
      const st = await lstat(p);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        console.warn("[harness-mirror] mirror backup directory is a symlink or not a directory — not removed");
        return;
      }
    }
  } catch {
    return;
  }
  try {
    // Bun's recursive `rm` is the fd-relative walker (Zig `deleteTree`): every
    // folder is opened relative to its parent's descriptor with `O_NOFOLLOW`
    // and every entry is unlinked relative to its folder's descriptor, so an
    // agent that swaps a folder for a link mid-delete cannot redirect it out of
    // the store. A path-based walk (ours before, `/bin/rm -rf`, `find -delete`)
    // can be redirected; a spike lost outside files with all three
    // (docs/architecture/harness-stacks.md). It runs off the main thread.
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Best effort: a leftover backup is inert (nothing reads it without a row).
  }
}

/**
 * Remove the saved originals of one of a Claude account's two folders, when
 * only that folder moved: `"claude-json"` is the `.claude.json` key originals,
 * `"config-root"` everything else (file, mode and link originals, and the key
 * originals of `otherMergedFiles`, the account's other merged files). Codex
 * has one folder, so a move there is {@link removeMirrorBackups}. The
 * sub-folders are removed like {@link removeMirrorBackups} removes the
 * account's folder (top folders `lstat`-checked, then the fd-relative `rm`);
 * a key file goes through its recomputed ref, never a listed name. Never
 * throws.
 */
export async function removeFolderBackups(
  harnessId: string,
  folder: "config-root" | "claude-json",
  otherMergedFiles: readonly string[] = [],
): Promise<void> {
  try {
    if (folder === "claude-json") {
      await unlinkSafe(keyBackupRef(harnessId, ".claude.json"));
      return;
    }
    const dir = harnessDir(harnessId);
    const isPlain = async (p: string): Promise<boolean> => {
      let st;
      try {
        st = await lstat(p);
      } catch {
        return false;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        console.warn("[harness-mirror] mirror backup directory is a symlink or not a directory — not removed");
        return false;
      }
      return true;
    };
    if (!(await isPlain(backupsRoot())) || !(await isPlain(dir))) return;
    for (const sub of ["files", "modes", "links"]) {
      const p = path.join(dir, sub);
      if (!(await isPlain(p))) continue;
      try {
        await rm(p, { recursive: true, force: true });
      } catch {
        // Best effort, as in removeMirrorBackups.
      }
    }
    for (const file of otherMergedFiles) {
      if (file !== ".claude.json") await unlinkSafe(keyBackupRef(harnessId, file));
    }
  } catch {
    // Best effort: a leftover backup is inert (nothing reads it without a row).
  }
}
