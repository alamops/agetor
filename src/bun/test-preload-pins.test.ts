// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

// The PATH test below loads agents.ts, which opens db.ts on first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-preload-pins-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

// Every spelling that hands AGETOR_ANTIGRAVITY_BIN a bare value:
// `process.env.X = "agy"`, `process.env["X"] = 'agy'`, an object literal
// (`{ X: `agy` }`) and an `Object.assign`-style entry, in any of the three
// quote forms. An absolute path or `/nonexistent/...` never matches. One copy,
// so the spellings test below checks the regex the scan actually uses.
const BARE_ANTIGRAVITY_BIN = /AGETOR_ANTIGRAVITY_BIN["'`\]]*\s*[:=]\s*(["'`])([^"'`/][^"'`]*)\1/g;

// `bun test` shares one process and the real `agy` on a developer's PATH is
// signed in to a personal Google account. The preload must keep every harness
// CLI whose invocation has side effects or reaches an account pinned to a path
// that cannot exist; a test that needs one plants a stub and sets it itself.
const PRELOAD = readFileSync(path.resolve(import.meta.dir, "../test-preload.ts"), "utf8");

describe.skipIf(AGETOR_WINDOWS_SKIP)("src/test-preload.ts pins", () => {
  // Every harness kind has one: a file that pins no binary of its own must not reach an installed, signed-in CLI (S60).
  for (const kind of ["CLAUDE", "CODEX", "CURSOR", "GEMINI", "FX", "COPILOT", "OPENCODE", "ANTIGRAVITY", "ROVO"]) {
    const name = `AGETOR_${kind}_BIN`;
    test.skipIf(AGETOR_WINDOWS_SKIP)(`${name} defaults to a path that cannot exist`, () => {
      const m = PRELOAD.match(new RegExp(`^process\\.env\\.${name} \\?\\?= "(/nonexistent/[^"]+)";$`, "m"));
      expect(m).not.toBeNull();
      expect(Bun.which(m![1]!)).toBeNull();
    });
  }

  test("the Claude stub's own EOF linger is the 20 to 60 s of a real claude (plan F10), and only the preload makes it 0 for the other tests", () => {
    const stub = readFileSync(path.resolve(import.meta.dir, "fixtures/claude/claude-stub.ts"), "utf8");
    const m = /const eofLingerMs = Number\(process\.env\.CLAUDE_STUB_EOF_LINGER_MS \?\? ([0-9_]+)\);/.exec(stub);
    expect(m, "the stub's default linger").not.toBeNull();
    const ms = Number(m![1]!.replaceAll("_", ""));
    expect(ms).toBeGreaterThanOrEqual(20_000);
    expect(ms).toBeLessThanOrEqual(60_000);
    expect(/^process\.env\.CLAUDE_STUB_EOF_LINGER_MS \?\?= "0";$/m.test(PRELOAD)).toBe(true);
  });

  // A test file that sets the variable in a `beforeEach` (or at its top) for
  // the whole file undoes the pin for every spawn test beside it. (OpenCode is
  // left out: `agents.test.ts` sets its name on purpose and restores the pin.) A file that
  // needs a stub sets it for the test that needs it and restores it, and a
  // value that resolves nowhere (`/nonexistent/...`) is always fine.
  test.skipIf(AGETOR_WINDOWS_SKIP)("no test file assigns a bare, PATH-resolvable AGETOR_ANTIGRAVITY_BIN (the real agy is signed in to a Google account)", () => {
    const offenders: string[] = [];
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith(".test.ts") ? [path.join(dir, e.name)] : [],
      );
    for (const file of walk(path.resolve(import.meta.dir, ".."))) {
      if (file === import.meta.path) continue;
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(BARE_ANTIGRAVITY_BIN)) {
        // An absolute path or an explicit stub is a deliberate seam; a bare
        // command name is resolved through PATH to the developer's real CLI.
        offenders.push(`${path.relative(process.cwd(), file)}: AGETOR_ANTIGRAVITY_BIN = ${m[1]}${m[2]}${m[1]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // `delete process.env.AGETOR_ANTIGRAVITY_BIN` (a restore that forgot the
  // pin, or a test that wants "no override") would otherwise leave the PATH
  // lookup, i.e. the developer's signed-in `agy`. Under NODE_ENV=test the
  // fallback fails closed.
  test.skipIf(AGETOR_WINDOWS_SKIP)("with the variable deleted, bin resolution under NODE_ENV=test still cannot reach a PATH agy", async () => {
    const { antigravityFallbackBin, ANTIGRAVITY_TEST_BIN } = await import("./antigravity-bin.ts");
    expect(process.env.NODE_ENV).toBe("test");
    const saved = process.env.AGETOR_ANTIGRAVITY_BIN;
    delete process.env.AGETOR_ANTIGRAVITY_BIN;
    try {
      expect(antigravityFallbackBin()).toBe(ANTIGRAVITY_TEST_BIN);
      expect(Bun.which(ANTIGRAVITY_TEST_BIN)).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.AGETOR_ANTIGRAVITY_BIN;
      else process.env.AGETOR_ANTIGRAVITY_BIN = saved;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("both PATH fallbacks for agy go through antigravityFallbackBin, never a bare \"agy\"", () => {
    for (const f of ["agents.ts", "agent-discovery.ts"]) {
      const text = readFileSync(path.resolve(import.meta.dir, f), "utf8");
      expect(text).toContain("antigravityFallbackBin()");
      expect(text).not.toMatch(/(?:fallback\s*=|\?\?)\s*"agy"/);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the scan regex catches the spellings the old one missed", () => {
    const hit = (t: string) => [...t.matchAll(BARE_ANTIGRAVITY_BIN)].length;
    expect(hit(`process.env.AGETOR_ANTIGRAVITY_BIN = "agy";`)).toBe(1);
    expect(hit(`process.env["AGETOR_ANTIGRAVITY_BIN"] = 'agy';`)).toBe(1);
    expect(hit("const env = { AGETOR_ANTIGRAVITY_BIN: `agy` };")).toBe(1);
    expect(hit(`process.env.AGETOR_ANTIGRAVITY_BIN = "/bin/echo";`)).toBe(0);
    expect(hit(`AGETOR_ANTIGRAVITY_BIN: "/nonexistent/x",`)).toBe(0);
    expect(hit(`Object.assign(process.env, { AGETOR_ANTIGRAVITY_BIN: "agy" });`)).toBe(1);
    expect(hit(`process.env.AGETOR_ANTIGRAVITY_BIN = WRAPPER;`)).toBe(0);
  });

  // The fallback through the production code, not the helper alone: a signed-in
  // `agy` first on PATH, the variable deleted. A PATH lookup would find it, so
  // the spawn path (`resolveBin`) and the model probe (`refreshKindModels`)
  // must both resolve somewhere else, and the fake must never run.
  test.skipIf(AGETOR_WINDOWS_SKIP)("with the variable deleted and an `agy` first on PATH, neither resolveBin nor the model probe reaches it", async () => {
    const { ANTIGRAVITY_TEST_BIN } = await import("./antigravity-bin.ts");
    const { resolveBin } = await import("./agents.ts");
    const discovery = await import("./agent-discovery.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "agt-path-agy-"));
    const marker = path.join(dir, "reached");
    const fake = path.join(dir, "agy");
    writeFileSync(fake, `#!/bin/sh\necho "$@" >> "${marker}"\necho "gemini-4-neon-high"\n`, { mode: 0o755 });
    const savedBin = process.env.AGETOR_ANTIGRAVITY_BIN;
    const savedPath = process.env.PATH;
    const builtin = { id: "antigravity", kind: "antigravity", label: "Antigravity", isBuiltin: true, home: null, bin: null, env: {}, enabled: true } as never;
    try {
      process.env.PATH = `${dir}:${savedPath ?? ""}`;
      // Positive control: the probe does run, and reaches a bin it is pointed at.
      process.env.AGETOR_ANTIGRAVITY_BIN = fake;
      discovery.__testing.resetForTests();
      await discovery.refreshKindModels("antigravity");
      expect(readFileSync(marker, "utf8")).toContain("models");
      rmSync(marker);

      delete process.env.AGETOR_ANTIGRAVITY_BIN;
      expect(Bun.which("agy", { PATH: process.env.PATH })).toBe(fake);
      expect(resolveBin(builtin)).toBe(ANTIGRAVITY_TEST_BIN);
      discovery.__testing.resetForTests();
      await discovery.refreshKindModels("antigravity");
      expect(discovery.getDiscoveredModels("antigravity")).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = savedPath;
      if (savedBin === undefined) delete process.env.AGETOR_ANTIGRAVITY_BIN;
      else process.env.AGETOR_ANTIGRAVITY_BIN = savedBin;
      discovery.__testing.resetForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // M25: a file that sets a variable to a bare name, or deletes it, sends the lookup to PATH, where the developer's
  // signed-in CLIs are. Whatever found the path, the spawn wrapper refuses one that is not a test's own.
  test.skipIf(AGETOR_WINDOWS_SKIP)("no agent CLI outside the temp and source folders is run, by its path or by its name", async () => {
    const { coreSpawn, coreSpawnSync } = await import("./core-spawn.ts");
    // Outside every folder a test plants a stub in, as an installed CLI is.
    const base = path.resolve(import.meta.dir, "../../node_modules/.cache");
    mkdirSync(base, { recursive: true });
    const dir = mkdtempSync(path.join(base, "agetor-cli-guard-"));
    const marker = path.join(DATA_DIR, "installed-cli-ran");
    try {
      for (const name of ["claude", "codex", "cursor-agent", "gemini", "fx", "agy", "opencode", "copilot"]) {
        const fake = path.join(dir, name);
        writeFileSync(fake, `#!/bin/sh\necho ${name} >> "${marker}"\n`, { mode: 0o755 });
        const env = { PATH: `${dir}:/usr/bin:/bin` };
        expect({ name, code: (coreSpawnSync(fake, []).error as NodeJS.ErrnoException | undefined)?.code }).toEqual({ name, code: "ENOENT" });
        expect({ name, code: (coreSpawnSync(name, [], { env }).error as NodeJS.ErrnoException | undefined)?.code }).toEqual({ name, code: "ENOENT" });
        expect(() => coreSpawn([fake])).toThrow();
        expect(() => coreSpawn([name], { env })).toThrow();
      }
      expect(existsSync(marker)).toBe(false);
      // A stub a test planted in its own temp folder still runs.
      const stub = path.join(mkdtempSync(path.join(tmpdir(), "agetor-cli-stub-")), "claude");
      writeFileSync(stub, "#!/bin/sh\necho stub\n", { mode: 0o755 });
      expect(String(coreSpawnSync(stub, []).stdout)).toBe("stub\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A folder outside every place a test plants a stub in, as an installed CLI's is. */
  function installedDir(): string {
    const base = path.resolve(import.meta.dir, "../../node_modules/.cache");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, "agetor-cli-guard-"));
  }

  test("S76: a `.cmd` shim is refused by its own name, though what runs is its interpreter", async () => {
    const { coreSpawn, coreSpawnSync } = await import("./core-spawn.ts");
    const { __setCmdShimForTest } = await import("./windows-command.ts");
    const dir = installedDir();
    const marker = path.join(DATA_DIR, "shim-ran");
    try {
      const shim = path.join(dir, "codex.cmd");
      const script = path.join(dir, "codex.js");
      writeFileSync(shim, "@echo off\n", { mode: 0o755 });
      writeFileSync(script, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "ran");\n`);
      __setCmdShimForTest((file) => (file === shim ? [process.execPath, script] : null));
      const syncError = coreSpawnSync(shim, []).error as NodeJS.ErrnoException | undefined;
      expect(syncError?.code).toBe("ENOENT");
      // N53: the refusal names the CLI that was refused, not the interpreter the shim runs through.
      expect(syncError?.path).toBe(shim);
      expect(() => coreSpawn([shim])).toThrow();
      let asyncPath: string | undefined;
      try { coreSpawn([shim]); } catch (e) { asyncPath = (e as NodeJS.ErrnoException).path; }
      expect(asyncPath).toBe(shim);
      await Bun.sleep(500);
      expect(existsSync(marker)).toBe(false);
    } finally {
      __setCmdShimForTest(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S75: the plan-usage call never runs an installed `claude` through the SDK's own spawn", async () => {
    const { fetchClaudeUsage } = await import("./host/claude-usage.ts");
    const dir = installedDir();
    const marker = path.join(DATA_DIR, "usage-ran");
    try {
      const fake = path.join(dir, "claude");
      writeFileSync(fake, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
      const out = await fetchClaudeUsage({ bin: fake, cwd: dir, timeoutMs: 3_000 });
      expect(out.ok).toBe(false);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("N44: only this run's temp folder counts, read when the CLI is started", async () => {
    const { coreSpawnSync } = await import("./core-spawn.ts");
    const marker = path.join(DATA_DIR, "other-temp-ran");
    // Another program's folder directly under /tmp: not this run's, so what is there is not a test's stand-in.
    const elsewhere = mkdtempSync("/tmp/agetor-not-this-run-");
    const later = installedDir();
    const saved = process.env.TMPDIR;
    try {
      const foreign = path.join(elsewhere, "claude");
      writeFileSync(foreign, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
      expect((coreSpawnSync(foreign, []).error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT");
      expect(existsSync(marker)).toBe(false);
      // A temp folder set after the module was loaded is this process's temp folder.
      process.env.TMPDIR = later;
      const stub = path.join(later, "claude");
      writeFileSync(stub, "#!/bin/sh\necho stub\n", { mode: 0o755 });
      expect(String(coreSpawnSync(stub, []).stdout)).toBe("stub\n");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
      rmSync(elsewhere, { recursive: true, force: true });
      rmSync(later, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preload turns that refusal on for every test process and its children", () => {
    expect(/^process\.env\.AGETOR_TEST_NO_REAL_AGENTS = "1";$/m.test(PRELOAD)).toBe(true);
    expect(process.env.AGETOR_TEST_NO_REAL_AGENTS).toBe("1");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preload is registered for every bun test run", () => {
    const bunfig = readFileSync(path.resolve(import.meta.dir, "../../bunfig.toml"), "utf8");
    expect(bunfig).toMatch(/preload\s*=.*test-preload\.ts/);
  });
});
