// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentKind, Harness } from "../shared/types.ts";
import { cliVersionSatisfies, parseCliVersion } from "../shared/cli-version.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

// agent-status.ts imports db.ts, which opens (and migrates) its sqlite file at
// module load, so the data dir must be set before a *dynamic* import.
const dataDir = mkdtempSync(path.join(tmpdir(), "agetor-copilot-status-db-"));
process.env.AGETOR_DATA_DIR = dataDir;
const { checkHarness, upgradeHintFor, INSTALL_HINTS, installHintsFor, __testing: statusTesting } = await import("./agent-status.ts");
const { __testing: discoveryTesting, getDiscoveredModels, refreshKindModels } = await import("./agent-discovery.ts");

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  rmTestDataDir(dataDir);
});

function builtin(kind: AgentKind): Harness {
  return { id: kind, kind, label: kind, isBuiltin: true, home: null, bin: null, env: {}, enabled: true };
}

/** `copilot help config`, shaped like 1.0.104's output: several config keys,
 * each with its own `- "value"` list, the `model` block in the middle. */
const HELP_CONFIG = [
  "Configuration Settings:",
  "",
  "  `effortLevel`: Reasoning effort level.",
  '    - "low"',
  '    - "medium"',
  '    - "high"',
  "",
  "  `model`: AI model to use for Copilot CLI; can be changed with /model",
  "    command or --model flag option.",
  '    - "claude-sonnet-5.5"',
  '    - "gpt-6.1-sol"',
  '    - "claude-sonnet-5.5"',
  '    - "gemini-4-argon"',
  "",
  "  `theme`: UI theme.",
  '    - "auto"',
  '    - "dark"',
  "",
].join("\n");

let sandbox: string;
const ORIGINAL_PATH = process.env.PATH;

function stub(name: string, body: string): string {
  const file = path.join(sandbox, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const GITHUB_BODY = [
  'if [ "$1" = "--version" ]; then echo "GitHub Copilot CLI 1.0.104."; echo "Run copilot update to check for updates."; exit 0; fi',
  'if [ "$1" = "help" ] && [ "$2" = "config" ]; then',
  '  [ "$COPILOT_OFFLINE" = "true" ] || { echo "offline flag missing" >&2; exit 3; }',
  `  cat <<'EOT'\n${HELP_CONFIG}\nEOT`,
  "  exit 0",
  "fi",
  "exit 1",
].join("\n");

if (!AGETOR_WINDOWS_SKIP) beforeEach(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "agetor-copilot-stub-"));
  delete process.env.AGETOR_COPILOT_BIN;
  statusTesting.clearStatusCache();
  discoveryTesting.resetForTests();
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.AGETOR_COPILOT_BIN;
  rmSync(sandbox, { recursive: true, force: true });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("checkHarness (copilot identity gate)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("GitHub Copilot CLI: available, version parsed, loggedIn null", async () => {
    process.env.AGETOR_COPILOT_BIN = stub("copilot", GITHUB_BODY);
    const status = await checkHarness(builtin("copilot"));
    expect(status.available).toBe(true);
    expect(status.reason).toBeNull();
    expect(status.installHint).toBeNull();
    expect(status.loggedIn).toBeNull();
    expect(status.authHelp).toBeNull();
    expect(status.version).toBe("GitHub Copilot CLI 1.0.104.");
    expect(parseCliVersion(status.version)).toEqual({ major: 1, minor: 0, patch: 104 });
    expect(cliVersionSatisfies(status.version, "1.0.104")).toBe(true);
    expect(cliVersionSatisfies(status.version, "1.0.105")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("AWS Copilot (same binary name): unavailable with the reason and the cask install hint", async () => {
    process.env.AGETOR_COPILOT_BIN = stub("copilot", 'echo "copilot version: v1.34.0"');
    const status = await checkHarness(builtin("copilot"));
    expect(status.available).toBe(false);
    expect(status.reason).toBe(
      "`copilot` isn't GitHub Copilot CLI (AWS Copilot ships a binary of the same name)",
    );
    expect(status.installHint).toBe("brew install --cask copilot-cli");
    expect(status.loggedIn).toBeNull();
    expect(status.path).toBe(process.env.AGETOR_COPILOT_BIN!);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a version probe that yields nothing (no output, or a non-zero exit) never trips the gate", async () => {
    // The npm loader's first launch can blow the probe budget; the row then
    // has no version and must stay available rather than read as AWS Copilot.
    for (const body of ["exit 0", 'echo "unpacking…" >&2; exit 1']) {
      statusTesting.clearStatusCache();
      process.env.AGETOR_COPILOT_BIN = stub("copilot", body);
      const status = await checkHarness(builtin("copilot"));
      expect(status.version).toBeNull();
      expect(status.available).toBe(true);
      expect(status.reason).toBeNull();
      expect(status.installHint).toBeNull();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the identity marker matches case-insensitively", async () => {
    process.env.AGETOR_COPILOT_BIN = stub("copilot", 'echo "github copilot cli 1.0.120"');
    const status = await checkHarness(builtin("copilot"));
    expect(status.available).toBe(true);
    expect(status.version).toBe("github copilot cli 1.0.120");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the gate is copilot-only: another kind whose --version lacks the marker stays available", async () => {
    const prev = process.env.AGETOR_CODEX_BIN;
    process.env.AGETOR_CODEX_BIN = stub("codex", 'echo "codex-cli 0.159.0"');
    try {
      const status = await checkHarness(builtin("codex"));
      expect(status.available).toBe(true);
      expect(status.reason).toBeNull();
      expect(status.version).toBe("codex-cli 0.159.0");
    } finally {
      if (prev === undefined) delete process.env.AGETOR_CODEX_BIN;
      else process.env.AGETOR_CODEX_BIN = prev;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing binary reports the cask install hint", async () => {
    process.env.AGETOR_COPILOT_BIN = path.join(sandbox, "nope");
    const status = await checkHarness(builtin("copilot"));
    expect(status.available).toBe(false);
    expect(status.installHint).toBe(INSTALL_HINTS.copilot);
    expect(installHintsFor("darwin").copilot).toBe("brew install --cask copilot-cli");
    expect(installHintsFor("linux").copilot).toBe("npm i -g @github/copilot");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("upgradeHintFor (copilot)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("Homebrew cask install -> brew upgrade --cask", () => {
    expect(upgradeHintFor("copilot", "/opt/homebrew/bin/copilot")).toBe("brew upgrade --cask copilot-cli");
    expect(upgradeHintFor("copilot", "/opt/homebrew/Caskroom/copilot-cli/1.0.104/copilot")).toBe(
      "brew upgrade --cask copilot-cli",
    );
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("non-Homebrew, npm-under-Homebrew and unknown path -> copilot update", () => {
    expect(upgradeHintFor("copilot", "/Users/me/.local/bin/copilot")).toBe("copilot update");
    expect(upgradeHintFor("copilot", null)).toBe("copilot update");
    const npmRoot = mkdtempSync(path.join(tmpdir(), "agetor-copilot-npm-"));
    try {
      // Not under a Homebrew prefix, so this is the plain non-brew path too.
      expect(upgradeHintFor("copilot", path.join(npmRoot, "node_modules", ".bin", "copilot"))).toBe("copilot update");
    } finally {
      rmSync(npmRoot, { recursive: true, force: true });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCopilotModels", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("reads only the model block, dedupes, stops at the next key", () => {
    expect(discoveryTesting.parseCopilotModels(HELP_CONFIG)).toEqual([
      { id: "claude-sonnet-5.5" },
      { id: "gpt-6.1-sol" },
      { id: "gemini-4-argon" },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("ignores other blocks' value lists and tolerates a model block at end of input", () => {
    const text = ['  `theme`: x', '    - "dark"', '  `model`: y', '    - "kimi-k3"'].join("\n");
    expect(discoveryTesting.parseCopilotModels(text)).toEqual([{ id: "kimi-k3" }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("strips ANSI and CRLF, drops non-id items, returns [] with no model block", () => {
    const text = '\x1b[1m  `model`:\x1b[0m desc\r\n    - "gpt-5.5"\r\n    - "not an id"\r\n';
    expect(discoveryTesting.parseCopilotModels(text)).toEqual([{ id: "gpt-5.5" }]);
    expect(discoveryTesting.parseCopilotModels('  `theme`: x\n    - "dark"\n')).toEqual([]);
    expect(discoveryTesting.parseCopilotModels("")).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("discoverCopilot / runRefreshKind", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("discoverCopilot runs `help config` offline via the stub", async () => {
    const bin = stub("copilot", GITHUB_BODY);
    const models = await discoveryTesting.discoverCopilot({}, bin);
    expect(models.map((m) => m.id)).toEqual(["claude-sonnet-5.5", "gpt-6.1-sol", "gemini-4-argon"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a failing or missing binary degrades to []", async () => {
    expect(await discoveryTesting.discoverCopilot({}, stub("bad", "exit 2"))).toEqual([]);
    expect(await discoveryTesting.discoverCopilot({}, path.join(sandbox, "missing"))).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("refreshKindModels('copilot') fills the kind-level cache from AGETOR_COPILOT_BIN", async () => {
    process.env.AGETOR_COPILOT_BIN = stub("copilot", GITHUB_BODY);
    await refreshKindModels("copilot");
    expect(getDiscoveredModels("copilot").map((m) => m.id)).toEqual([
      "claude-sonnet-5.5",
      "gpt-6.1-sol",
      "gemini-4-argon",
    ]);
  });
});
