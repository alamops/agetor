// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";

import {
  defaultDevPaths,
  rehydratePath,
  parseLoginShellProbe,
  MARKER_START,
  MARKER_END,
  FNM_START,
  FNM_END,
} from "./login-path.ts";

// await rehydratePath() and defaultDevPaths() both read process.env at call time and
// rehydratePath mutates process.env.PATH. Snapshot the relevant vars and
// restore them after each test so cases don't leak into siblings.
function snapshotEnv(): () => void {
  const keys = ["PATH", "HOME", "SHELL", "FNM_DIR"] as const;
  const saved: Partial<Record<(typeof keys)[number], string | undefined>> = {};
  for (const k of keys) saved[k] = process.env[k];
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("defaultDevPaths", () => {
  let restore: () => void;
  let tmp: string;

  beforeEach(() => {
    restore = snapshotEnv();
    tmp = mkdtempSync(path.join(os.tmpdir(), "agetor-login-path-"));
    process.env.HOME = tmp;
    // The host running these tests may have fnm configured; clear FNM_DIR so
    // cases opt into it explicitly and the macOS-store scan is never driven by
    // the ambient env.
    delete process.env.FNM_DIR;
  });

  afterEach(() => {
    restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns empty when HOME is unset", () => {
    delete process.env.HOME;
    expect(defaultDevPaths()).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("includes standard candidates and home-relative paths", () => {
    const paths = defaultDevPaths();
    expect(paths).toContain("/opt/homebrew/bin");
    expect(paths).toContain("/usr/local/bin");
    expect(paths).toContain(path.join(tmp, ".npm-global/bin"));
    expect(paths).toContain(path.join(tmp, ".local/bin"));
    expect(paths).toContain(path.join(tmp, ".asdf/shims"));
    expect(paths).toContain(path.join(tmp, ".local/share/mise/shims"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("does NOT include ~/.fnm — fnm's bin lives elsewhere", () => {
    // Regression guard: an earlier version incorrectly added ~/.fnm to PATH,
    // which is fnm's config dir, not a binaries directory.
    expect(defaultDevPaths()).not.toContain(path.join(tmp, ".fnm"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("enumerates NVM-installed node versions", () => {
    mkdirSync(path.join(tmp, ".nvm/versions/node/v20.11.0/bin"), { recursive: true });
    mkdirSync(path.join(tmp, ".nvm/versions/node/v22.5.1/bin"), { recursive: true });
    const paths = defaultDevPaths();
    expect(paths).toContain(path.join(tmp, ".nvm/versions/node/v20.11.0/bin"));
    expect(paths).toContain(path.join(tmp, ".nvm/versions/node/v22.5.1/bin"));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("enumerates fnm node versions from FNM_DIR when set (macOS store)", () => {
    const fnmDir = path.join(tmp, "Library/Application Support/fnm");
    const root = path.join(fnmDir, "node-versions");
    mkdirSync(path.join(root, "v20.11.0/installation/bin"), { recursive: true });
    process.env.FNM_DIR = fnmDir;
    expect(defaultDevPaths()).toContain(
      path.join(root, "v20.11.0/installation/bin"),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("does NOT touch fnm's macOS store when FNM_DIR is unset", () => {
    // Regression guard for the macOS TCC "access data from other apps"
    // (kTCCServiceSystemPolicyAppData) prompt: reading
    // ~/Library/Application Support/fnm pops that dialog. We must not scan it
    // unless fnm is actually configured (FNM_DIR present), even if the dir
    // happens to exist on disk.
    const root = path.join(tmp, "Library/Application Support/fnm/node-versions");
    mkdirSync(path.join(root, "v20.11.0/installation/bin"), { recursive: true });
    // FNM_DIR deliberately left unset (cleared in beforeEach).
    expect(defaultDevPaths()).not.toContain(
      path.join(root, "v20.11.0/installation/bin"),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("honors a non-default FNM_DIR location", () => {
    const fnmDir = path.join(tmp, ".config/fnm");
    const root = path.join(fnmDir, "node-versions");
    mkdirSync(path.join(root, "v18.20.0/installation/bin"), { recursive: true });
    process.env.FNM_DIR = fnmDir;
    expect(defaultDevPaths()).toContain(
      path.join(root, "v18.20.0/installation/bin"),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("does not duplicate a bin dir when FNM_DIR points at the XDG store", () => {
    // FNM_DIR = the same ~/.local/share/fnm root that's scanned unconditionally.
    // The derived root must be de-duped so the bin dir appears exactly once.
    const fnmDir = path.join(tmp, ".local/share/fnm");
    const bin = path.join(fnmDir, "node-versions/v22.5.1/installation/bin");
    mkdirSync(bin, { recursive: true });
    process.env.FNM_DIR = fnmDir;
    const count = defaultDevPaths().filter((p) => p === bin).length;
    expect(count).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("enumerates fnm-installed node versions (Linux/XDG layout)", () => {
    const root = path.join(tmp, ".local/share/fnm/node-versions");
    mkdirSync(path.join(root, "v22.5.1/installation/bin"), { recursive: true });
    expect(defaultDevPaths()).toContain(
      path.join(root, "v22.5.1/installation/bin"),
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("survives missing version-manager directories", () => {
    // No nvm, no fnm — should still return standard candidates without throwing.
    expect(() => defaultDevPaths()).not.toThrow();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseLoginShellProbe", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("extracts both PATH and FNM_DIR when present", () => {
    const stdout =
      `banner noise${MARKER_START}/opt/homebrew/bin:/usr/bin${MARKER_END}` +
      `${FNM_START}/Users/x/Library/Application Support/fnm${FNM_END}trailing`;
    expect(parseLoginShellProbe(stdout)).toEqual({
      path: "/opt/homebrew/bin:/usr/bin",
      fnmDir: "/Users/x/Library/Application Support/fnm",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns null fnmDir when FNM_DIR is empty (non-fnm shell)", () => {
    const stdout =
      `${MARKER_START}/usr/bin${MARKER_END}${FNM_START}${FNM_END}`;
    expect(parseLoginShellProbe(stdout)).toEqual({ path: "/usr/bin", fnmDir: null });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns nulls when markers are missing", () => {
    expect(parseLoginShellProbe("garbage with no markers")).toEqual({
      path: null,
      fnmDir: null,
    });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("rehydratePath", () => {
  let restore: () => void;
  let tmp: string;

  beforeEach(() => {
    restore = snapshotEnv();
    tmp = mkdtempSync(path.join(os.tmpdir(), "agetor-login-path-"));
    process.env.HOME = tmp;
    // Disable the login-shell probe by clearing SHELL — these tests focus on
    // the merge/dedupe logic, not subprocess behavior.
    delete process.env.SHELL;
    // Keep the fnm macOS-store scan (and its real-FS access) out of these tests.
    delete process.env.FNM_DIR;
  });

  afterEach(() => {
    restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns the merged PATH and writes it to process.env.PATH", async () => {
    process.env.PATH = "/usr/bin:/bin";
    const result = await rehydratePath();
    expect(process.env.PATH).toBe(result);
    const segments = result.split(":");
    expect(segments).toContain("/usr/bin");
    expect(segments).toContain("/bin");
    expect(segments).toContain("/opt/homebrew/bin");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("is idempotent — calling twice produces the same PATH", async () => {
    process.env.PATH = "/usr/bin:/bin";
    const first = await rehydratePath();
    const second = await rehydratePath();
    expect(second).toBe(first);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("dedupes paths already present in the original PATH", async () => {
    process.env.PATH = `/opt/homebrew/bin:/usr/bin`;
    const result = await rehydratePath();
    const segments = result.split(":");
    const count = segments.filter((s) => s === "/opt/homebrew/bin").length;
    expect(count).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("preserves entries from the original PATH (never drops)", async () => {
    process.env.PATH = `/my/custom/bin:/usr/bin`;
    const result = await rehydratePath();
    expect(result.split(":")).toContain("/my/custom/bin");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("adopts FNM_DIR from the login shell and enumerates its versions", async () => {
    // Simulate a Finder launch: FNM_DIR absent from our env, but the user's
    // login shell exports it. A fake $SHELL prints the probe markers with a
    // FNM_DIR that has a node version installed; rehydratePath should adopt it
    // and defaultDevPaths() should then surface that version's bin on PATH.
    const fnmDir = path.join(tmp, "Library/Application Support/fnm");
    const bin = path.join(fnmDir, "node-versions/v20.11.0/installation/bin");
    mkdirSync(bin, { recursive: true });

    const fakeShell = path.join(tmp, "fake-login-shell.sh");
    writeFileSync(
      fakeShell,
      `#!/bin/sh
printf '%s' '${MARKER_START}'; printf '%s' "/opt/homebrew/bin"; printf '%s' '${MARKER_END}'
printf '%s' '${FNM_START}'; printf '%s' '${fnmDir}'; printf '%s' '${FNM_END}'
`,
    );
    chmodSync(fakeShell, 0o755);
    process.env.SHELL = fakeShell;
    delete process.env.FNM_DIR; // must be adopted from the probe, not the env
    process.env.PATH = "/usr/bin";

    const result = await rehydratePath();
    expect(process.env.FNM_DIR ?? "").toBe(fnmDir);
    expect(result.split(":")).toContain(bin);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("rehydratePath login-shell probe", () => {
  let restore: () => void;
  let tmp: string;

  beforeEach(() => {
    restore = snapshotEnv();
    tmp = mkdtempSync(path.join(os.tmpdir(), "agetor-login-path-"));
    process.env.HOME = tmp;
    delete process.env.FNM_DIR;
  });

  afterEach(() => {
    restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  function stubShell(body: string): string {
    const shell = path.join(tmp, "stub-shell.sh");
    writeFileSync(shell, `#!/bin/sh\n${body}\n`);
    chmodSync(shell, 0o755);
    return shell;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("adopts the PATH a stub login shell prints, ahead of the current PATH", async () => {
    process.env.SHELL = stubShell(
      `printf '%s' '${MARKER_START}'; printf '%s' "/stub/one:/stub/two"; printf '%s' '${MARKER_END}'`,
    );
    process.env.PATH = "/usr/bin:/bin";
    const result = await rehydratePath();
    const segments = result.split(":");
    expect(segments.slice(0, 2)).toEqual(["/stub/one", "/stub/two"]);
    expect(segments).toContain("/usr/bin");
    expect(process.env.PATH).toBe(result);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hanging login shell is killed at the budget and boot continues", async () => {
    process.env.SHELL = stubShell(
      `printf '%s' '${MARKER_START}'; printf '%s' "/early/bin"; printf '%s' '${MARKER_END}'\nsleep 30`,
    );
    process.env.PATH = "/usr/bin:/bin";
    const started = Date.now();
    const result = await rehydratePath();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.split(":")).toContain("/early/bin");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing shell binary falls back to the default dev paths", async () => {
    process.env.SHELL = path.join(tmp, "no-such-shell");
    process.env.PATH = "/usr/bin:/bin";
    const result = await rehydratePath();
    expect(result.split(":")).toContain("/opt/homebrew/bin");
    expect(result.split(":")).toContain("/usr/bin");
  });
});
