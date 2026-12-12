// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  for (const name of ["AGETOR_OPENCODE_BIN", "AGETOR_ANTIGRAVITY_BIN"]) {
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("the preload is registered for every bun test run", () => {
    const bunfig = readFileSync(path.resolve(import.meta.dir, "../../bunfig.toml"), "utf8");
    expect(bunfig).toMatch(/preload\s*=.*test-preload\.ts/);
  });
});
