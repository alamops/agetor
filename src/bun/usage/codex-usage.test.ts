// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { withDisclaimOn } from "../test-disclaim-on.ts";
import {
  codexHome,
  parseCodexSessionRateLimits,
  parseCodexUsage,
  readCodexToken,
  readNewestCodexRateLimits,
} from "./codex-usage.ts";

const FETCHED_AT_MS = 1_700_000_000_000;

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCodexUsage", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("maps a wham/usage-shaped body to session + weekly + credits meters", () => {
    const json = {
      plan_type: "plus",
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1787024752, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 40, reset_at: 1787100000, limit_window_seconds: 604800 },
      },
      credits: { has_credits: true, unlimited: false, balance: 42.5 },
    };

    const meters = parseCodexUsage(json, FETCHED_AT_MS);

    expect(meters).toEqual([
      {
        id: "session",
        label: "Session (5h)",
        usedPercent: 12,
        resetsAtMs: 1787024752 * 1000,
      },
      {
        id: "weekly",
        label: "Weekly",
        usedPercent: 40,
        resetsAtMs: 1787100000 * 1000,
      },
      {
        id: "credits",
        label: "Credits: 42.5",
        usedPercent: 0,
        resetsAtMs: null,
      },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("rounds usedPercent to the nearest whole percent", () => {
    const json = {
      rate_limit: {
        primary_window: { used_percent: 12.6, limit_window_seconds: 18000 },
      },
    };

    const meters = parseCodexUsage(json, FETCHED_AT_MS);

    expect(meters).toHaveLength(1);
    expect(meters[0]?.usedPercent).toBe(13);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("accepts both reset_at and resets_at spellings on rate_limit windows", () => {
    const jsonWithResetAt = {
      rate_limit: {
        primary_window: { used_percent: 12, reset_at: 1787024752, limit_window_seconds: 18000 },
      },
    };
    const jsonWithResetsAt = {
      rate_limit: {
        primary_window: { used_percent: 12, resets_at: 1787024752, limit_window_seconds: 18000 },
      },
    };

    const metersA = parseCodexUsage(jsonWithResetAt, FETCHED_AT_MS);
    const metersB = parseCodexUsage(jsonWithResetsAt, FETCHED_AT_MS);

    expect(metersA).toHaveLength(1);
    expect(metersB).toHaveLength(1);
    expect(metersA[0]?.resetsAtMs).toBe(1787024752 * 1000);
    expect(metersB[0]?.resetsAtMs).toBe(1787024752 * 1000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("prefers reset_at over resets_at when both are present", () => {
    const json = {
      rate_limit: {
        primary_window: {
          used_percent: 12,
          reset_at: 111,
          resets_at: 222,
          limit_window_seconds: 18000,
        },
      },
    };

    const meters = parseCodexUsage(json, FETCHED_AT_MS);

    expect(meters[0]?.resetsAtMs).toBe(111 * 1000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("maps model-scoped additional_rate_limits[] entries", () => {
    // NOTE: additional_rate_limits entries carry primary_window/secondary_window
    // directly on the entry object (not nested under a `rate_limit` key) — see
    // parseCodexUsage's `e[key]` lookup over ["primary_window", "secondary_window"].
    const json = {
      additional_rate_limits: [
        {
          limit_name: "gpt-5",
          primary_window: { used_percent: 20, reset_at: 1787024752, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 55, reset_at: 1787100000, limit_window_seconds: 604800 },
        },
      ],
    };

    const meters = parseCodexUsage(json, FETCHED_AT_MS);

    expect(meters).toEqual([
      {
        id: "gpt-5_session",
        label: "gpt-5 — Session (5h)",
        usedPercent: 20,
        resetsAtMs: 1787024752 * 1000,
        scope: "gpt-5",
      },
      {
        id: "gpt-5_weekly",
        label: "gpt-5 — Weekly",
        usedPercent: 55,
        resetsAtMs: 1787100000 * 1000,
        scope: "gpt-5",
      },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("skips a malformed additional_rate_limits entry without throwing", () => {
    const json = {
      additional_rate_limits: [null, "not-an-object", { limit_name: "gpt-5" }, 42],
    };

    expect(() => parseCodexUsage(json, FETCHED_AT_MS)).not.toThrow();
    expect(parseCodexUsage(json, FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a zero / \"0\" / \"0.00\" credits balance reads 100 on the usage endpoint body too; a positive balance reads 0", () => {
    for (const balance of [0, "0", "0.00"]) {
      const meters = parseCodexUsage({ credits: { has_credits: true, unlimited: false, balance } }, FETCHED_AT_MS);
      expect(meters).toHaveLength(1);
      expect(meters[0]).toMatchObject({ id: "credits", usedPercent: 100 });
    }
    for (const balance of [5, "12.50", "0.01"]) {
      expect(parseCodexUsage({ credits: { has_credits: true, unlimited: false, balance } }, FETCHED_AT_MS)[0]?.usedPercent).toBe(0);
    }
    // A blank or unparsable string is not a zero balance.
    for (const balance of ["", "n/a"]) {
      expect(parseCodexUsage({ credits: { has_credits: true, unlimited: false, balance } }, FETCHED_AT_MS)[0]?.usedPercent).toBe(0);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("does not add a credits meter when has_credits is false or unlimited is true", () => {
    const jsonNoCredits = { credits: { has_credits: false, unlimited: false, balance: 10 } };
    const jsonUnlimited = { credits: { has_credits: true, unlimited: true, balance: 10 } };

    expect(parseCodexUsage(jsonNoCredits, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage(jsonUnlimited, FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns [] for null, non-object, and empty-object input", () => {
    expect(parseCodexUsage(null, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage(undefined, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage({}, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage("garbage", FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage(42, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexUsage([1, 2, 3], FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("never throws on deeply malformed shapes", () => {
    const garbageShapes: unknown[] = [
      { rate_limit: "not-an-object" },
      { rate_limit: { primary_window: "nope" } },
      { rate_limit: { primary_window: { used_percent: "12" } } },
      { rate_limit: { primary_window: { used_percent: Number.NaN } } },
      { credits: "not-an-object" },
      { additional_rate_limits: "not-an-array" },
    ];
    for (const shape of garbageShapes) {
      expect(() => parseCodexUsage(shape, FETCHED_AT_MS)).not.toThrow();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseCodexSessionRateLimits", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("maps a session-JSONL rate_limits blob to a weekly meter using resets_in_seconds", () => {
    const rateLimits = {
      primary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 275281 },
      secondary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 275281 },
    };

    const meters = parseCodexSessionRateLimits(rateLimits, FETCHED_AT_MS);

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

    const meters = parseCodexSessionRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toHaveLength(1);
    expect(meters[0]?.resetsAtMs).toBe(1787024752 * 1000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("maps a 5h-window primary meter to the session id/label", () => {
    const rateLimits = {
      primary: { used_percent: 10, window_minutes: 300, resets_in_seconds: 1000 },
    };

    const meters = parseCodexSessionRateLimits(rateLimits, FETCHED_AT_MS);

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
    // which parseCodexSessionRateLimits maps back to the "primary"/"secondary" fallbackId.
    const rateLimits = {
      primary: { used_percent: 5, window_minutes: 0 },
      secondary: { used_percent: 8, window_minutes: 0 },
    };

    const meters = parseCodexSessionRateLimits(rateLimits, FETCHED_AT_MS);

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

    const meters = parseCodexSessionRateLimits(rateLimits, FETCHED_AT_MS);

    expect(meters).toHaveLength(2);
    expect(meters[1]).toEqual({ id: "credits", label: "Credits: 5", usedPercent: 0, resetsAtMs: null });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a zero credits balance (number or string) reads as used 100", () => {
    for (const balance of [0, "0", "0.00"]) {
      const meters = parseCodexSessionRateLimits(
        { primary: { used_percent: 6, window_minutes: 10080, resets_in_seconds: 100 }, credits: { has_credits: true, unlimited: false, balance } },
        FETCHED_AT_MS,
      );
      expect(meters[1]?.usedPercent).toBe(100);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns [] when rate_limits is null (exec-mode sessions per openai/codex#14728)", () => {
    expect(parseCodexSessionRateLimits(null, FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("returns [] for undefined, non-object, and empty-object input", () => {
    expect(parseCodexSessionRateLimits(undefined, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexSessionRateLimits({}, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexSessionRateLimits("garbage", FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexSessionRateLimits(42, FETCHED_AT_MS)).toEqual([]);
    expect(parseCodexSessionRateLimits([1, 2, 3], FETCHED_AT_MS)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("never throws on deeply malformed shapes", () => {
    const garbageShapes: unknown[] = [
      { primary: "not-an-object" },
      { primary: { used_percent: "6" } },
      { primary: { used_percent: Number.NaN } },
      { credits: "not-an-object" },
    ];
    for (const shape of garbageShapes) {
      expect(() => parseCodexSessionRateLimits(shape, FETCHED_AT_MS)).not.toThrow();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("codex account files — agent-writable CODEX_HOME", () => {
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
  const auth = JSON.stringify({ tokens: { access_token: "test-access", account_id: "acct-1" } });
  const tokenCount = (pct: number) =>
    JSON.stringify({
      type: "event_msg",
      payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 10080 } } },
    });
  function freshHome(): { home: string; codex: string } {
    const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-"));
    const codex = path.join(home, ".codex");
    mkdirSync(codex);
    return { home, codex };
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
    expect(codexHome({ ...alias(home), env: { CODEX_HOME: pinned } })).toBe(pinned);
    const prev = process.env.CODEX_HOME;
    const proc = mkdtempSync(path.join(tmpdir(), "agetor-codex-proc-"));
    process.env.CODEX_HOME = proc;
    try {
      expect(codexHome({ ...alias(home), home: null, env: {} })).toBe(proc);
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
      expect(codexHome({ ...alias(envHome), home: null, env: { HOME: envHome } })).toBe(path.join(envHome, ".codex"));
      // A blank CODEX_HOME in the env map is unset, so the home wins.
      const home = mkdtempSync(path.join(tmpdir(), "agetor-codex-blank-"));
      expect(codexHome({ ...alias(home), env: { CODEX_HOME: " " } })).toBe(path.join(home, ".codex"));
      // An inherited process CODEX_HOME reaches the spawn ahead of the HOME.
      const proc = mkdtempSync(path.join(tmpdir(), "agetor-codex-proc2-"));
      process.env.CODEX_HOME = proc;
      expect(codexHome({ ...alias(envHome), home: null, env: { HOME: envHome } })).toBe(proc);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("auth.json and the newest rollout read normally", () => {
    const { home, codex } = freshHome();
    writeFileSync(path.join(codex, "auth.json"), auth);
    writeRollout(path.join(codex, "sessions", "2026", "10", "27"), `${tokenCount(5)}\n${tokenCount(7)}\n`);
    expect(readCodexToken(alias(home))).toEqual({ accessToken: "test-access", accountId: "acct-1" });
    expect(readNewestCodexRateLimits(alias(home))?.rateLimits).toEqual({
      primary: { used_percent: 7, window_minutes: 10080 },
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP || process.platform !== "darwin")(
    "an auth.json swapped for a symlink is not read while disclaiming (but is with the switch off)",
    async () => {
      const { home, codex } = freshHome();
      const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-target-"));
      writeFileSync(path.join(elsewhere, "auth.json"), auth);
      symlinkSync(path.join(elsewhere, "auth.json"), path.join(codex, "auth.json"));
      expect(readCodexToken(alias(home)).accessToken).toBe("test-access");
      expect(await withDisclaimOn(() => readCodexToken(alias(home)))).toEqual({ accessToken: null, accountId: null });
    },
  );

  test.skipIf(AGETOR_WINDOWS_SKIP)("an auth.json that is a named pipe resolves at once to no token", () => {
    const { home, codex } = freshHome();
    expect(spawnSync("/usr/bin/mkfifo", [path.join(codex, "auth.json")]).status).toBe(0);
    const started = Date.now();
    expect(readCodexToken(alias(home))).toEqual({ accessToken: null, accountId: null });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a sessions folder swapped for a symlink is never listed", () => {
    const { home, codex } = freshHome();
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-target-"));
    writeRollout(path.join(elsewhere, "2026", "10", "27"), `${tokenCount(9)}\n`);
    symlinkSync(elsewhere, path.join(codex, "sessions"));
    expect(readNewestCodexRateLimits(alias(home))).toBeNull();
    // A real archived_sessions still answers.
    writeRollout(path.join(codex, "archived_sessions", "2026", "10", "26"), `${tokenCount(3)}\n`);
    expect(readNewestCodexRateLimits(alias(home))?.rateLimits).toEqual({
      primary: { used_percent: 3, window_minutes: 10080 },
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a rollout swapped for a symlink or a named pipe is not read", () => {
    const { home, codex } = freshHome();
    const dayDir = path.join(codex, "sessions", "2026", "10", "27");
    mkdirSync(dayDir, { recursive: true });
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-codex-usage-target-"));
    writeFileSync(path.join(elsewhere, "r.jsonl"), `${tokenCount(9)}\n`);
    symlinkSync(path.join(elsewhere, "r.jsonl"), path.join(dayDir, "rollout-linked.jsonl"));
    expect(readNewestCodexRateLimits(alias(home))).toBeNull();

    expect(spawnSync("/usr/bin/mkfifo", [path.join(dayDir, "rollout-fifo.jsonl")]).status).toBe(0);
    const started = Date.now();
    expect(readNewestCodexRateLimits(alias(home))).toBeNull();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the rollout's tail is scanned: the last rate_limits past the 8 MB mark is found", () => {
    const { home, codex } = freshHome();
    const filler = `${JSON.stringify({ type: "response_item", payload: { text: "x".repeat(1024) } })}\n`;
    const body = `${tokenCount(1)}\n${filler.repeat(9 * 1024)}${tokenCount(42)}\n`;
    writeRollout(path.join(codex, "sessions", "2026", "10", "27"), body);
    expect(readNewestCodexRateLimits(alias(home))?.rateLimits).toEqual({
      primary: { used_percent: 42, window_minutes: 10080 },
    });
  });
});
