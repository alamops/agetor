// The Windows runtime copy (plan P5, T13): atomic, versioned by build id, pruned at boot, a clear error
// on failure, and a no-op on every other platform. File access is injected, so this runs everywhere.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync as renameReal, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HOST_RUNTIME_EXE, HostRuntimeCopyError, hostRuntimePath, hostRuntimeRoot, pruneHostRuntimes, prepareHostRuntime, type RuntimeCopyFs } from "./runtime-copy.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "rc-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let n = 0;
/** A fresh data dir with a fake runtime file of `bytes` bytes. */
function setup(bytes = 1000): { dataDir: string; runtime: string } {
  const dir = path.join(ROOT, `case-${n++}`);
  mkdirSync(path.join(dir, "app", "bin"), { recursive: true });
  const runtime = path.join(dir, "app", "bin", "bun.exe");
  writeFileSync(runtime, Buffer.alloc(bytes, 7));
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  return { dataDir, runtime };
}

/** The real file system with hooks around the operations a test wants to break or count. */
function fsWith(over: Partial<RuntimeCopyFs> = {}): RuntimeCopyFs & { calls: string[] } {
  const calls: string[] = [];
  const base: RuntimeCopyFs = {
    existsSync,
    statSync,
    mkdirSync: (dir, opts) => void mkdirSync(dir, opts),
    copyFileSync,
    renameSync: (a, b) => renameReal(a, b),
    rmSync,
    readdirSync: (dir) => readdirSync(dir),
  };
  const wrapped = { calls } as RuntimeCopyFs & { calls: string[] };
  for (const key of Object.keys(base) as Array<keyof RuntimeCopyFs>) {
    const fn = (over[key] ?? base[key]) as (...a: unknown[]) => unknown;
    (wrapped as unknown as Record<string, unknown>)[key] = (...a: unknown[]) => {
      calls.push(key);
      return fn(...a);
    };
  }
  return wrapped;
}
const win = { platform: "win32" as const };

describe("prepareHostRuntime", () => {
  test("off Windows it returns the runtime it was given and touches nothing", () => {
    const { dataDir, runtime } = setup();
    const fs = fsWith();
    expect(prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", platform: "darwin", fs })).toBe(runtime);
    expect(prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", platform: "linux", fs })).toBe(runtime);
    expect(fs.calls).toEqual([]);
    expect(existsSync(hostRuntimeRoot(dataDir))).toBe(false);
  });

  test("on Windows it copies the runtime to <dataDir>/host-runtime/<build>/agetor-host.exe, which is not bun.exe and not in the app folder", () => {
    const { dataDir, runtime } = setup(4321);
    const out = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    expect(out).toBe(path.join(dataDir, "host-runtime", "b1", "agetor-host.exe"));
    expect(out).toBe(hostRuntimePath(dataDir, "b1"));
    expect(path.basename(out)).toBe(HOST_RUNTIME_EXE);
    expect(path.basename(out).toLowerCase()).not.toBe("bun.exe");
    expect(out.startsWith(path.join(path.dirname(path.dirname(runtime))))).toBe(false);
    expect(readFileSync(out).equals(readFileSync(runtime))).toBe(true);
    // no temporary file is left beside it
    expect(readdirSync(path.dirname(out))).toEqual([HOST_RUNTIME_EXE]);
  });

  test("a copy of this build with the runtime's size is reused: nothing is copied again", () => {
    const { dataDir, runtime } = setup();
    const first = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    const fs = fsWith();
    const second = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    expect(second).toBe(first);
    expect(fs.calls).not.toContain("copyFileSync");
    expect(fs.calls).not.toContain("renameSync");
  });

  test("a copy of this build with another size is replaced, and a new build gets its own folder", () => {
    const { dataDir, runtime } = setup(1000);
    const first = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    writeFileSync(runtime, Buffer.alloc(2000, 9));
    const again = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    expect(again).toBe(first);
    expect(statSync(again).size).toBe(2000);
    const other = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b2", ...win });
    expect(other).not.toBe(first);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test("the final name appears only by rename: while the copy is written the target does not exist", () => {
    const { dataDir, runtime } = setup();
    const target = hostRuntimePath(dataDir, "b1");
    const seen: { targetDuringCopy: boolean | null } = { targetDuringCopy: null };
    let renamedFrom = "";
    const fs = fsWith({
      copyFileSync: (a, b) => {
        copyFileSync(a, b);
        seen.targetDuringCopy = existsSync(target);
      },
      renameSync: (a, b) => {
        renamedFrom = a;
        renameReal(a, b);
      },
    });
    prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, tempSuffix: "t1", ...win });
    expect(seen.targetDuringCopy).toBe(false);
    expect(path.dirname(renamedFrom)).toBe(path.dirname(target)); // same folder, so the rename is atomic
    expect(path.basename(renamedFrom)).toBe(".agetor-host-t1.tmp");
  });

  test("a copy that fails halfway leaves no target, no temporary file, and an older copy intact", () => {
    const { dataDir, runtime } = setup(1000);
    const target = hostRuntimePath(dataDir, "b1");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, Buffer.alloc(500, 1)); // an older copy of another size
    const fs = fsWith({
      copyFileSync: (_a, b) => {
        writeFileSync(b, Buffer.alloc(10)); // half written
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    let error: unknown;
    try {
      prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HostRuntimeCopyError);
    const message = (error as HostRuntimeCopyError).message;
    expect(message).toContain("Cannot start the agent host");
    expect(message).toContain(runtime);
    expect(message).toContain(target);
    expect(message).toContain("ENOSPC");
    expect((error as HostRuntimeCopyError).source).toBe(runtime);
    expect(statSync(target).size).toBe(500); // the older copy was never replaced
    expect(readdirSync(path.dirname(target))).toEqual([HOST_RUNTIME_EXE]);
  });

  test("a rename that fails (the target is locked by a running host) is the same clear error and removes the temporary file", () => {
    const { dataDir, runtime } = setup(1000);
    const target = hostRuntimePath(dataDir, "b1");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, Buffer.alloc(500, 1));
    const fs = fsWith({
      renameSync: () => {
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      },
    });
    expect(() => prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).toThrow(HostRuntimeCopyError);
    expect(readdirSync(path.dirname(target))).toEqual([HOST_RUNTIME_EXE]);
  });

  test("a copy whose size is wrong is refused", () => {
    const { dataDir, runtime } = setup(1000);
    const fs = fsWith({ copyFileSync: (_a, b) => writeFileSync(b, Buffer.alloc(3)) });
    expect(() => prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).toThrow(/different size/);
    expect(existsSync(hostRuntimePath(dataDir, "b1"))).toBe(false);
  });

  test("an unreadable runtime and an unusable build id fail with the same error", () => {
    const { dataDir } = setup();
    expect(() => prepareHostRuntime({ dataDir, runtimePath: path.join(dataDir, "missing.exe"), buildId: "b1", ...win })).toThrow(/cannot be read/);
    const { runtime } = setup();
    for (const bad of ["", "..", "a/b", "a\\b", "x".repeat(65)]) {
      expect(() => prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: bad, ...win })).toThrow(HostRuntimeCopyError);
    }
  });
});

describe("pruneHostRuntimes", () => {
  function makeBuild(dataDir: string, build: string, extra: string[] = []): string {
    const dir = path.join(hostRuntimeRoot(dataDir), build);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, HOST_RUNTIME_EXE), "x");
    for (const e of extra) writeFileSync(path.join(dir, e), "t");
    return dir;
  }

  test("removes every build but the kept one, and the kept build's half-written temporary files", () => {
    const { dataDir } = setup();
    const old1 = makeBuild(dataDir, "old1");
    const old2 = makeBuild(dataDir, "old2");
    const keep = makeBuild(dataDir, "now", [".agetor-host-123.tmp", "notes.txt"]);
    const r = pruneHostRuntimes(dataDir, "now", win);
    expect(r.removed.sort()).toEqual([old1, old2].sort());
    expect(r.kept).toEqual([]);
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(old2)).toBe(false);
    expect(readdirSync(keep).sort()).toEqual([HOST_RUNTIME_EXE, "notes.txt"]);
  });

  test("a build a running host still holds open is kept and reported, and the rest are still removed", () => {
    const { dataDir } = setup();
    const busy = makeBuild(dataDir, "busy");
    const gone = makeBuild(dataDir, "gone");
    const fs = fsWith({
      rmSync: (file, opts) => {
        if (file === busy) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
        rmSync(file, opts);
      },
    });
    const r = pruneHostRuntimes(dataDir, "now", { fs, ...win });
    expect(r.kept).toEqual([busy]);
    expect(r.removed).toEqual([gone]);
    expect(existsSync(busy)).toBe(true);
  });

  test("with no host-runtime folder it does nothing, and off Windows it removes nothing", () => {
    const { dataDir } = setup();
    expect(pruneHostRuntimes(dataDir, "now", win)).toEqual({ removed: [], kept: [] });
    const old = makeBuild(dataDir, "old");
    expect(pruneHostRuntimes(dataDir, "now", { platform: "darwin" })).toEqual({ removed: [], kept: [] });
    expect(existsSync(old)).toBe(true);
  });
});
