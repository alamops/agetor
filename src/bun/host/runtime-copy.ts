// The Windows runtime copy (docs/plans/agent-host-claude-sdk.md P5, F20, F21; T13).
//
// Electrobun's Windows updater waits while any `bun.exe` runs, then deletes the app folder, and it
// cannot delete a folder with a running program in it. So a host must not be named `bun.exe`, must not
// run from the app folder and must not have it as its working directory. The launcher runs the host
// from a copy of the runtime instead:
//
//   <dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe
//
// `<build>` is the build id of the code that started the host and `<runtime>` is 8 hex characters of a
// hash of the source runtime's size and modification time. Both are in the folder name because one
// build can start hosts from two different runtimes (the app's bun.exe and the compiled agetor.exe),
// and a bundled Bun that changes under the same build id is another runtime too. A running host holds
// its copy open, and Windows cannot replace or delete a file that is open, so a different runtime must
// never be written over a copy that may be running. The copy is written to a temporary name in the
// same folder and renamed, so a crash leaves no half-written `agetor-host.exe`.
//
// A runtime is about 100 MB and Defender scans it as it is written, so every file operation here is
// asynchronous: the core's main thread never waits on the copy (CLAUDE.md, core responsiveness).
//
// Copies the current launch does not need are removed at boot (`pruneStaleHostRuntimes` in `launcher.ts`, from
// `reconcileOrphans`, calling `pruneHostRuntimes`); one a running host
// still holds open cannot be deleted and stays until that host ends. On every other platform nothing is
// copied: `prepareHostRuntime` returns the original path and `pruneHostRuntimes` removes nothing.
//
// File access is injected (`fs`, `platform`) so the rules are tested without a Windows machine.

import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

/** The copy's file name: not `bun.exe`, and not a name an updater or a developer's own tooling waits on. */
export const HOST_RUNTIME_EXE = "agetor-host.exe";
const HOST_RUNTIME_DIR = "host-runtime";
const TEMP_PREFIX = ".agetor-host-";
const TEMP_SUFFIX = ".tmp";
const BUILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The copy could not be made. The agent was not started; the message says why and what to check. */
export class HostRuntimeCopyError extends Error {
  readonly source: string;
  readonly target: string;
  constructor(source: string, target: string, reason: string, cause?: unknown) {
    super(
      `Cannot start the agent host: copying its runtime from ${source} to ${target} failed (${reason}). ` +
        "Check that the data folder is writable and has free space, and that security software is not blocking agetor-host.exe.",
    );
    this.name = "HostRuntimeCopyError";
    this.source = source;
    this.target = target;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The file operations the copy uses. All asynchronous. `stat` rejects when the file is not there. */
export interface RuntimeCopyFs {
  stat(file: string): Promise<{ size: number; mtimeMs: number }>;
  mkdir(dir: string, opts: { recursive: true }): Promise<unknown>;
  copyFile(from: string, to: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(file: string, opts: { recursive?: boolean; force?: boolean }): Promise<void>;
  readdir(dir: string): Promise<string[]>;
}

const realFs: RuntimeCopyFs = { stat, mkdir, copyFile, rename, rm, readdir: (dir) => readdir(dir) };

export interface RuntimeCopyOptions {
  /** Default `process.platform`. Only `win32` copies. */
  platform?: NodeJS.Platform;
  fs?: RuntimeCopyFs;
}

export interface PrepareHostRuntimeOptions extends RuntimeCopyOptions {
  dataDir: string;
  /** The runtime to run the host with: `argv[0]` of `resolveHostCommand`. */
  runtimePath: string;
  /** The build id of the running code (`BUILD_ID`, `build-id.ts`). */
  buildId: string;
  /** A name for the temporary file, unique per call. Default: the pid and a random string. */
  tempSuffix?: string;
}

/** `<dataDir>/host-runtime`. */
export function hostRuntimeRoot(dataDir: string): string {
  return path.join(dataDir, HOST_RUNTIME_DIR);
}

/** Eight hex characters that tell one runtime file from another: a hash of its size and modification time. */
export function runtimeDiscriminator(file: { size: number; mtimeMs: number }): string {
  return createHash("sha256").update(`${file.size}:${Math.trunc(file.mtimeMs)}`).digest("hex").slice(0, 8);
}

/** The folder name of one copy: `<build>-<runtime>`. */
export function hostRuntimeDirName(buildId: string, discriminator: string): string {
  return `${buildId}-${discriminator}`;
}

/** `<dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe`. */
export function hostRuntimePath(dataDir: string, buildId: string, discriminator: string): string {
  return path.join(hostRuntimeRoot(dataDir), hostRuntimeDirName(buildId, discriminator), HOST_RUNTIME_EXE);
}

function errReason(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  return typeof code === "string" ? `${code}: ${message}` : message;
}

/** Copies in flight, by target: two launches that need the same copy at once make it once. */
const inFlight = new Map<string, Promise<string>>();

/**
 * The runtime the launcher spawns. On Windows: the versioned copy of this runtime, made now if it is
 * missing or has another size than `runtimePath`. Everywhere else: `runtimePath` itself, unchanged.
 * Rejects with `HostRuntimeCopyError` when the copy cannot be made; nothing was started.
 */
export async function prepareHostRuntime(opts: PrepareHostRuntimeOptions): Promise<string> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return opts.runtimePath;
  const fs = opts.fs ?? realFs;
  if (!BUILD_ID_PATTERN.test(opts.buildId)) {
    throw new HostRuntimeCopyError(opts.runtimePath, path.join(hostRuntimeRoot(opts.dataDir), opts.buildId), `the build id ${JSON.stringify(opts.buildId)} is not usable in a file name`);
  }
  let source: { size: number; mtimeMs: number };
  try {
    source = await fs.stat(opts.runtimePath);
  } catch (e) {
    throw new HostRuntimeCopyError(opts.runtimePath, path.join(hostRuntimeRoot(opts.dataDir), opts.buildId), `the runtime cannot be read: ${errReason(e)}`, e);
  }
  const target = hostRuntimePath(opts.dataDir, opts.buildId, runtimeDiscriminator(source));
  const pending = inFlight.get(target);
  if (pending) return pending;
  const work = copyRuntime(opts, fs, source.size, target).finally(() => inFlight.delete(target));
  inFlight.set(target, work);
  return work;
}

async function copyRuntime(opts: PrepareHostRuntimeOptions, fs: RuntimeCopyFs, size: number, target: string): Promise<string> {
  // A copy of this runtime that is already there with its size is used as it is: a running host may hold it open.
  try {
    if ((await fs.stat(target)).size === size) return target;
  } catch {
    // not there, or unreadable: make it
  }
  const dir = path.dirname(target);
  const temp = path.join(dir, `${TEMP_PREFIX}${opts.tempSuffix ?? `${process.pid}-${Math.random().toString(36).slice(2, 10)}`}${TEMP_SUFFIX}`);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.copyFile(opts.runtimePath, temp);
    if ((await fs.stat(temp)).size !== size) throw new Error("the copy has a different size than the runtime");
    await fs.rename(temp, target);
  } catch (e) {
    try {
      await fs.rm(temp, { force: true });
    } catch {
      // a temporary file that cannot be removed now goes with this build's folder, when a later build prunes it
    }
    // Another core made the same copy while this one did, and a host already runs from it: Windows refuses to rename over an open
    // file. A good copy is there (the size is the runtime's), so it is the one to use; failing the launch would help nobody.
    try {
      if ((await fs.stat(target)).size === size) return target;
    } catch {
      // not there: the copy really failed
    }
    throw new HostRuntimeCopyError(opts.runtimePath, target, errReason(e), e);
  }
  return target;
}

export interface PrepareHostScriptOptions extends RuntimeCopyOptions {
  /** The runtime copy `prepareHostRuntime` returned: the script goes in its folder. */
  runtimeCopy: string;
  /** The bundled host script (`agent-host.js`) the host would run from the app folder. */
  scriptPath: string;
}

/**
 * The script the copied runtime runs. Bun may keep the entry script open without delete sharing, and the updater's `rmdir` of the app
 * folder would then leave a broken app, so on Windows the host script is copied beside the copied runtime and run from there (the
 * bundle is one file: `host-runtimes.test.ts` runs it from an empty folder). A copy of this size already there is used as it is.
 * Everywhere else, and for a runtime that was not copied, `scriptPath` is returned unchanged. Rejects with `HostRuntimeCopyError`.
 */
export async function prepareHostScript(opts: PrepareHostScriptOptions): Promise<string> {
  if ((opts.platform ?? process.platform) !== "win32") return opts.scriptPath;
  const fs = opts.fs ?? realFs;
  const target = path.join(path.dirname(opts.runtimeCopy), path.basename(opts.scriptPath));
  let size: number;
  try {
    size = (await fs.stat(opts.scriptPath)).size;
  } catch (e) {
    throw new HostRuntimeCopyError(opts.scriptPath, target, `the host script cannot be read: ${errReason(e)}`, e);
  }
  const pending = inFlight.get(target);
  if (pending) return pending;
  const work = copyScript(opts, fs, size, target).finally(() => inFlight.delete(target));
  inFlight.set(target, work);
  return work;
}

async function copyScript(opts: PrepareHostScriptOptions, fs: RuntimeCopyFs, size: number, target: string): Promise<string> {
  try {
    if ((await fs.stat(target)).size === size) return target;
  } catch {
    // not there: make it
  }
  const temp = path.join(path.dirname(target), `${TEMP_PREFIX}${process.pid}-${Math.random().toString(36).slice(2, 10)}${TEMP_SUFFIX}`);
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(opts.scriptPath, temp);
    if ((await fs.stat(temp)).size !== size) throw new Error("the copy has a different size than the script");
    await fs.rename(temp, target);
  } catch (e) {
    try {
      await fs.rm(temp, { force: true });
    } catch {
      // goes with this build's folder when a later build prunes it
    }
    try {
      if ((await fs.stat(target)).size === size) return target; // another core made it first
    } catch {
      // really failed
    }
    throw new HostRuntimeCopyError(opts.scriptPath, target, errReason(e), e);
  }
  return target;
}

export interface PruneResult {
  /** Copy folders deleted. */
  removed: string[];
  /** Copy folders that could not be deleted, usually because a running host holds its runtime open. */
  kept: string[];
}

/**
 * At boot: delete every copy but the one in use by the current launch. `keep` is the folder name of the
 * copy to keep (`<build>-<runtime>`) or the path `prepareHostRuntime` returned. A copy a running host still
 * holds open cannot be deleted on Windows (EBUSY, EPERM); it is left, reported in `kept`, and tried again at
 * the next boot. Never rejects. A no-op off Windows.
 *
 * The kept folder is left exactly as it is, temporary files included: a `.agetor-host-*.tmp` in it is the
 * current build's own copy in the making (a first launch that is mid-copy, or finished and not yet renamed,
 * in this process or another one), and boot's prune runs beside the launches the boot queue sweep starts, so
 * deleting it would make that launch's rename fail. Nothing here can tell such a file from one a killed launch
 * left (no clock may decide it), so a leftover of that kind waits in its folder until a later build's prune
 * removes the whole folder, and a launch that fails removes its own.
 */
export async function pruneHostRuntimes(dataDir: string, keep: string, opts: RuntimeCopyOptions = {}): Promise<PruneResult> {
  const result: PruneResult = { removed: [], kept: [] };
  if ((opts.platform ?? process.platform) !== "win32") return result;
  const fs = opts.fs ?? realFs;
  const root = hostRuntimeRoot(dataDir);
  const keepName = path.basename(keep.endsWith(HOST_RUNTIME_EXE) ? path.dirname(keep) : keep);
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return result;
  }
  for (const name of names) {
    const full = path.join(root, name);
    if (name === keepName) continue; // the current build's copy, and the temporary file of one being made
    try {
      await fs.rm(full, { recursive: true, force: true });
      try {
        await fs.stat(full);
        result.kept.push(full); // some of it could not go
      } catch {
        result.removed.push(full);
      }
    } catch {
      result.kept.push(full);
    }
  }
  return result;
}
