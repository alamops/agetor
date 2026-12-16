// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Codex's usage sources, in order (docs/plans/agent-host-claude-sdk.md T12): `account/rateLimits/read` on
// `codex app-server` (a fake in fixtures/fake-codex-app-server.ts speaks the shape codex 0.166 sends), then the
// last rate limits in Codex's own session files WITH THE EVENT'S OWN TIMESTAMP, then "unavailable". There is no
// token reader and no ChatGPT call to test: usage-sources.test.ts keeps it that way.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { HARNESS_QUOTA_STALE_MS } from "../../shared/harness-limits.ts";
import { quotaSummary } from "../../shared/harness-stack.ts";
import { snapshotTestEnv } from "../test-data-dir.ts";

// Top-level, before any db.ts-touching import: the reader reaches db-async through agents.ts.
const root = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-root-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

let codex: typeof import("./codex-usage.ts");
let rmTestDataDir: typeof import("../test-data-dir.ts").rmTestDataDir;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  codex = await import("./codex-usage.ts");
  ({ rmTestDataDir } = await import("../test-data-dir.ts"));
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => codex.__testing.setAppServerTimeoutMs(null));

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  rmTestDataDir(process.env.AGETOR_DATA_DIR ?? "");
  restoreEnv();
});
// The suite is skipped on Windows and so is the hook above; the pins still have to go back.
if (AGETOR_WINDOWS_SKIP) afterAll(restoreEnv);

const FAKE_APP_SERVER = path.join(import.meta.dir, "fixtures", "fake-codex-app-server.ts");
const FETCHED_AT_MS = 1_700_000_000_000;

const parseCodexRateLimits = (...args: Parameters<typeof import("./codex-usage.ts").parseCodexRateLimits>) =>
  codex.parseCodexRateLimits(...args);

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCodexRateLimits (a rollout file's rate_limits)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("maps a session-JSONL rate_limits blob to a weekly meter using resets_in_seconds", () => {
    const rateLimits = {
      primary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 275281 },
      secondary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 275281 },
    };

    const meters = parseCodexRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toEqual([
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 6,
        resetsAtMs: FETCHED_AT_MS + 275281 * 1000,
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 6,
        resetsAtMs: FETCHED_AT_MS + 275281 * 1000,
      },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("prefers resets_at over resets_in_seconds when both are present", () => {
    const rateLimits = {
      primary: { used_percent: 6, window_minutes: 10080, resets_at: 1787024752, resets_in_seconds: 999999 },
    };

    const meters = parseCodexRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toHaveLength(1);
    expect(meters[0]?.resetsAtMs).toBe(1787024752 * 1000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("maps a 5h-window primary meter to the session id/label", () => {
    const rateLimits = {
      primary: { used_percent: 10, window_minutes: 300, resets_in_seconds: 1000 },
    };

    const meters = parseCodexRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toEqual([
      {
        id: "session",
        label: "Session (5h)",
        usedPercent: 10,
        resetsAtMs: FETCHED_AT_MS + 1000 * 1000,
      },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("falls back to primary/secondary as the meter id when the window role is unrecognized", () => {
    // window_minutes: 0 -> 0 seconds -> inferWindowRole returns { id: "window", ... },
    // which parseCodexRateLimits maps back to the "primary"/"secondary" fallbackId.
    const rateLimits = {
      primary: { used_percent: 5, window_minutes: 0 },
      secondary: { used_percent: 8, window_minutes: 0 },
    };

    const meters = parseCodexRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toEqual([
      { id: "primary", label: "Usage", usedPercent: 5, resetsAtMs: null },
      { id: "secondary", label: "Usage", usedPercent: 8, resetsAtMs: null },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("includes a credits meter from rate_limits.credits", () => {
    const rateLimits = {
      primary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 100 },
      credits: { has_credits: true, unlimited: false, balance: 5 },
    };

    const meters = parseCodexRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toHaveLength(2);
    expect(meters[1]).toEqual({ id: "credits", label: "Credits: 5", usedPercent: 0, resetsAtMs: null });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a zero credits balance (number or string) reads as used 100", () => {
    for (const balance of [0, "0", "0.00"]) {
      const meters = parseCodexRateLimits(
        { primary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 100 }, credits: { has_credits: true, unlimited: false, balance } },
        FETCHED_AT_MS,
      );
      expect(meters[1]?.usedPercent).toBe(100);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns [] when rate_limits is null (exec-mode sessions per openai/codex#14728)", () => {
    expect(parseCodexRateLimits(null, FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns [] for undefined, non-object, and empty-object input", () => {
    expect(parseCodexRateLimits(undefined, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexRateLimits({}, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexRateLimits("garbage", FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexRateLimits(42, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexRateLimits([1, 2, 3], FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("never throws on deeply malformed shapes", () => {
    const garbageShapes: unknown[] = [
      { primary: "not-an-object" },
      { primary: { used_percent: "6" } },
      { primary: { used_percent: Number.NaN } },
      { credits: "not-an-object" },
    ];
    for (const shape of garbageShapes) {
      expect(() => parseCodexRateLimits(shape, FETCHED_AT_MS)).not.toThrow();
    }
  });
});


describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCodexRateLimits: the app-server's spelling and the expiry rule", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("reads camelCase windows (usedPercent, windowDurationMins, resetsAt) and a credits balance string", () => {
    const meters = parseCodexRateLimits(
      {
        primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_796_768_092 },
        secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1_797_306_520 },
        credits: { hasCredits: true, unlimited: false, balance: "1054.35" },
      },
      FETCHED_AT_MS,
    );
    expect(meters).toEqual([
      { id: "session", label: "Session (5h)", usedPercent: 42, resetsAtMs: 1_796_768_092_000 },
      { id: "weekly", label: "Weekly", usedPercent: 7, resetsAtMs: 1_797_306_520_000 },
      { id: "credits", label: "Credits: 1054.35", usedPercent: 0, resetsAtMs: null },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("with an expiry, a window that has reset since the snapshot is dropped, one still running is kept", () => {
    const fetched = 1_796_000_000_000;
    const limits = {
      primary: { used_percent: 90, window_minutes: 300, resets_at: (fetched + 60_000) / 1000 },
      secondary: { used_percent: 30, window_minutes: 10080, resets_at: (fetched + 3 * 86_400_000) / 1000 },
    };
    const later = parseCodexRateLimits(limits, fetched, { nowMs: fetched + 10 * 60_000 });
    expect(later.map((m) => m.id)).toEqual(["weekly"]);
    expect(parseCodexRateLimits(limits, fetched, { nowMs: fetched + 30_000 }).map((m) => m.id)).toEqual(["session", "weekly"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("with an expiry, a window with no reset time is dropped once the snapshot is older than the whole window", () => {
    const fetched = 1_796_000_000_000;
    const limits = { primary: { used_percent: 90, window_minutes: 300 } };
    expect(parseCodexRateLimits(limits, fetched, { nowMs: fetched + 4 * 3_600_000 }).map((m) => m.id)).toEqual(["session"]);
    expect(parseCodexRateLimits(limits, fetched, { nowMs: fetched + 6 * 3_600_000 })).toEqual([]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCodexRateLimitsRead: account/rateLimits/read", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the codex bucket first, other buckets as scoped meters, plan type from the snapshot", () => {
    const snapshot = {
      limitId: "codex",
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_796_768_092 },
      credits: { hasCredits: true, unlimited: false, balance: "5" },
      planType: "team",
    };
    const { meters, planType } = codex.parseCodexRateLimitsRead(
      {
        rateLimits: snapshot,
        rateLimitsByLimitId: {
          codex: snapshot,
          codex_sol: { limitId: "codex_sol", limitName: "GPT-6 Sol", primary: { usedPercent: 3, windowDurationMins: 300 }, credits: { hasCredits: true, unlimited: false, balance: "9" } },
        },
      },
      FETCHED_AT_MS,
    );
    expect(planType).toBe("team");
    expect(meters.map((m) => m.id)).toEqual(["session", "credits", "codex_sol_session"]);
    expect(meters[2]).toMatchObject({ label: "GPT-6 Sol — Session (5h)", scope: "GPT-6 Sol", usedPercent: 3 });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an older server's single bucket works, and nonsense is empty", () => {
    expect(codex.parseCodexRateLimitsRead({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080 } } }, FETCHED_AT_MS).meters.map((m) => m.id)).toEqual(["weekly"]);
    for (const bad of [null, undefined, "x", 1, [], {}, { rateLimits: null }, { rateLimitsByLimitId: { codex: 5 } }]) {
      expect(codex.parseCodexRateLimitsRead(bad, FETCHED_AT_MS).meters).toEqual([]);
    }
    expect(codex.parseCodexRateLimitsRead({ rateLimits: { planType: "unknown", primary: { usedPercent: 1, windowDurationMins: 300 } } }, FETCHED_AT_MS).planType).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("codex account files: agent-writable CODEX_HOME", () => {
  // `codexHome` is `<home>/.codex` for an aliased harness.
  const alias = (home: string): Harness => ({
    id: "codex-alias",
    kind: "codex",
    label: "test",
    isBuiltin: false,
    home,
    bin: null,
    env: {},
    enabled: true,
  });
  const STAMP = "2026-12-07T12:00:00.000Z";
  const tokenCount = (pct: number, timestamp: string | null = STAMP) =>
    JSON.stringify({
      ...(timestamp ? { timestamp } : {}),
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 10080 } } },
    });
  function freshHome(): { home: string; codexDir: string } {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-"));
    const codexDir = path.join(home, ".codex");
    mkdirSync(codexDir);
    return { home, codexDir };
  }
  function writeRollout(dayDir: string, body: string): string {
    mkdirSync(dayDir, { recursive: true });
    const file = path.join(dayDir, "rollout-2026-10-27T10-00-00-test.jsonl");
    writeFileSync(file, body);
    return file;
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("the harness env CODEX_HOME wins, and a built-in honors the process override", () => {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-"));
    const pinned = mkdtempSync(path.join(tmpdir(), "agetor-codex-pinned-"));
    expect(codex.codexHome({ ...alias(home), env: { CODEX_HOME: pinned } })).toBe(pinned);
    const prev = process.env.CODEX_HOME;
    const proc = mkdtempSync(path.join(tmpdir(), "agetor-codex-proc-"));
    process.env.CODEX_HOME = proc;
    try {
      expect(codex.codexHome({ ...alias(home), home: null, env: {} })).toBe(proc);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an env-map HOME reads <HOME>/.codex unless a CODEX_HOME applies; blanks are unset (S17)", () => {
    const prev = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const envHome = mkdtempSync(path.join(tmpdir(), "agetor-codex-envhome-"));
      expect(codex.codexHome({ ...alias(envHome), home: null, env: { HOME: envHome } })).toBe(path.join(envHome, ".codex"));
      // A blank CODEX_HOME in the env map is unset, so the home wins.
      const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-blank-"));
      expect(codex.codexHome({ ...alias(home), env: { CODEX_HOME: " " } })).toBe(path.join(home, ".codex"));
      // An inherited process CODEX_HOME reaches the spawn ahead of the HOME.
      const proc = mkdtempSync(path.join(tmpdir(), "agetor-codex-proc2-"));
      process.env.CODEX_HOME = proc;
      expect(codex.codexHome({ ...alias(envHome), home: null, env: { HOME: envHome } })).toBe(proc);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the newest rollout's last rate_limits is read, with the event's own timestamp", () => {
    const { home, codexDir } = freshHome();
    writeRollout(path.join(codexDir, "sessions", "2026", "10", "27"), `${tokenCount(5, "2026-12-07T11:00:00.000Z")}\n${tokenCount(7)}\n`);
    const found = codex.readNewestCodexRateLimits(alias(home));
    expect(found?.rateLimits).toEqual({ primary: { used_percent: 7, window_minutes: 10080 } });
    expect(found?.timestampMs).toBe(Date.parse(STAMP));
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a line with no usable timestamp reads as null, not as the file's mtime", () => {
    const { home, codexDir } = freshHome();
    writeRollout(path.join(codexDir, "sessions", "2026", "10", "27"), `${tokenCount(7, null)}\n`);
    expect(codex.readNewestCodexRateLimits(alias(home))?.timestampMs).toBeNull();
    writeRollout(path.join(codexDir, "sessions", "2026", "10", "28"), `${tokenCount(7, "not a date")}\n`);
    expect(codex.readNewestCodexRateLimits(alias(home))?.timestampMs).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a sessions folder swapped for a symlink is never listed", () => {
    const { home, codexDir } = freshHome();
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-target-"));
    writeRollout(path.join(elsewhere, "2026", "10", "27"), `${tokenCount(9)}\n`);
    symlinkSync(elsewhere, path.join(codexDir, "sessions"));
    expect(codex.readNewestCodexRateLimits(alias(home))).toBeNull();
    // A real archived_sessions still answers.
    writeRollout(path.join(codexDir, "archived_sessions", "2026", "10", "26"), `${tokenCount(3)}\n`);
    expect(codex.readNewestCodexRateLimits(alias(home))?.rateLimits).toEqual({
      primary: { used_percent: 3, window_minutes: 10080 },
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a rollout swapped for a symlink or a named pipe is not read", () => {
    const { home, codexDir } = freshHome();
    const dayDir = path.join(codexDir, "sessions", "2026", "10", "27");
    mkdirSync(dayDir, { recursive: true });
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-target-"));
    writeFileSync(path.join(elsewhere, "r.jsonl"), `${tokenCount(9)}\n`);
    symlinkSync(path.join(elsewhere, "r.jsonl"), path.join(dayDir, "rollout-linked.jsonl"));
    expect(codex.readNewestCodexRateLimits(alias(home))).toBeNull();

    expect(spawnSync("/usr/bin/mkfifo", [path.join(dayDir, "rollout-fifo.jsonl")]).status).toBe(0);
    const started = Date.now();
    expect(codex.readNewestCodexRateLimits(alias(home))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the rollout's tail is scanned: the last rate_limits past the 8 MB mark is found", () => {
    const { home, codexDir } = freshHome();
    const filler = `${JSON.stringify({ type: "response_item", payload: { text: "x".repeat(1024) } })}\n`;
    const body = `${tokenCount(1)}\n${filler.repeat(9 * 1024)}${tokenCount(42)}\n`;
    writeRollout(path.join(codexDir, "sessions", "2026", "10", "27"), body);
    expect(codex.readNewestCodexRateLimits(alias(home))?.rateLimits).toEqual({
      primary: { used_percent: 42, window_minutes: 10080 },
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("auth.json is never opened: a planted named pipe in its place changes nothing and blocks nothing", async () => {
    const { home, codexDir } = freshHome();
    expect(spawnSync("/usr/bin/mkfifo", [path.join(codexDir, "auth.json")]).status).toBe(0);
    writeRollout(path.join(codexDir, "sessions", "2026", "10", "27"), `${tokenCount(7, new Date().toISOString())}\n`);
    const h = { ...alias(home), bin: "/nonexistent/codex" };
    const started = Date.now();
    const quota = await codex.fetchCodexQuota(h);
    expect(quota.source).toBe("session-file");
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("fetchCodexQuota: app-server, then session files, then unavailable", () => {
  function acct(env: Record<string, string> = {}): { harness: Harness; codexDir: string; log: string } {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-acct-"));
    const codexDir = path.join(home, ".codex");
    mkdirSync(codexDir);
    const log = path.join(home, "app-server.log");
    const harness: Harness = {
      id: "codex-acct",
      kind: "codex",
      label: "test",
      isBuiltin: false,
      home,
      bin: FAKE_APP_SERVER,
      env: { FAKE_CODEX_LOG: log, ...env },
      enabled: true,
    };
    return { harness, codexDir, log };
  }
  const rollout = (codexDir: string, limits: unknown, timestamp: string | undefined): void => {
    const day = path.join(codexDir, "sessions", "2026", "12", "07");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      path.join(day, "rollout-2026-12-07T10-00-00-test.jsonl"),
      `${JSON.stringify({ ...(timestamp ? { timestamp } : {}), type: "event_msg", payload: { type: "token_count", rate_limits: limits } })}\n`,
    );
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("1. account/rateLimits/read answers: source app-server, live numbers, plan, scoped bucket, run as the account's own CODEX_HOME", async () => {
    const { harness, codexDir, log } = acct();
    const before = Date.now();
    const quota = await codex.fetchCodexQuota(harness);
    expect(quota).toMatchObject({ status: "ok", source: "app-server", planType: "team", reason: null });
    expect(quota.fetchedAtMs).toBeGreaterThanOrEqual(before);
    expect(quota.meters.map((m) => [m.id, m.usedPercent])).toEqual([
      ["session", 42],
      ["weekly", 7],
      ["credits", 0],
      ["codex_other_session", 3],
    ]);
    const seen = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv?: string[]; codexHome?: string; method?: string });
    expect(seen[0]?.argv).toEqual(["app-server"]);
    expect(seen[0]?.codexHome).toBe(codexDir);
    expect(seen.map((s) => s.method).filter(Boolean)).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2. the app-server errors: the session file's snapshot, stamped with its own time, which then reads stale", async () => {
    const { harness, codexDir } = acct({ FAKE_CODEX_MODE: "rpc-error" });
    const stamp = new Date(Date.now() - 3 * 60_000).toISOString();
    rollout(codexDir, { plan_type: "plus", primary: { used_percent: 61, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86_400 } }, stamp);
    const quota = await codex.fetchCodexQuota(harness);
    expect(quota).toMatchObject({ status: "ok", source: "session-file", planType: "plus", fetchedAtMs: Date.parse(stamp) });
    expect(quota.meters.map((m) => [m.id, m.usedPercent])).toEqual([["session", 61], ["weekly", 20]]);
    // Three minutes old: fresh for the failover. The same file an hour later reads stale (age is the event's, not the poll's).
    expect(quotaSummary(quota, Date.now()).stale).toBe(false);
    expect(quotaSummary(quota, Date.parse(stamp) + HARNESS_QUOTA_STALE_MS + 1).stale).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2b. an old snapshot keeps its old timestamp and loses the window that has since reset", async () => {
    const { harness, codexDir } = acct({ FAKE_CODEX_MODE: "empty" });
    const stamp = new Date(Date.now() - 8 * 3_600_000).toISOString();
    const soon = Math.floor(Date.now() / 1000) - 7 * 3600 + 3600;
    rollout(codexDir, { primary: { used_percent: 99, window_minutes: 300, resets_at: soon }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86_400 } }, stamp);
    const quota = await codex.fetchCodexQuota(harness);
    expect(quota.source).toBe("session-file");
    expect(quota.fetchedAtMs).toBe(Date.parse(stamp));
    expect(quota.meters.map((m) => m.id)).toEqual(["weekly"]);
    expect(quotaSummary(quota, Date.now()).stale).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2c. a snapshot with no timestamp, or only expired windows, is not used", async () => {
    const a = acct({ FAKE_CODEX_MODE: "rpc-error" });
    rollout(a.codexDir, { primary: { used_percent: 61, window_minutes: 300 } }, undefined);
    expect((await codex.fetchCodexQuota(a.harness)).status).toBe("unavailable");
    const b = acct({ FAKE_CODEX_MODE: "rpc-error" });
    rollout(b.codexDir, { primary: { used_percent: 61, window_minutes: 300 } }, new Date(Date.now() - 9 * 3_600_000).toISOString());
    expect((await codex.fetchCodexQuota(b.harness)).status).toBe("unavailable");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("2d. the app-server exits, hangs or is missing: the session files too, without an error", async () => {
    for (const mode of ["exit", "hang"]) {
      codex.__testing.setAppServerTimeoutMs(1_500);
      const { harness, codexDir } = acct({ FAKE_CODEX_MODE: mode });
      rollout(codexDir, { primary: { used_percent: 11, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86_400 } }, new Date().toISOString());
      expect((await codex.fetchCodexQuota(harness)).source).toBe("session-file");
    }
    const { harness, codexDir } = acct();
    rollout(codexDir, { primary: { used_percent: 11, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86_400 } }, new Date().toISOString());
    expect((await codex.fetchCodexQuota({ ...harness, bin: "/nonexistent/codex" })).source).toBe("session-file");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("3. nothing anywhere: unavailable, with a reason and no meters (an exec-mode session carries no rate_limits)", async () => {
    const { harness, codexDir } = acct({ FAKE_CODEX_MODE: "rpc-error" });
    expect(existsSync(path.join(codexDir, "sessions"))).toBe(false);
    const empty = await codex.fetchCodexQuota(harness);
    expect(empty).toMatchObject({ status: "unavailable", meters: [], harnessId: "codex-acct", kind: "codex" });
    expect(empty.reason).toContain("No Codex rate-limit data");
    rollout(codexDir, null, new Date().toISOString());
    expect((await codex.fetchCodexQuota(harness)).status).toBe("unavailable");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a live app-server answer wins over a fresher-looking session file", async () => {
    const { harness, codexDir } = acct();
    rollout(codexDir, { primary: { used_percent: 99, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 3600 } }, new Date().toISOString());
    const live = await codex.fetchCodexQuota(harness);
    expect(live.source).toBe("app-server");
    expect(live.meters[0]?.usedPercent).toBe(42);
  });
});

