// Finding the command that starts the host (plan T13): override, bundled agent-host.js, the compiled
// CLI re-running itself, the source file, in that order. Every input is injected, so each runtime
// (app, background core, compiled CLI, tests, source) is a case here without needing one.

import { describe, expect, test } from "bun:test";
import path from "node:path";
import { AGENT_HOST_BUNDLE, AGENT_HOST_SUBCOMMAND, HostCommandNotFoundError, isCompiledMain, resolveHostCommand } from "./entry.ts";

const DATA = "/data/agetor";
const ID = "0123456789ab";
const TAIL = ["--data-dir", DATA, "--id", ID];
const APP_BUN = "/Apps/Agetor.app/Contents/MacOS/bun";
// The candidates come from `path.resolve`/`path.join`, so the expectations are built the same way: on Windows they carry the
// drive and backslashes (`D:\Apps\…`, `\m\main.ts`).
const APP_HOST = path.resolve(path.dirname(APP_BUN), "..", "Resources", "app", "daemon", "agent-host.js");
const only = (...files: string[]) => (f: string) => files.includes(f);

describe("resolveHostCommand order", () => {
  test("1: an override wins over everything, is never copied, and gets the host's arguments appended", () => {
    const r = resolveHostCommand({
      dataDir: DATA,
      id: ID,
      override: ["/x/bun", "/x/host.ts"],
      execPath: APP_BUN,
      mainPath: "/Apps/Agetor.app/Contents/Resources/app/bun/index.js",
      moduleDir: "/Apps/Agetor.app/Contents/Resources/app/bun",
      exists: () => true,
    });
    expect(r).toEqual({ argv: ["/x/bun", "/x/host.ts", ...TAIL], cwdHint: DATA, source: "override", copyRuntime: false });
  });

  test("an empty or null override is no override", () => {
    for (const override of [[], null, undefined]) {
      const r = resolveHostCommand({ dataDir: DATA, id: ID, override, execPath: APP_BUN, mainPath: "/m.js", moduleDir: "/m", exists: only(APP_HOST) });
      expect(r.source).toBe("bundled");
    }
  });

  test("2: the app and the background core find daemon/agent-host.js from their bun's folder and run it with that bun", () => {
    const r = resolveHostCommand({
      dataDir: DATA,
      id: ID,
      execPath: APP_BUN,
      mainPath: "/tmp/launcher-copy/index.js", // the launcher may run the bundle from a temp file: only the exe's place counts
      moduleDir: "/tmp/launcher-copy",
      exists: only(APP_HOST),
    });
    expect(r).toEqual({ argv: [APP_BUN, APP_HOST, ...TAIL], cwdHint: DATA, source: "bundled", copyRuntime: true });
  });

  test("2: the Windows app layout (bin/bun.exe, Resources/app/daemon) is found the same way", () => {
    const exe = path.join("C:", "Agetor", "bin", "bun.exe");
    const host = path.resolve(path.dirname(exe), "..", "Resources", "app", "daemon", AGENT_HOST_BUNDLE);
    const r = resolveHostCommand({ dataDir: DATA, id: ID, execPath: exe, mainPath: "/m.js", moduleDir: "/m", exists: only(host) });
    expect(r.argv.slice(0, 2)).toEqual([exe, host]);
  });

  test("2: a bundle beside the running bundle is used when the exe's place has none (headless.js run by hand)", () => {
    const beside = path.join("/repo/vendor/daemon", "agent-host.js");
    const r = resolveHostCommand({ dataDir: DATA, id: ID, execPath: "/usr/local/bin/bun", mainPath: "/repo/vendor/daemon/headless.js", moduleDir: "/repo/vendor/daemon", exists: only(beside) });
    expect(r.argv).toEqual(["/usr/local/bin/bun", beside, ...TAIL]);
    expect(r.source).toBe("bundled");
  });

  test("3: the compiled CLI re-runs itself with __agent-host, and never looks for the bundle (it could not run it)", () => {
    const asked: string[] = [];
    const r = resolveHostCommand({
      dataDir: DATA,
      id: ID,
      execPath: "/usr/local/bin/agetor",
      mainPath: "/$bunfs/root/agetor",
      moduleDir: "/$bunfs/root",
      exists: (f) => {
        asked.push(f);
        return true;
      },
    });
    expect(r).toEqual({ argv: ["/usr/local/bin/agetor", AGENT_HOST_SUBCOMMAND, ...TAIL], cwdHint: DATA, source: "compiled-cli", copyRuntime: true });
    expect(AGENT_HOST_SUBCOMMAND).toBe("__agent-host");
    expect(asked).toEqual([]);
  });

  test("3: a compiled Windows binary is recognised by its B:\\~BUN main module", () => {
    const r = resolveHostCommand({ dataDir: DATA, id: ID, execPath: "C:\\Users\\a\\agetor.exe", mainPath: "B:\\~BUN\\root\\agetor.exe", moduleDir: "B:\\~BUN\\root", exists: () => false });
    expect(r.source).toBe("compiled-cli");
    expect(r.argv[1]).toBe("__agent-host");
  });

  test("4: with no bundle and no compiled binary, the source file beside this module is run by the running bun", () => {
    const main = path.join("/repo/src/bun/host", "main.ts");
    const r = resolveHostCommand({ dataDir: DATA, id: ID, execPath: "/usr/local/bin/bun", mainPath: "/repo/src/bun/x.test.ts", moduleDir: "/repo/src/bun/host", exists: only(main) });
    expect(r).toEqual({ argv: ["/usr/local/bin/bun", main, ...TAIL], cwdHint: DATA, source: "source", copyRuntime: true });
  });

  test("the bundle is preferred over the source file when both exist", () => {
    const r = resolveHostCommand({ dataDir: DATA, id: ID, execPath: APP_BUN, mainPath: "/m.js", moduleDir: "/repo/src/bun/host", exists: () => true });
    expect(r.source).toBe("bundled");
  });

  test("nothing found: a clear error that lists every place it looked", () => {
    let error: unknown;
    try {
      resolveHostCommand({ dataDir: DATA, id: ID, execPath: APP_BUN, mainPath: "/m.js", moduleDir: "/m", exists: () => false });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HostCommandNotFoundError);
    const tried = (error as HostCommandNotFoundError).tried;
    expect(tried).toEqual([APP_HOST, path.join("/m", "agent-host.js"), path.join("/m", "main.ts")]);
    expect((error as Error).message).toContain("Cannot find a way to start the agent host");
    expect((error as Error).message).toContain(APP_HOST);
  });

  test("the host's arguments can be replaced (a different host command), and the data folder is always the working directory", () => {
    const r = resolveHostCommand({ dataDir: DATA, id: ID, args: ["usage"], execPath: APP_BUN, mainPath: "/m.js", moduleDir: "/m", exists: only(APP_HOST) });
    expect(r.argv).toEqual([APP_BUN, APP_HOST, "usage"]);
    expect(r.cwdHint).toBe(DATA);
  });
});

describe("resolveHostCommand in this process", () => {
  test("a source run (this test) resolves to the real main.ts, run by the running bun, in the data folder", () => {
    const r = resolveHostCommand({ dataDir: DATA, id: ID });
    expect(r.source).toBe("source");
    expect(r.argv).toEqual([process.execPath, path.join(import.meta.dir, "main.ts"), ...TAIL]);
    expect(r.cwdHint).toBe(DATA);
  });
});

describe("isCompiledMain", () => {
  test("only Bun's virtual file system counts", () => {
    expect(isCompiledMain("/$bunfs/root/agetor")).toBe(true);
    expect(isCompiledMain("B:\\~BUN\\root\\agetor.exe")).toBe(true);
    expect(isCompiledMain("B:/~BUN/root/agetor.exe")).toBe(true);
    expect(isCompiledMain("/repo/src/cli/index.ts")).toBe(false);
    expect(isCompiledMain("/Apps/Agetor.app/Contents/Resources/app/bun/index.js")).toBe(false);
    expect(isCompiledMain("C:\\Users\\bunfs\\index.ts")).toBe(false);
  });
});
