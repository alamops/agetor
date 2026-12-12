// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { parseClaudeUsage, usageFromRateLimitEvent } from "./claude-meters.ts";

// `parseClaudeUsage` is pure (no I/O, no network): these tests are hermetic and use only inline, synthetic
// fixtures. Scalar `utilization` is a 0..100 percentage (seen live as 51 for 51 %).
function parse(json: unknown) {
  return parseClaudeUsage(json);
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseClaudeUsage — scalar shape", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("maps all five scalar fields with correct percent, resetsAtMs, and scope", () => {
    const json = {
      five_hour: { utilization: 28, resets_at: "2026-08-12T17:00:00Z" },
      seven_day: { utilization: 55, resets_at: "2026-08-15T00:00:00Z" },
      seven_day_opus: { utilization: 10, resets_at: "2026-08-15T00:00:00Z" },
      seven_day_sonnet: { utilization: 20, resets_at: "2026-08-15T00:00:00Z" },
      seven_day_routines: { utilization: 5, resets_at: "2026-08-13T00:00:00Z" },
    };

    const meters = parse(json);
    expect(meters).toHaveLength(5);

    const byId = new Map(meters.map((m) => [m.id, m]));

    const fiveHour = byId.get("five_hour");
    expect(fiveHour).toBeDefined();
    expect(fiveHour?.usedPercent).toBe(28);
    expect(fiveHour?.resetsAtMs).toBe(Date.parse("2026-08-12T17:00:00Z"));
    expect(fiveHour?.scope).toBeUndefined();

    const sevenDay = byId.get("seven_day");
    expect(sevenDay?.usedPercent).toBe(55);
    expect(sevenDay?.resetsAtMs).toBe(Date.parse("2026-08-15T00:00:00Z"));

    const opus = byId.get("seven_day_opus");
    expect(opus?.usedPercent).toBe(10);
    expect(opus?.scope).toBe("Opus");

    const sonnet = byId.get("seven_day_sonnet");
    expect(sonnet?.usedPercent).toBe(20);
    expect(sonnet?.scope).toBe("Sonnet");

    const routines = byId.get("seven_day_routines");
    expect(routines?.usedPercent).toBe(5);
    expect(routines?.scope).toBeUndefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("rounds utilization to a whole percent", () => {
    const meters = parse({ five_hour: { utilization: 28.4, resets_at: "2026-08-12T17:00:00Z" } });
    expect(meters).toHaveLength(1);
    expect(meters[0]?.usedPercent).toBe(28); // Math.round(28.4)
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseClaudeUsage — extra_usage", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("is_enabled:true produces a credit/extra meter", () => {
    const meters = parse({
      extra_usage: { is_enabled: true, utilization: 42, resets_at: "2026-09-01T00:00:00Z" },
    });
    expect(meters).toHaveLength(1);
    expect(meters[0]).toMatchObject({
      id: "extra_usage",
      label: "Extra usage",
      usedPercent: 42,
      resetsAtMs: Date.parse("2026-09-01T00:00:00Z"),
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("is_enabled:false produces no meter", () => {
    const meters = parse({
      extra_usage: { is_enabled: false, utilization: 90, resets_at: "2026-09-01T00:00:00Z" },
    });
    expect(meters).toHaveLength(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("extra_usage combines alongside scalar meters", () => {
    const meters = parse({
      five_hour: { utilization: 28, resets_at: "2026-08-12T17:00:00Z" },
      extra_usage: { is_enabled: true, utilization: 10, resets_at: "2026-09-01T00:00:00Z" },
    });
    expect(meters).toHaveLength(2);
    expect(meters.map((m) => m.id).sort()).toEqual(["extra_usage", "five_hour"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseClaudeUsage — limits[] shape supersedes scalar fields", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("limits[] alone maps to meters with derived id/label/scope", () => {
    const meters = parse({
      limits: [
        {
          kind: "weekly_scoped",
          group: "weekly",
          percent: 33,
          resets_at: "2026-08-15T00:00:00Z",
          scope: { model: { id: "fable-1", display_name: "Fable" } },
        },
      ],
    });
    expect(meters).toHaveLength(1);
    expect(meters[0]).toMatchObject({
      id: "weekly_scoped",
      // Pretty label for known limit kinds (verified live 2026-08): the raw
      // "weekly_scoped" machine name renders as "Weekly (<model>)".
      label: "Weekly (Fable)",
      usedPercent: 33,
      resetsAtMs: Date.parse("2026-08-15T00:00:00Z"),
      scope: "Fable",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a limits[] entry whose kind matches a known scalar id reuses its label", () => {
    const meters = parse({
      limits: [{ kind: "seven_day_opus", group: "weekly", percent: 12, resets_at: "2026-08-15T00:00:00Z" }],
    });
    expect(meters).toHaveLength(1);
    expect(meters[0]).toMatchObject({ id: "seven_day_opus", label: "Weekly Opus", usedPercent: 12 });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("when both scalar fields and a non-empty limits[] are present, only limits[]-derived meters are used (plus extra_usage)", () => {
    const json = {
      // Scalar fields — must be entirely ignored once limits[] is non-empty.
      five_hour: { utilization: 28, resets_at: "2026-08-12T17:00:00Z" },
      seven_day: { utilization: 55, resets_at: "2026-08-15T00:00:00Z" },
      seven_day_opus: { utilization: 10, resets_at: "2026-08-15T00:00:00Z" },
      limits: [
        {
          kind: "weekly_scoped",
          group: "weekly",
          percent: 33,
          resets_at: "2026-08-15T00:00:00Z",
          scope: { model: { id: "fable-1", display_name: "Fable" } },
        },
      ],
      extra_usage: { is_enabled: true, utilization: 10, resets_at: "2026-09-01T00:00:00Z" },
    };

    const meters = parse(json);
    const ids = meters.map((m) => m.id).sort();

    // Scalar-only ids must be entirely absent.
    expect(ids).not.toContain("five_hour");
    expect(ids).not.toContain("seven_day");
    expect(ids).not.toContain("seven_day_opus");

    // Only the limits[]-derived meter plus extra_usage survive.
    expect(ids).toEqual(["extra_usage", "weekly_scoped"]);
    expect(meters).toHaveLength(2);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an empty limits[] array falls back to the scalar fields", () => {
    const meters = parse({
      limits: [],
      five_hour: { utilization: 28, resets_at: "2026-08-12T17:00:00Z" },
    });
    expect(meters).toHaveLength(1);
    expect(meters[0]?.id).toBe("five_hour");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a limits[] entry with no kind/group falls back to a positional id", () => {
    const meters = parse({ limits: [{ percent: 50, resets_at: "2026-08-15T00:00:00Z" }] });
    expect(meters).toHaveLength(1);
    expect(meters[0]?.id).toBe("limit_0");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("parseClaudeUsage — defensive handling", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("null input returns []", () => {
    expect(parse(null)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("undefined input returns []", () => {
    expect(parse(undefined)).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("empty object returns []", () => {
    expect(parse({})).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a non-object top-level value (string/number/array) returns []", () => {
    expect(parse("not json")).toEqual([]);
    expect(parse(42)).toEqual([]);
    expect(parse([1, 2, 3])).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a field with a non-number utilization is skipped, not thrown", () => {
    expect(() => parse({ five_hour: { utilization: "high", resets_at: "2026-08-12T17:00:00Z" } })).not.toThrow();
    const meters = parse({ five_hour: { utilization: "high", resets_at: "2026-08-12T17:00:00Z" } });
    expect(meters).toEqual([]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a mix of one valid and one malformed scalar field keeps only the valid one", () => {
    const meters = parse({
      five_hour: { utilization: 50, resets_at: "2026-08-12T17:00:00Z" },
      seven_day: { utilization: "bad" },
    });
    expect(meters).toHaveLength(1);
    expect(meters[0]?.id).toBe("five_hour");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a missing/malformed resets_at yields resetsAtMs: null without throwing", () => {
    const meters = parse({ five_hour: { utilization: 50, resets_at: "not-a-date" } });
    expect(meters).toHaveLength(1);
    expect(meters[0]?.resetsAtMs).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a malformed limits[] entry (non-object) is skipped, not thrown", () => {
    expect(() => parse({ limits: [null, "oops", 42, { percent: 10, resets_at: "2026-08-15T00:00:00Z" }] })).not.toThrow();
    const meters = parse({ limits: [null, "oops", 42, { percent: 10, resets_at: "2026-08-15T00:00:00Z" }] });
    expect(meters).toHaveLength(1);
  });
});


describe.skipIf(AGETOR_WINDOWS_SKIP)("parseClaudeUsage — the shape seen live (claude 2.1.339)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a 51 % scalar window is 51, not a clamped 100 (utilization is a percentage, not a fraction)", () => {
    const meters = parse({ five_hour: null, seven_day: { utilization: 51, utilization_precise: 50.5, resets_at: "2026-12-12T12:00:00.338847+00:00" } });
    expect(meters).toEqual([{ id: "seven_day", label: "Weekly", usedPercent: 51, resetsAtMs: Date.parse("2026-12-12T12:00:00.338847+00:00") }]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a value past 100 is clamped, a negative one is 0", () => {
    expect(parse({ five_hour: { utilization: 140 } })[0]?.usedPercent).toBe(100);
    expect(parse({ five_hour: { utilization: -3 } })[0]?.usedPercent).toBe(0);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("usageFromRateLimitEvent", () => {
  const event = (info: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a five-hour warning becomes the Session meter, with epoch-second resets converted", () => {
    const update = usageFromRateLimitEvent(event({ status: "allowed_warning", resetsAt: 1_796_749_200, rateLimitType: "five_hour", utilization: 0.9 }));
    expect(update).toEqual({
      meter: { id: "five_hour", label: "Session (5h)", usedPercent: 90, resetsAtMs: 1_796_749_200_000 },
      status: "allowed_warning",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the weekly and per-model windows map to the ids the failover reads", () => {
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "seven_day", utilization: 0.51 }))?.meter).toMatchObject({ id: "seven_day", label: "Weekly", usedPercent: 51 });
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.2 }))?.meter).toMatchObject({ id: "seven_day_opus", scope: "Opus" });
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "overage", utilization: 0.4 }))?.meter).toMatchObject({ id: "extra_usage", label: "Extra usage" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a rejected event with no number still means the window is full", () => {
    expect(usageFromRateLimitEvent(event({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1_796_749_200 }))?.meter.usedPercent).toBe(100);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Q9: utilization is always a fraction: 0.01 is 1 %, and a value past 1 is a full window, never a percentage", () => {
    const used = (utilization: number) => usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "five_hour", utilization }))?.meter.usedPercent;
    expect(used(0.01)).toBe(1);
    expect(used(1)).toBe(100);
    expect(used(1.2)).toBe(100); // 120 % of the cap, not 1.2 %
    expect(used(1.05)).toBe(100);
    expect(used(0)).toBe(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the bare rate_limit_info is accepted", () => {
    expect(usageFromRateLimitEvent({ status: "allowed", rateLimitType: "five_hour", utilization: 0.37 })?.meter.usedPercent).toBe(37);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("anything that is not a usable rate-limit event is null", () => {
    expect(usageFromRateLimitEvent(null)).toBeNull();
    expect(usageFromRateLimitEvent({ type: "assistant", message: {} })).toBeNull();
    expect(usageFromRateLimitEvent(event({ status: "weird", rateLimitType: "five_hour", utilization: 0.1 }))).toBeNull();
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "seven_day_overage_included", utilization: 0.1 }))).toBeNull();
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "five_hour" }))).toBeNull();
    expect(usageFromRateLimitEvent(event({ status: "allowed", rateLimitType: "five_hour", utilization: "high" }))).toBeNull();
  });
});
