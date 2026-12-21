import { afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { createRunTmpdir, removeRunTmpdir } from "./test-run-tmpdir.ts";

/**
 * Bun test preload (registered in bunfig.toml under `[test]`).
 *
 * OpenCode writes into $HOME on EVERY invocation — even `--version` creates
 * XDG config/data/state/cache dirs and appends to a log file. Any unit test
 * that boots `server.ts` / `model-discovery.ts` or calls `checkAllHarnesses`
 * would otherwise resolve the machine's real `opencode` and pollute the
 * developer's home, so the default binary points at a path that cannot exist.
 * A test that needs OpenCode opts in explicitly by planting a stub and
 * setting `AGETOR_OPENCODE_BIN` (or a harness `bin`) itself.
 */
process.env.AGETOR_OPENCODE_BIN ??= "/nonexistent/agetor-test-opencode";

/**
 * Antigravity: the same rule, with more at stake. `agy` on a developer's
 * PATH is usually signed in (keyring) to a personal Google account, and a
 * built-in row started by a test (the app-token start/input cases, a
 * harness-status probe) would send real `session/prompt` and `agy models`
 * traffic to it, and spend that account's quota. Tests never reach a real
 * `agy` (docs/architecture/harness-antigravity.md). A test that needs the
 * driver plants the stub (`src/bun/fixtures/antigravity/agy-acp-stub.ts`)
 * behind a wrapper and sets `AGETOR_ANTIGRAVITY_BIN` itself, restoring it.
 * Pinned by `src/bun/test-preload-pins.test.ts`.
 */
process.env.AGETOR_ANTIGRAVITY_BIN ??= "/nonexistent/agetor-test-agy";

/**
 * The other harness CLIs, by the same rule: on a developer's PATH they are
 * installed and signed in, and every test file shares one process, so a file
 * that pins no binary of its own (or that runs after one restored its pin)
 * would resolve the real one. A test that needs a CLI plants a stub and sets
 * the variable itself, and puts the pin back. A core a test starts inherits
 * these from `process.env`. Each path keeps the CLI's own command name, which
 * is what `agetor harness shell` launches. Pinned by
 * `src/bun/test-preload-pins.test.ts`.
 */
process.env.AGETOR_CLAUDE_BIN ??= "/nonexistent/agetor-test/claude";
process.env.AGETOR_CODEX_BIN ??= "/nonexistent/agetor-test/codex";
process.env.AGETOR_CURSOR_BIN ??= "/nonexistent/agetor-test/cursor-agent";
process.env.AGETOR_GEMINI_BIN ??= "/nonexistent/agetor-test/gemini";
process.env.AGETOR_FX_BIN ??= "/nonexistent/agetor-test/fx";
process.env.AGETOR_COPILOT_BIN ??= "/nonexistent/agetor-test/copilot";
process.env.AGETOR_ROVO_BIN ??= "/nonexistent/agetor-test/rovo";

/**
 * The pins above only hold while a file leaves them alone. This one is checked where every process is started
 * (`coreSpawn`), so a test that unpins a variable, names a CLI bare or sets a harness `bin` still cannot run an installed
 * CLI: only a stand-in under this process's temp folder or the sources runs. A test that means to run a real one (the opt-in Copilot suite)
 * turns it off for itself. A core a test starts inherits it. Pinned by `src/bun/test-preload-pins.test.ts`.
 */
process.env.AGETOR_TEST_NO_REAL_AGENTS = "1";

/**
 * The Claude stub (`src/bun/fixtures/claude/claude-stub.ts`) lives 25 s after its stdin closes, as a real `claude` whose host was
 * killed does (plan F10: 20 to 60 s). That is its own default, so a case that proves the cleanup of a leftover agent (K10,
 * plan section 3.5) cannot pass because the stub left by itself. Almost every other test only closes the stdin to stop the
 * stub and waits for it, so under `bun test` the linger is 0 unless a test (or a core it starts) sets
 * `CLAUDE_STUB_EOF_LINGER_MS` itself. Pinned by `src/bun/test-preload-pins.test.ts`.
 */
process.env.CLAUDE_STUB_EOF_LINGER_MS ??= "0";

/**
 * Keep test scratch space off macOS's TCC-guarded `$TMPDIR`.
 *
 * On macOS `os.tmpdir()` resolves into `/private/var/folders/…`, and the OS
 * charges ~0.8 s for *executing* a script written there (the identical
 * script under `/tmp` starts in ~0.02 s — measured). Plenty of fixtures plant
 * `#!${process.execPath}` fake CLI binaries (harness CLIs, the
 * disclaim helper), spawning one per invocation; a test that makes a handful
 * of fake-CLI calls therefore blows its 5 s budget on that launch cost
 * alone, and background chains leaked by a timed-out test can then hang the
 * whole file. Redirecting the test process's `TMPDIR` removes the tax for
 * this process's own `os.tmpdir()` (where the fixtures are written). A child
 * sees the new value only when it is spawned with an env derived from
 * `process.env` (no `env` option, or `childEnv(...)` on its default base);
 * a spawn that passes a hand-built env without `TMPDIR` does not see this
 * override and falls back to whatever its own runtime picks, so a fixture
 * that must pin a child's temp dir sets `TMPDIR` in that env itself.
 * `AGETOR_TEST_KEEP_TMPDIR=1` opts out of both this redirect and the run
 * root below.
 *
 * One temp root per run (`src/test-run-tmpdir.ts`): `TMPDIR` points at
 * `<base>/agt-run-<pid>-XXXXXX`, removed once the whole run is done, so the
 * `mkdtemp` fixtures tests leave behind go with it instead of piling up
 * (100k+ leaked `agetor-*` directories, tens of GB, before this). A root
 * whose run died without exiting cleanly is swept by the next run.
 * The name must not contain "agetor": `claude-session-scan.ts` hides any
 * session whose cwd is under `os.tmpdir()` with "agetor" in its path, which
 * would hide every fixture session under the root.
 * `AGETOR_TEST_RETAIN_TMPDIR=1` keeps this run's root for inspection.
 */
if (process.env.AGETOR_TEST_KEEP_TMPDIR !== "1") {
  let base = tmpdir();
  if (
    process.platform === "darwin"
    && (base.startsWith("/var/folders/") || base.startsWith("/private/var/folders/"))
  ) {
    base = "/tmp";
  }
  const runRoot = createRunTmpdir(base, "agt-run-");
  process.env.TMPDIR = runRoot;
  if (process.platform === "win32") {
    // Node/Bun's `os.tmpdir()` reads TEMP (then TMP) on Windows, not TMPDIR.
    process.env.TEMP = runRoot;
    process.env.TMP = runRoot;
  }
  if (process.env.AGETOR_TEST_RETAIN_TMPDIR !== "1") {
    // `bun test` fires neither `exit` nor `beforeExit` (Bun 1.3.10); an
    // `afterAll` registered in a preload runs once, after every file, even
    // when tests fail.
    afterAll(() => {
      removeRunTmpdir(runRoot);
    });
    process.on("exit", () => removeRunTmpdir(runRoot));
  }
}
