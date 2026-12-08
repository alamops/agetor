import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { describeLeaks, sweepHostsUnder, type SweepResult } from "./test-host-sweep.ts";

/**
 * One temp root per test run, removed when the run ends.
 *
 * Hundreds of unit tests and e2e specs `mkdtemp` a fixture directory and
 * leave it behind; over months that piled up to 100k+ `agetor-*` directories
 * (tens of GB) under `/tmp` and `$TMPDIR`. Rather than chase every test, the
 * bun preload (`src/test-preload.ts`) and the Playwright config point
 * `TMPDIR` at a run root made here, so every `os.tmpdir()`-based fixture lands
 * inside it, and delete the root when the run's process exits. A run killed
 * before its exit hook (Ctrl-C twice, a crash) leaves its root behind; the
 * next run sweeps any root whose owning pid is gone. A root whose pid is
 * alive (a concurrent run, or a reused pid) is never touched.
 *
 * Agent hosts are detached on purpose, so removing a root does not end one a
 * test started (docs/plans/agent-host-claude-sdk.md T31). Before a root is
 * removed, the hosts and agents that belong to its data folders are ended by
 * `src/test-host-sweep.ts` (only processes whose command line or recorded
 * identity names a folder under the root, each checked again before it is
 * signalled). A run that ends with one still running FAILS: the finished run
 * sets a non-zero exit code and prints what leaked. A killed run's leftovers
 * are ended by the next run's sweep, which says so on stderr; a host that
 * cannot be ended keeps its root in place and makes `createRunTmpdir` throw.
 *
 * Directory name: `<prefix><pid>-XXXXXX`, so the owner is readable from it.
 */

/** Whether `pid` names a live process. EPERM means it exists but isn't ours. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const SUFFIX_RE = /^(\d+)-[A-Za-z0-9]{6}$/;

/** The owning pid encoded in a run-root name, or null when `name` isn't one. */
export function runTmpdirPid(name: string, prefix: string): number | null {
  if (!name.startsWith(prefix)) return null;
  const m = SUFFIX_RE.exec(name.slice(prefix.length));
  return m ? Number(m[1]) : null;
}

/** Thrown by `createRunTmpdir` when a dead run left an agent host that could not be ended. */
export class LeakedHostsError extends Error {
  constructor(
    readonly root: string,
    readonly result: SweepResult,
  ) {
    super(`a killed test run left agent hosts running under ${root} that could not be ended:\n${describeLeaks(root, result)}`);
    this.name = "LeakedHostsError";
  }
}

/** Removes every `<prefix><pid>-XXXXXX` directory under `base` whose pid is
 *  dead, after ending the agent hosts it left. Returns the removed paths. A host
 *  that could not be ended keeps its directory (reported through `onLeak`, which
 *  by default prints it). Never throws: a sweep must not fail a run. */
export function sweepStaleRunTmpdirs(
  base: string,
  prefix: string,
  isAlive: (pid: number) => boolean = pidAlive,
  onLeak: (dir: string, result: SweepResult) => void = (dir, result) => {
    console.error(`[test-run-tmpdir] ${describeLeaks(dir, result)}`);
  },
  sweep: (dir: string) => SweepResult = (dir) => sweepHostsUnder(dir, { graceMs: 0 }),
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return removed;
  }
  for (const name of names) {
    const pid = runTmpdirPid(name, prefix);
    if (pid === null || pid === process.pid || isAlive(pid)) continue;
    const dir = path.join(base, name);
    try {
      const hosts = sweep(dir);
      if (hosts.leaked.length > 0) onLeak(dir, hosts);
      if (hosts.stillAlive.length > 0) continue; // their files stay: the owner needs them to end the hosts
    } catch {
      /* best effort */
    }
    try {
      // Bun's / Node's recursive rmSync does not follow a symlink swapped in
      // mid-delete (unlike `rm -rf`).
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch {
      /* best effort */
    }
  }
  return removed;
}

/** Creates this process's run root under `base` (after sweeping dead runs'
 *  roots) and returns its path. Throws `LeakedHostsError` when a dead run's host
 *  could not be ended. `sweep` is a test seam. */
export function createRunTmpdir(base: string, prefix: string, sweep?: (dir: string) => SweepResult): string {
  const stuck: Array<[string, SweepResult]> = [];
  sweepStaleRunTmpdirs(
    base,
    prefix,
    pidAlive,
    (dir, result) => {
      console.error(`[test-run-tmpdir] ${describeLeaks(dir, result)}`);
      if (result.stillAlive.length > 0) stuck.push([dir, result]);
    },
    sweep,
  );
  if (stuck[0]) throw new LeakedHostsError(stuck[0][0], stuck[0][1]);
  return mkdtempSync(path.join(base, `${prefix}${process.pid}-`));
}

/**
 * Removes a run root, after ending every agent host under it. A host still
 * running at this point is a leak and fails the run: it is reported on stderr
 * and `process.exitCode` becomes 1 (a root that still holds a host that could
 * not be ended is kept). Never throws; returns what was found.
 */
export function removeRunTmpdir(dir: string): SweepResult | null {
  let hosts: SweepResult | null = null;
  try {
    hosts = sweepHostsUnder(dir);
    if (hosts.leaked.length > 0) {
      console.error(`[test-run-tmpdir] ${describeLeaks(dir, hosts)}`);
      process.exitCode = 1;
    }
    if (hosts.stillAlive.length > 0) return hosts;
  } catch {
    /* best effort: the files are still removed */
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort: the next run's sweep retries */
  }
  return hosts;
}
