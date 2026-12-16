// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// The order of Claude's usage sources (docs/plans/agent-host-claude-sdk.md T12): the host's `usage` child (the
// SDK's usage call), then Claude Code's own `.claude.json` cache, then "unavailable". A fake host
// (fixtures/fake-usage-host.ts) stands in for the bundled `agent-host usage` process; the SDK side itself is
// covered against a fake `claude` in host/claude-usage.test.ts.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { snapshotTestEnv } from "../test-data-dir.ts";

// Top-level, before any db.ts-touching import: the reader reaches db-async through agents.ts.
const root = mkdtempSync(path.join(tmpdir(), "agetor-claude-usage-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

let usage: typeof import("./claude-usage.ts");
let withDisclaimOn: typeof import("../test-disclaim-on.ts").withDisclaimOn;
let rmTestDataDir: typeof import("../test-data-dir.ts").rmTestDataDir;
let prevApiToken: string | undefined;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  usage = await import("./claude-usage.ts");
  ({ withDisclaimOn } = await import("../test-disclaim-on.ts"));
  ({ rmTestDataDir } = await import("../test-data-dir.ts"));
  // So the "never reaches the child" assertion has something to leak.
  prevApiToken = process.env.AGETOR_API_TOKEN;
  process.env.AGETOR_API_TOKEN = "synthetic-master-token";
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => usage.__testing.reset());

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (prevApiToken === undefined) delete process.env.AGETOR_API_TOKEN;
  else process.env.AGETOR_API_TOKEN = prevApiToken;
  rmTestDataDir(process.env.AGETOR_DATA_DIR ?? "");
  restoreEnv();
});
// The suite is skipped on Windows and so is the hook above; the pins still have to go back.
if (AGETOR_WINDOWS_SKIP) afterAll(restoreEnv);

const FAKE_HOST = path.join(import.meta.dir, "fixtures", "fake-usage-host.ts");
const CACHE_AT_MS = 1_796_700_000_000;
let counter = 0;

function account(env: Record<string, string> = {}): { harness: Harness; home: string; log: string } {
  const home = path.join(root, `acct-${(counter += 1)}`);
  mkdirSync(home, { recursive: true });
  const log = path.join(home, "host.log");
  const harness: Harness = {
    id: `claude-acct-${counter}`,
    kind: "claude-code",
    label: "test",
    isBuiltin: false,
    home,
    bin: "/nonexistent/claude-for-the-fake-host",
    env: { FAKE_USAGE_HOST_LOG: log, ...env },
    enabled: true,
  };
  return { harness, home, log };
}

function useFakeHost(): void {
  usage.__testing.setHostCommand([process.execPath, FAKE_HOST]);
}

/** A `.claude.json` as Claude Code writes it, with other fields that must not be read. */
function dotJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    oauthAccount: { organizationType: "claude_max", emailAddress: "someone@example.test" },
    userID: "user-secret",
    cachedUsageUtilization: {
      utilization: { five_hour: { utilization: 28, resets_at: "2026-12-08T17:00:00Z" } },
      fetchedAtMs: CACHE_AT_MS,
    },
    ...over,
  });
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("claudeDotJsonPath", () => {
  const h = (home: string | null, env: Record<string, string> = {}): Harness => ({
    id: "c", kind: "claude-code", label: "c", isBuiltin: false, home, bin: null, env, enabled: true,
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an aliased home keeps .claude.json directly under it; an env CONFIG_DIR wins; HOME alone uses <HOME>/.claude.json", () => {
    expect(usage.claudeDotJsonPath(h("/alias/home"))).toBe(path.join("/alias/home", ".claude.json"));
    expect(usage.claudeDotJsonPath(h("/alias/home", { CLAUDE_CONFIG_DIR: "/pinned" }))).toBe(path.join("/pinned", ".claude.json"));
    const prev = process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      expect(usage.claudeDotJsonPath(h(null, { HOME: "/envhome" }))).toBe(path.join("/envhome", ".claude.json"));
    } finally {
      if (prev !== undefined) process.env.CLAUDE_CONFIG_DIR = prev;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fetchClaudeQuota: sdk, then cache, then unavailable", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("1. the host's usage child answers: source sdk, meters from its windows, plan type, its own timestamp", async () => {
    useFakeHost();
    const { harness, log } = account();
    const quota = await usage.fetchClaudeQuota(harness);
    expect(quota).toMatchObject({ harnessId: harness.id, kind: "claude-code", status: "ok", source: "sdk", planType: "max", fetchedAtMs: 1_796_749_000_000, reason: null });
    // The malformed third window is dropped, the two good ones keep their reset times.
    expect(quota.meters).toEqual([
      { id: "five_hour", label: "Session (5h)", usedPercent: 12, resetsAtMs: 1_796_749_200_000 },
      { id: "weekly_all", label: "Weekly", usedPercent: 51, resetsAtMs: 1_797_076_800_000 },
    ]);
    // The child got the usage arguments, the account's own config dir, and no Agetor token.
    const call = JSON.parse(readFileSync(log, "utf8").trim().split("\n")[0] ?? "{}") as { argv: string[]; configDir: string | null; hasMasterToken: boolean };
    expect(call.argv.slice(0, 3)).toEqual(["usage", "--bin", harness.bin as string]);
    expect(call.argv).toContain("--cwd");
    expect(call.configDir).toBe(harness.home as string);
    expect(call.hasMasterToken).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2. the SDK answers missing: the .claude.json cache, with the time Claude Code wrote it", async () => {
    useFakeHost();
    const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "missing" });
    writeFileSync(path.join(home, ".claude.json"), dotJson());
    const quota = await usage.fetchClaudeQuota(harness);
    expect(quota).toMatchObject({ status: "ok", source: "cache", fetchedAtMs: CACHE_AT_MS, planType: null });
    expect(quota.meters).toEqual([{ id: "five_hour", label: "Session (5h)", usedPercent: 28, resetsAtMs: Date.parse("2026-12-08T17:00:00Z") }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2b. a host that fails, prints garbage or cannot start is the cache too, never an error", async () => {
    for (const mode of ["exit1", "garbage"]) {
      useFakeHost();
      const { harness, home } = account({ FAKE_USAGE_HOST_MODE: mode });
      writeFileSync(path.join(home, ".claude.json"), dotJson());
      expect((await usage.fetchClaudeQuota(harness)).source).toBe("cache");
    }
    // No host to start at all (a bundle the build did not ship).
    usage.__testing.setHostCommand(["/nonexistent/host-runtime"]);
    const { harness, home } = account();
    writeFileSync(path.join(home, ".claude.json"), dotJson());
    expect((await usage.fetchClaudeQuota(harness)).source).toBe("cache");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("3. neither: unavailable, a reason, no meters, and no error", async () => {
    useFakeHost();
    const { harness } = account({ FAKE_USAGE_HOST_MODE: "missing" });
    const quota = await usage.fetchClaudeQuota(harness);
    expect(quota.status).toBe("unavailable");
    expect(quota.meters).toEqual([]);
    expect(quota.reason).toContain("No usage data");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("3b. a cache with no timestamp, or with no meters, is not used (an age would be a guess)", async () => {
    useFakeHost();
    for (const blob of [
      dotJson({ cachedUsageUtilization: { utilization: { five_hour: { utilization: 28 } } } }),
      dotJson({ cachedUsageUtilization: { utilization: {}, fetchedAtMs: CACHE_AT_MS } }),
      dotJson({ cachedUsageUtilization: "oops" }),
      "{not json",
    ]) {
      const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "missing" });
      writeFileSync(path.join(home, ".claude.json"), blob);
      expect((await usage.fetchClaudeQuota(harness)).status).toBe("unavailable");
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cache path reads only the cache block: nothing of the account block reaches the snapshot", async () => {
    useFakeHost();
    const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "missing" });
    writeFileSync(path.join(home, ".claude.json"), dotJson());
    const quota = await usage.fetchClaudeQuota(harness);
    expect(JSON.stringify(quota)).not.toMatch(/someone@example|user-secret|claude_max|organizationType/);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a host that never answers ends at the core's budget and falls through to the cache", async () => {
    useFakeHost();
    usage.__testing.setHostTimeoutMs(1_000);
    const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "hang" });
    writeFileSync(path.join(home, ".claude.json"), dotJson());
    const started = Date.now();
    expect((await usage.fetchClaudeQuota(harness)).source).toBe("cache");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("overlapping reads of one account share one host child", async () => {
    useFakeHost();
    const { harness, log } = account();
    const [a, b] = await Promise.all([usage.fetchClaudeQuota(harness), usage.fetchClaudeQuota(harness)]);
    expect(a).toBe(b);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fetchClaudeQuota: agent-writable .claude.json", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP || process.platform !== "darwin")(
    "a .claude.json swapped for a symlink is not read while disclaiming (but is with the switch off)",
    async () => {
      useFakeHost();
      const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "missing" });
      const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-claude-usage-target-"));
      writeFileSync(path.join(elsewhere, "blob.json"), dotJson());
      symlinkSync(path.join(elsewhere, "blob.json"), path.join(home, ".claude.json"));

      expect((await usage.fetchClaudeQuota(harness)).source).toBe("cache");
      const disclaimed = await withDisclaimOn(() => usage.fetchClaudeQuota(harness));
      expect(disclaimed.status).toBe("unavailable");
      expect(disclaimed.meters).toEqual([]);
    },
  );

  test.skipIf(AGETOR_WINDOWS_SKIP)("a .claude.json that is a named pipe resolves at once to no data", async () => {
    useFakeHost();
    const { harness, home } = account({ FAKE_USAGE_HOST_MODE: "missing" });
    expect(spawnSync("/usr/bin/mkfifo", [path.join(home, ".claude.json")]).status).toBe(0);
    const started = Date.now();
    expect((await usage.fetchClaudeQuota(harness)).status).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the child runs in an empty folder under the data folder", async () => {
    useFakeHost();
    const { harness } = account();
    await usage.fetchClaudeQuota(harness);
    // db-path captured the data folder at its first import, which another file of the same run may own.
    const { dataDir } = await import("../db-path.ts");
    const dir = path.join(dataDir, "discovery", "probe-cwd");
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
});
