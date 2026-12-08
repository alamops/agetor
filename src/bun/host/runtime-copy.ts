// The Windows runtime copy (docs/plans/agent-host-claude-sdk.md P5, F20, F21; T13).
//
// Electrobun's Windows updater waits while any `bun.exe` runs, then deletes the app folder, and it
// cannot delete a folder with a running program in it. So a host must not be named `bun.exe`, must not
// run from the app folder and must not have it as its working directory. The launcher runs the host
// from a copy of the runtime instead:
//
//   <dataDir>/host-runtime/<build>/agetor-host.exe
//
// `<build>` is the build id of the code that started the host, so two builds never share a copy and a
// copy that a running host holds open (Windows cannot replace or delete it) is never touched by another
// build. The copy is written to a temporary name in the same folder and renamed, so a crash leaves no
// half-written `agetor-host.exe`. Copies of other builds are removed at boot (`pruneHostRuntimes`); one
// a running host still holds stays until that host ends. On every other platform nothing is copied:
// `prepareHostRuntime` returns the original path and `pruneHostRuntimes` removes nothing.
//
// File access is injected (`fs`, `platform`) so the rules are tested without a Windows machine.

import {
  copyFileSync as nodeCopyFileSync,
  existsSync as nodeExistsSync,
  mkdirSync as nodeMkdirSync,
  readdirSync as nodeReaddirSync,
  renameSync as nodeRenameSync,
  rmSync as nodeRmSync,
  statSync as nodeStatSync,
} from "node:fs";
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

/** The file operations the copy uses. Every one is synchronous and local. */
export interface RuntimeCopyFs {
  existsSync(file: string): boolean;
  statSync(file: string): { size: number; isDirectory(): boolean };
  mkdirSync(dir: string, opts: { recursive: true }): void;
  copyFileSync(from: string, to: string): void;
  renameSync(from: string, to: string): void;
  rmSync(file: string, opts: { recursive?: boolean; force?: boolean }): void;
  readdirSync(dir: string): string[];
}

const realFs: RuntimeCopyFs = {
  existsSync: nodeExistsSync,
  statSync: nodeStatSync,
  mkdirSync: (dir, opts) => void nodeMkdirSync(dir, opts),
  copyFileSync: nodeCopyFileSync,
  renameSync: nodeRenameSync,
  rmSync: nodeRmSync,
  readdirSync: (dir) => nodeReaddirSync(dir),
};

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

/** `<dataDir>/host-runtime/<build>/agetor-host.exe`. */
export function hostRuntimePath(dataDir: string, buildId: string): string {
  return path.join(hostRuntimeRoot(dataDir), buildId, HOST_RUNTIME_EXE);
}

function errReason(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : String(e);
  return typeof code === "string" ? `${code}: ${message}` : message;
}

/**
 * The runtime the launcher spawns. On Windows: the versioned copy, made now if it is missing or has a
 * different size than `runtimePath`. Everywhere else: `runtimePath` itself, unchanged. Throws
 * `HostRuntimeCopyError` when the copy cannot be made; nothing was started.
 */
export function prepareHostRuntime(opts: PrepareHostRuntimeOptions): string {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return opts.runtimePath;
  const fs = opts.fs ?? realFs;
  const target = hostRuntimePath(opts.dataDir, opts.buildId);
  if (!BUILD_ID_PATTERN.test(opts.buildId)) {
    throw new HostRuntimeCopyError(opts.runtimePath, target, `the build id ${JSON.stringify(opts.buildId)} is not usable in a file name`);
  }
  let size: number;
  try {
    size = fs.statSync(opts.runtimePath).size;
  } catch (e) {
    throw new HostRuntimeCopyError(opts.runtimePath, target, `the runtime cannot be read: ${errReason(e)}`, e);
  }
  // A copy of this build that is already there and has the runtime's size is used as it is: a running
  // host may hold it open, and the same runtime would only be copied over itself.
  try {
    if (fs.existsSync(target) && fs.statSync(target).size === size) return target;
  } catch {
    // unreadable: fall through and replace it
  }
  const dir = path.dirname(target);
  const temp = path.join(dir, `${TEMP_PREFIX}${opts.tempSuffix ?? `${process.pid}-${Math.random().toString(36).slice(2, 10)}`}${TEMP_SUFFIX}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(opts.runtimePath, temp);
    if (fs.statSync(temp).size !== size) throw new Error("the copy has a different size than the runtime");
    fs.renameSync(temp, target);
  } catch (e) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // the temporary file goes at the next prune
    }
    throw new HostRuntimeCopyError(opts.runtimePath, target, errReason(e), e);
  }
  return target;
}

export interface PruneResult {
  /** Build folders deleted. */
  removed: string[];
  /** Build folders that could not be deleted, usually because a running host holds its runtime open. */
  kept: string[];
}

/**
 * At boot: delete the copies of every build but `keepBuild`, and any half-written temporary file left
 * in the kept build's folder. A folder a running host still holds open cannot be deleted on Windows;
 * it is reported in `kept` and tried again at the next boot. Never throws. A no-op off Windows.
 */
export function pruneHostRuntimes(dataDir: string, keepBuild: string, opts: RuntimeCopyOptions = {}): PruneResult {
  const result: PruneResult = { removed: [], kept: [] };
  if ((opts.platform ?? process.platform) !== "win32") return result;
  const fs = opts.fs ?? realFs;
  const root = hostRuntimeRoot(dataDir);
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return result;
  }
  for (const name of names) {
    const full = path.join(root, name);
    if (name === keepBuild) {
      try {
        for (const entry of fs.readdirSync(full)) {
          if (entry.startsWith(TEMP_PREFIX) && entry.endsWith(TEMP_SUFFIX)) fs.rmSync(path.join(full, entry), { force: true });
        }
      } catch {
        // a temporary file held open stays until the next boot
      }
      continue;
    }
    try {
      fs.rmSync(full, { recursive: true, force: true });
      if (fs.existsSync(full)) result.kept.push(full);
      else result.removed.push(full);
    } catch {
      result.kept.push(full);
    }
  }
  return result;
}
