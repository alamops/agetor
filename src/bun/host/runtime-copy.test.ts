// The Windows runtime copy (plan P5, T13): atomic, versioned by build id and by runtime, asynchronous,
// pruned at boot, a clear error on failure, and a no-op on every other platform. File access is
// injected, so this runs everywhere.

import { afterAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HOST_RUNTIME_EXE, HostRuntimeCopyError, hostRuntimePath, hostRuntimeRoot, pruneHostRuntimes, prepareHostRuntime, prepareHostScript, runtimeDiscriminator, type RuntimeCopyFs } from "./runtime-copy.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "rc-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

let n = 0;
/** A fresh data dir with a fake runtime file of `bytes` bytes. */
function setup(bytes = 1000, name = "bun.exe"): { dataDir: string; runtime: string } {
  const dir = path.join(ROOT, `case-${n++}`);
  mkdirSync(path.join(dir, "app", "bin"), { recursive: true });
  const runtime = path.join(dir, "app", "bin", name);
  writeFileSync(runtime, Buffer.alloc(bytes, 7));
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  return { dataDir, runtime };
}

/** A second runtime file beside the first, as the compiled CLI is beside the app's bun. */
function otherRuntime(runtime: string, bytes: number, name = "agetor.exe"): string {
  const file = path.join(path.dirname(runtime), name);
  writeFileSync(file, Buffer.alloc(bytes, 3));
  return file;
}

/** The real file system with hooks around the operations a test wants to break, delay or count. */
function fsWith(over: Partial<RuntimeCopyFs> = {}): RuntimeCopyFs & { calls: string[] } {
  const calls: string[] = [];
  const base: RuntimeCopyFs = { stat, mkdir, copyFile, rename, rm, readdir: (dir) => readdir(dir) };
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
const copyDirOf = (file: string): string => path.dirname(file);

describe("prepareHostRuntime", () => {
  test("off Windows it returns the runtime it was given and touches nothing", async () => {
    const { dataDir, runtime } = setup();
    const fs = fsWith();
    expect(await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", platform: "darwin", fs })).toBe(runtime);
    expect(await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", platform: "linux", fs })).toBe(runtime);
    expect(fs.calls).toEqual([]);
    expect(existsSync(hostRuntimeRoot(dataDir))).toBe(false);
  });

  test("on Windows it copies the runtime to <dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe, which is not bun.exe and not in the app folder", async () => {
    const { dataDir, runtime } = setup(4321);
    const out = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    const disc = runtimeDiscriminator(statSync(runtime));
    expect(disc).toMatch(/^[0-9a-f]{8}$/);
    expect(out).toBe(path.join(dataDir, "host-runtime", `b1-${disc}`, "agetor-host.exe"));
    expect(out).toBe(hostRuntimePath(dataDir, "b1", disc));
    expect(path.basename(out)).toBe(HOST_RUNTIME_EXE);
    expect(path.basename(out).toLowerCase()).not.toBe("bun.exe");
    expect(out.startsWith(path.dirname(path.dirname(runtime)))).toBe(false);
    expect(readFileSync(out).equals(readFileSync(runtime))).toBe(true);
    expect(readdirSync(copyDirOf(out))).toEqual([HOST_RUNTIME_EXE]); // no temporary file beside it
  });

  test("nothing is done on the calling thread: every file operation is awaited, none is a *Sync call", async () => {
    const { dataDir, runtime } = setup();
    let sawPending = false;
    const fs = fsWith({
      copyFile: async (a, b) => {
        // the copy has not finished when control returns to the caller: it is asynchronous
        sawPending = true;
        await copyFile(a, b);
      },
    });
    const promise = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    expect(promise).toBeInstanceOf(Promise);
    expect(existsSync(hostRuntimeRoot(dataDir))).toBe(false); // the caller got control back before any file was written
    await promise;
    expect(sawPending).toBe(true);
    const source = readFileSync(path.join(import.meta.dir, "runtime-copy.ts"), "utf8");
    expect(source).not.toMatch(/\b(copyFileSync|renameSync|rmSync|statSync|readdirSync|mkdirSync|existsSync)\b/);
  });

  test("N6: another core made the same copy while this one did, and a host holds it open (the rename is refused): the good copy is used", async () => {
    const { dataDir, runtime } = setup(1500);
    const target = hostRuntimePath(dataDir, "b1", runtimeDiscriminator(statSync(runtime)));
    const fs = fsWith({
      rename: async () => {
        // the other core's copy lands first; this rename then fails as Windows does over an open file
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, Buffer.alloc(1500, 7));
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      },
    });
    expect(await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).toBe(target);
    expect(readdirSync(path.dirname(target))).toEqual([HOST_RUNTIME_EXE]); // this launch's temporary file is gone
  });

  test("N6: a failed rename with no good copy there is still the copy's error", async () => {
    const { dataDir, runtime } = setup(1500);
    const fs = fsWith({ rename: async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } });
    await expect(prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).rejects.toBeInstanceOf(HostRuntimeCopyError);
  });

  test("a copy of this runtime with its size is reused: nothing is copied again", async () => {
    const { dataDir, runtime } = setup();
    const first = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    const fs = fsWith();
    const second = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    expect(second).toBe(first);
    expect(fs.calls).not.toContain("copyFile");
    expect(fs.calls).not.toContain("rename");
  });

  test("two launches at once for the same copy make it once", async () => {
    const { dataDir, runtime } = setup();
    const fs = fsWith();
    const [a, b] = await Promise.all([
      prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win }),
      prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win }),
    ]);
    expect(a).toBe(b);
    expect(fs.calls.filter((c) => c === "copyFile")).toHaveLength(1);
  });

  test("the app's bun and the compiled agetor of the SAME build get different copies, so the second never replaces a file the first host holds open", async () => {
    const { dataDir, runtime } = setup(1000);
    const cli = otherRuntime(runtime, 2500);
    const first = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    // the first host is running: its copy cannot be replaced or deleted
    const fs = fsWith({
      rename: async (_a, b) => {
        if (b === first) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
        throw new Error("only the first copy is locked");
      },
    });
    const second = await prepareHostRuntime({ dataDir, runtimePath: cli, buildId: "b1", fs: fsWith(), ...win });
    expect(second).not.toBe(first);
    expect(copyDirOf(second)).not.toBe(copyDirOf(first));
    expect(statSync(first).size).toBe(1000);
    expect(statSync(second).size).toBe(2500);
    // asking for the first again reuses it with no write at all, so a lock on it cannot fail the launch
    expect(await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).toBe(first);
    expect(fs.calls).not.toContain("rename");
  });

  test("a bundled Bun that changes under the same build id (same path, new size or time) gets a new copy beside the old one", async () => {
    const { dataDir, runtime } = setup(1000);
    const first = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    writeFileSync(runtime, Buffer.alloc(1000, 9)); // same size, different content: only the time differs
    utimesSync(runtime, new Date(2030, 0, 1), new Date(2030, 0, 1));
    const second = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    expect(second).not.toBe(first);
    expect(readFileSync(second)[0]).toBe(9);
    expect(readFileSync(first)[0]).toBe(7); // the old copy a running host holds is untouched
    writeFileSync(runtime, Buffer.alloc(2000, 5)); // a new size
    const third = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    expect(new Set([first, second, third]).size).toBe(3);
  });

  test("a damaged copy of this runtime (wrong size) is replaced, and a new build gets its own folder", async () => {
    const { dataDir, runtime } = setup(1000);
    const first = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    writeFileSync(first, Buffer.alloc(10));
    const again = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    expect(again).toBe(first);
    expect(statSync(again).size).toBe(1000);
    const other = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b2", ...win });
    expect(other).not.toBe(first);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  test("the final name appears only by rename: while the copy is written the target does not exist", async () => {
    const { dataDir, runtime } = setup();
    const seen: { targetDuringCopy: boolean | null; renamedFrom: string; renamedTo: string } = { targetDuringCopy: null, renamedFrom: "", renamedTo: "" };
    const fs = fsWith({
      copyFile: async (a, b) => {
        await copyFile(a, b);
        seen.targetDuringCopy = existsSync(path.join(path.dirname(b), HOST_RUNTIME_EXE));
      },
      rename: async (a, b) => {
        seen.renamedFrom = a;
        seen.renamedTo = b;
        await rename(a, b);
      },
    });
    await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, tempSuffix: "t1", ...win });
    expect(seen.targetDuringCopy).toBe(false);
    expect(path.dirname(seen.renamedFrom)).toBe(path.dirname(seen.renamedTo)); // same folder, so the rename is atomic
    expect(path.basename(seen.renamedFrom)).toBe(".agetor-host-t1.tmp");
  });

  test("a copy that fails halfway leaves no target, no temporary file, and an older copy of the same runtime intact", async () => {
    const { dataDir, runtime } = setup(1000);
    const first = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    writeFileSync(first, Buffer.alloc(500, 1)); // damaged: the next call wants to replace it
    const fs = fsWith({
      copyFile: async (_a, b) => {
        writeFileSync(b, Buffer.alloc(10)); // half written
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    let error: unknown;
    try {
      await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HostRuntimeCopyError);
    const message = (error as HostRuntimeCopyError).message;
    expect(message).toContain("Cannot start the agent host");
    expect(message).toContain(runtime);
    expect(message).toContain(first);
    expect(message).toContain("ENOSPC");
    expect((error as HostRuntimeCopyError).source).toBe(runtime);
    expect(statSync(first).size).toBe(500); // the older file was never replaced
    expect(readdirSync(copyDirOf(first))).toEqual([HOST_RUNTIME_EXE]);
  });

  test("a rename that fails is the same clear error and removes the temporary file", async () => {
    const { dataDir, runtime } = setup(1000);
    const fs = fsWith({
      rename: async () => {
        throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      },
    });
    let error: unknown;
    try {
      await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HostRuntimeCopyError);
    expect((error as Error).message).toContain("EPERM");
    const dirs = readdirSync(hostRuntimeRoot(dataDir));
    expect(dirs).toHaveLength(1);
    expect(readdirSync(path.join(hostRuntimeRoot(dataDir), dirs[0]!))).toEqual([]);
  });

  test("a copy whose size is wrong is refused", async () => {
    const { dataDir, runtime } = setup(1000);
    const fs = fsWith({ copyFile: async (_a, b) => void writeFileSync(b, Buffer.alloc(3)) });
    await expect(prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, ...win })).rejects.toThrow(/different size/);
    expect(readdirSync(hostRuntimeRoot(dataDir)).flatMap((d) => readdirSync(path.join(hostRuntimeRoot(dataDir), d)))).toEqual([]);
  });

  test("an unreadable runtime and an unusable build id fail with the same error", async () => {
    const { dataDir } = setup();
    await expect(prepareHostRuntime({ dataDir, runtimePath: path.join(dataDir, "missing.exe"), buildId: "b1", ...win })).rejects.toThrow(/cannot be read/);
    const { runtime } = setup();
    for (const bad of ["", "..", "a/b", "a\\b", "x".repeat(65)]) {
      await expect(prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: bad, ...win })).rejects.toBeInstanceOf(HostRuntimeCopyError);
    }
  });
});

describe("pruneHostRuntimes", () => {
  function makeCopy(dataDir: string, name: string, extra: string[] = []): string {
    const dir = path.join(hostRuntimeRoot(dataDir), name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, HOST_RUNTIME_EXE), "x");
    for (const e of extra) writeFileSync(path.join(dir, e), "t");
    return dir;
  }

  test("removes every copy but the current one, temporary files of other builds with them, and leaves the current one's folder as it is; the keep argument may be the folder name or the path prepare returned", async () => {
    const { dataDir } = setup();
    const old1 = makeCopy(dataDir, "old-aaaaaaaa", [".agetor-host-1.tmp"]);
    const sameBuildOtherRuntime = makeCopy(dataDir, "now-bbbbbbbb");
    const keep = makeCopy(dataDir, "now-cccccccc", [".agetor-host-123.tmp", "notes.txt"]);
    const r = await pruneHostRuntimes(dataDir, "now-cccccccc", win);
    expect(r.removed.sort()).toEqual([old1, sameBuildOtherRuntime].sort());
    expect(r.kept).toEqual([]);
    expect(existsSync(old1)).toBe(false);
    expect(existsSync(sameBuildOtherRuntime)).toBe(false);
    expect(readdirSync(keep).sort()).toEqual([".agetor-host-123.tmp", HOST_RUNTIME_EXE, "notes.txt"]);
    const other = makeCopy(dataDir, "old-dddddddd");
    const r2 = await pruneHostRuntimes(dataDir, path.join(keep, HOST_RUNTIME_EXE), win);
    expect(r2.removed).toEqual([other]);
    expect(existsSync(keep)).toBe(true);
  });

  test("a first launch that is mid-copy keeps its temporary file through a prune of its own build, and its rename succeeds", async () => {
    const { dataDir, runtime } = setup(2048);
    const disc = runtimeDiscriminator(statSync(runtime));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let copied!: () => void;
    const copyStarted = new Promise<void>((r) => { copied = r; });
    const fs = fsWith({
      copyFile: async (from, to) => {
        await copyFile(from, to); // the temporary file now exists with its whole content...
        copied();
        await gate; // ...and the launch has not renamed it yet
      },
    });
    const launch = prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", fs, tempSuffix: "mid", ...win });
    await copyStarted;
    const dir = path.dirname(hostRuntimePath(dataDir, "b1", disc));
    expect(readdirSync(dir)).toEqual([".agetor-host-mid.tmp"]);
    // boot's prune, for this build and runtime, runs beside the launch; another build's folder goes
    const other = makeCopy(dataDir, "old-99999999", [".agetor-host-77.tmp"]);
    const r = await pruneHostRuntimes(dataDir, `b1-${disc}`, win);
    expect(r.removed).toEqual([other]);
    expect(readdirSync(dir)).toEqual([".agetor-host-mid.tmp"]);
    release();
    const out = await launch;
    expect(out).toBe(hostRuntimePath(dataDir, "b1", disc));
    expect(statSync(out).size).toBe(2048);
    expect(readdirSync(dir)).toEqual([HOST_RUNTIME_EXE]);
  });

  test("a copy a running host still holds open (EBUSY or EPERM) is left and reported, and the rest are still removed", async () => {
    const { dataDir } = setup();
    const busy = makeCopy(dataDir, "busy-11111111");
    const locked = makeCopy(dataDir, "locked-22222222");
    const gone = makeCopy(dataDir, "gone-33333333");
    const fs = fsWith({
      rm: async (file, opts) => {
        if (file === busy) throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
        if (file === locked) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        await rm(file, opts);
      },
    });
    const r = await pruneHostRuntimes(dataDir, "now-44444444", { fs, ...win });
    expect(r.kept.sort()).toEqual([busy, locked].sort());
    expect(r.removed).toEqual([gone]);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(locked)).toBe(true);
  });

  test("a copy that is only partly removed (its exe is held open) is reported as kept", async () => {
    const { dataDir } = setup();
    const partial = makeCopy(dataDir, "partial-55555555", ["other.dll"]);
    const fs = fsWith({
      rm: async (file, opts) => {
        if (file === partial) rmSync(path.join(partial, "other.dll")); // the exe stays: it is open
        else await rm(file, opts);
      },
    });
    const r = await pruneHostRuntimes(dataDir, "now-44444444", { fs, ...win });
    expect(r.kept).toEqual([partial]);
    expect(r.removed).toEqual([]);
  });

  test("with no host-runtime folder it does nothing, and off Windows it removes nothing", async () => {
    const { dataDir } = setup();
    expect(await pruneHostRuntimes(dataDir, "now-44444444", win)).toEqual({ removed: [], kept: [] });
    const old = makeCopy(dataDir, "old-66666666");
    expect(await pruneHostRuntimes(dataDir, "now-44444444", { platform: "darwin" })).toEqual({ removed: [], kept: [] });
    expect(existsSync(old)).toBe(true);
  });
});

describe("prepareHostScript (the host script beside the copied runtime, Q8)", () => {
  function withScript(bytes = 777): { dataDir: string; runtime: string; script: string } {
    const { dataDir, runtime } = setup();
    const script = path.join(path.dirname(path.dirname(runtime)), "daemon-agent-host.js");
    writeFileSync(script, Buffer.alloc(bytes, 9));
    return { dataDir, runtime, script };
  }

  test("on Windows the script is copied into the runtime copy's folder, and the app folder's file is not the one to run", async () => {
    const { dataDir, runtime, script } = withScript();
    const copy = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    const out = await prepareHostScript({ runtimeCopy: copy, scriptPath: script, ...win });
    expect(out).toBe(path.join(path.dirname(copy), path.basename(script)));
    expect(out).not.toBe(script);
    expect(readFileSync(out).equals(readFileSync(script))).toBe(true);
    expect(readdirSync(path.dirname(copy)).sort()).toEqual([HOST_RUNTIME_EXE, path.basename(script)].sort()); // no temporary file left
  });

  test("a copy of the script with its size is reused, and two launches at once make it once", async () => {
    const { dataDir, runtime, script } = withScript();
    const copy = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    const fs = fsWith();
    const [a, b] = await Promise.all([prepareHostScript({ runtimeCopy: copy, scriptPath: script, fs, ...win }), prepareHostScript({ runtimeCopy: copy, scriptPath: script, fs, ...win })]);
    expect(a).toBe(b);
    expect(fs.calls.filter((c) => c === "copyFile")).toHaveLength(1);
    const again = fsWith();
    expect(await prepareHostScript({ runtimeCopy: copy, scriptPath: script, fs: again, ...win })).toBe(a);
    expect(again.calls).not.toContain("copyFile");
  });

  test("off Windows the script is returned unchanged and nothing is touched", async () => {
    const { dataDir, runtime, script } = withScript();
    const fs = fsWith();
    expect(await prepareHostScript({ runtimeCopy: runtime, scriptPath: script, platform: "darwin", fs })).toBe(script);
    expect(fs.calls).toEqual([]);
    expect(existsSync(hostRuntimeRoot(dataDir))).toBe(false);
  });

  test("a script that cannot be read or copied is a HostRuntimeCopyError, and the copy that is already there is used when a rename loses a race", async () => {
    const { dataDir, runtime, script } = withScript(300);
    const copy = await prepareHostRuntime({ dataDir, runtimePath: runtime, buildId: "b1", ...win });
    await expect(prepareHostScript({ runtimeCopy: copy, scriptPath: path.join(path.dirname(script), "missing.js"), ...win })).rejects.toBeInstanceOf(HostRuntimeCopyError);
    const target = path.join(path.dirname(copy), path.basename(script));
    const fs = fsWith({
      rename: async () => {
        writeFileSync(target, Buffer.alloc(300, 9));
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
    });
    expect(await prepareHostScript({ runtimeCopy: copy, scriptPath: script, fs, ...win })).toBe(target);
  });
});
