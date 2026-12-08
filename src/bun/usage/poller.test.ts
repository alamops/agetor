// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, describe, beforeEach, afterEach, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppEvent, Harness, HarnessQuota } from "../../shared/types.ts";
import { HARNESS_QUOTA_STALE_MS } from "../../shared/harness-limits.ts";
import { USAGE_MIN_REFRESH_MS } from "../../shared/types.ts";

// Set AGETOR_DATA_DIR before any import that pulls in db.ts. ES imports
// hoist before top-level code, so we use dynamic `await import()` below
// instead of a top-level `import { db } from "../db.ts"` — mirrors
// src/bun/harnesses.test.ts's precedent.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-poller-"));
const { db, harnesses, harnessUsage } = await import("../db.ts");
const { subscribeAppEvents } = await import("../quit-guard.ts");
const { pollAllUsage, refreshOne, noteRateLimitEvent, USAGE_PROVIDERS, __setUsageProviderForTest } =
  await import("./poller.ts");
const { noteAntigravityTier, __testing: antigravityUsage } = await import("./antigravity-usage.ts");

function fakeQuota(overrides: Partial<HarnessQuota> = {}): HarnessQuota {
  return {
    harnessId: "claude-code",
    kind: "claude-code",
    planType: null,
    status: "ok",
    source: "sdk",
    fetchedAtMs: Date.now(),
    meters: [{ id: "five_hour", label: "5 hour", usedPercent: 50, resetsAtMs: null }],
    reason: null,
    ...overrides,
  };
}

// Track every unsubscribe fn registered by a test so a forgotten one can't
// leak a listener into a sibling test in this same file (quit-guard's
// `listeners` set is module-level and process-global under `bun test`).
let activeUnsubs: Array<() => void> = [];
function trackSubscribe(fn: (e: AppEvent) => void): () => void {
  const unsub = subscribeAppEvents(fn);
  activeUnsubs.push(unsub);
  return unsub;
}

if (!AGETOR_WINDOWS_SKIP) beforeEach(() => {
  // Baseline: only claude-code enabled, so `pollAllUsage` never has a
  // reason to touch a REAL provider for codex (enabled by default) —
  // per-test fake providers only ever cover claude-code/gemini here.
  db.run(`UPDATE harnesses SET enabled = 1 WHERE id = 'claude-code'`);
  db.run(`UPDATE harnesses SET enabled = 0 WHERE id IN ('codex', 'cursor', 'gemini', 'antigravity')`);
  db.run(`DELETE FROM harnesses WHERE is_builtin = 0`);
  db.run(`DELETE FROM harness_usage`);
  // claude-code is enabled for every test, so a `pollAllUsage` sweep would
  // otherwise run the REAL provider (a host child asking the developer's own
  // `claude`). Tests that care install their own fake over this.
  __setUsageProviderForTest("claude-code", async () => fakeQuota());
});

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  __setUsageProviderForTest("claude-code", null);
  __setUsageProviderForTest("codex", null);
  __setUsageProviderForTest("gemini", null);
  __setUsageProviderForTest("antigravity", null);
  antigravityUsage.reset();
  for (const unsub of activeUnsubs) unsub();
  activeUnsubs = [];
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  // Belt-and-braces: restore the default-enabled baseline in case a later
  // file in the same `bun test` process reads this module's db instance
  // (shouldn't happen given the mkdtemp isolation, but costs nothing).
  db.run(`UPDATE harnesses SET enabled = 1 WHERE id IN ('claude-code', 'codex')`);
  db.run(`UPDATE harnesses SET enabled = 0 WHERE id IN ('cursor', 'gemini', 'antigravity')`);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("pollAllUsage fans out to the fake provider, upserts, and broadcasts", async () => {
  let calls = 0;
  const quota = fakeQuota({ fetchedAtMs: Date.now() });
  __setUsageProviderForTest("claude-code", async (_h: Harness) => {
    calls++;
    return quota;
  });

  const events: AppEvent[] = [];
  trackSubscribe((e) => events.push(e));

  await pollAllUsage();

  expect(calls).toBe(1);
  expect(harnessUsage.get("claude-code")).toEqual(quota);

  const usageEvents = events.filter(
    (e): e is Extract<AppEvent, { type: "harness_usage" }> => e.type === "harness_usage",
  );
  expect(usageEvents.length).toBeGreaterThanOrEqual(1);
  expect(usageEvents.some((e) => e.quota.harnessId === "claude-code")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshOne respects the freshness floor and bypasses it on force", async () => {
  const cached = fakeQuota({ fetchedAtMs: Date.now(), meters: [{ id: "five_hour", label: "5 hour", usedPercent: 10, resetsAtMs: null }] });
  harnessUsage.upsert(cached);

  let calls = 0;
  const fresh = fakeQuota({ fetchedAtMs: Date.now(), meters: [{ id: "five_hour", label: "5 hour", usedPercent: 90, resetsAtMs: null }] });
  __setUsageProviderForTest("claude-code", async (_h: Harness) => {
    calls++;
    return fresh;
  });

  // Non-force: cached snapshot is still fresh (< USAGE_MIN_REFRESH_MS old) →
  // provider must not be called, and the cached snapshot comes back as-is.
  const result1 = await refreshOne("claude-code");
  expect(calls).toBe(0);
  expect(result1).toEqual(cached);

  // Force: bypasses the freshness floor, hits the provider, replaces the
  // stored snapshot.
  const result2 = await refreshOne("claude-code", { force: true });
  expect(calls).toBe(1);
  expect(result2).toEqual(fresh);
  expect(harnessUsage.get("claude-code")).toEqual(fresh);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshOne returns null and stores nothing for a kind with no registered provider", async () => {
  // gemini has no entry in USAGE_PROVIDERS and no override installed here —
  // enable the harness so the null comes specifically from "no provider",
  // not from "harness disabled".
  harnesses.setEnabled("gemini", true);

  const result = await refreshOne("gemini");

  expect(result).toBeNull();
  expect(harnessUsage.get("gemini")).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("pollAllUsage no-ops on an overlapping call while a sweep is in flight", async () => {
  let calls = 0;
  let resolveDeferred!: (q: HarnessQuota) => void;
  const deferred = new Promise<HarnessQuota>((resolve) => {
    resolveDeferred = resolve;
  });
  __setUsageProviderForTest("claude-code", async (_h: Harness) => {
    calls++;
    return deferred;
  });

  // Fire both sweeps without awaiting the first. `pollAllUsage` flips its
  // module-level `pollInFlight` guard synchronously (before its first
  // `await`), so the second call's guard check observes it already set and
  // returns immediately without touching the provider.
  const p1 = pollAllUsage();
  const p2 = pollAllUsage();

  resolveDeferred(fakeQuota({ fetchedAtMs: Date.now() }));
  await Promise.all([p1, p2]);

  expect(calls).toBe(1);
});

// Cursor has no usage meter any more (it read a browser cookie): no provider, no row, no Refresh. A leftover
// Cursor harness is a harness like gemini for this module, and its tasks are unaffected.
test.skipIf(AGETOR_WINDOWS_SKIP)("cursor has no usage provider: refreshOne answers null, forced or not, and nothing is stored", async () => {
  harnesses.setEnabled("cursor", true);
  expect(Object.keys(USAGE_PROVIDERS).sort()).toEqual(["antigravity", "claude-code", "codex"]);

  expect(await refreshOne("cursor")).toBeNull();
  expect(await refreshOne("cursor", { force: true })).toBeNull();
  expect(harnessUsage.get("cursor")).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("pollAllUsage skips an enabled cursor harness (and a second cursor account) without storing a row", async () => {
  harnesses.setEnabled("cursor", true);
  harnesses.insert({ id: "secondary-cursor", kind: "cursor", label: "Cursor (secondary)" });
  harnesses.setEnabled("secondary-cursor", true);
  const seen: string[] = [];
  __setUsageProviderForTest("claude-code", async (h: Harness) => {
    seen.push(h.id);
    return fakeQuota();
  });

  await pollAllUsage();

  expect(seen).toEqual(["claude-code"]);
  expect(harnessUsage.get("cursor")).toBeNull();
  expect(harnessUsage.get("secondary-cursor")).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a provider that throws is stored as an error snapshot, not propagated", async () => {
  __setUsageProviderForTest("claude-code", async () => {
    throw new Error("provider regressed");
  });

  const quota = await refreshOne("claude-code", { force: true });

  expect(quota).toMatchObject({ status: "error", reason: "provider regressed", meters: [] });
  expect(harnessUsage.get("claude-code")?.status).toBe("error");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a provider is called with the harness alone: nothing asks it to read another app", async () => {
  let args: unknown[] = [];
  __setUsageProviderForTest("claude-code", async (...a: unknown[]) => {
    args = a;
    return fakeQuota();
  });
  await refreshOne("claude-code", { force: true });
  expect(args).toHaveLength(1);
});

// A Claude `rate_limit_event` seen during a turn moves the meters without another read (T42 calls this).
describe("noteRateLimitEvent", () => {
  const event = (info: Record<string, unknown>) => ({ type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" });

  test.skipIf(AGETOR_WINDOWS_SKIP)("starts a snapshot when none is fresh, saves it, and broadcasts it", async () => {
    const events: AppEvent[] = [];
    trackSubscribe((e) => events.push(e));
    const now = Date.now();

    const quota = await noteRateLimitEvent("claude-code", event({ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9, resetsAt: Math.floor(now / 1000) + 3600 }), now);

    expect(quota).toMatchObject({ harnessId: "claude-code", status: "ok", source: "sdk", fetchedAtMs: now, planType: null });
    expect(quota?.meters).toEqual([{ id: "five_hour", label: "Session (5h)", usedPercent: 90, resetsAtMs: Math.floor(now / 1000) * 1000 + 3_600_000 }]);
    expect(harnessUsage.get("claude-code")).toEqual(quota);
    expect(events.some((e) => e.type === "harness_usage" && e.quota.harnessId === "claude-code")).toBe(true);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("replaces its own window in a fresh snapshot and keeps the others and the plan", async () => {
    const now = Date.now();
    harnessUsage.upsert(
      fakeQuota({
        planType: "max",
        fetchedAtMs: now - 60_000,
        meters: [
          { id: "five_hour", label: "Session (5h)", usedPercent: 10, resetsAtMs: null },
          { id: "seven_day", label: "Weekly", usedPercent: 51, resetsAtMs: null },
        ],
      }),
    );

    const quota = await noteRateLimitEvent("claude-code", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }), now);

    expect(quota?.planType).toBe("max");
    expect(quota?.meters.map((m) => [m.id, m.usedPercent]).sort()).toEqual([["five_hour", 40], ["seven_day", 51]]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stale snapshot is not vouched for by the newer event: it starts over", async () => {
    const now = Date.now();
    harnessUsage.upsert(
      fakeQuota({ planType: "max", fetchedAtMs: now - HARNESS_QUOTA_STALE_MS - 1000, meters: [{ id: "seven_day", label: "Weekly", usedPercent: 51, resetsAtMs: null }] }),
    );

    const quota = await noteRateLimitEvent("claude-code", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }), now);

    expect(quota?.meters.map((m) => m.id)).toEqual(["five_hour"]);
    expect(quota?.planType).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an event-sourced snapshot is partial: refreshOne still runs the full read inside the floor, then the floor holds", async () => {
    const now = Date.now();
    const partial = await noteRateLimitEvent("claude-code", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }), now);
    expect(partial?.meters.map((m) => m.id)).toEqual(["five_hour"]);

    let calls = 0;
    const full = fakeQuota({
      fetchedAtMs: now + 5,
      meters: [
        { id: "five_hour", label: "Session (5h)", usedPercent: 41, resetsAtMs: null },
        { id: "seven_day", label: "Weekly", usedPercent: 51, resetsAtMs: null },
      ],
    });
    __setUsageProviderForTest("claude-code", async () => {
      calls++;
      return full;
    });

    // Non-forced and well inside USAGE_MIN_REFRESH_MS of the event's stamp: the one-meter snapshot must not satisfy it.
    expect(await refreshOne("claude-code")).toEqual(full);
    expect(calls).toBe(1);
    expect(harnessUsage.get("claude-code")).toEqual(full);

    // The full read is complete, so the floor applies to it as before.
    expect(await refreshOne("claude-code")).toEqual(full);
    expect(calls).toBe(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("anything else changes nothing: a non-event, an unknown harness, a non-Claude harness", async () => {
    expect(await noteRateLimitEvent("claude-code", { type: "assistant" })).toBeNull();
    expect(await noteRateLimitEvent("no-such-harness", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }))).toBeNull();
    harnesses.setEnabled("antigravity", true);
    expect(await noteRateLimitEvent("antigravity", event({ status: "allowed", rateLimitType: "five_hour", utilization: 0.4 }))).toBeNull();
    expect(harnessUsage.get("claude-code")).toBeNull();
    expect(harnessUsage.get("antigravity")).toBeNull();
  });
});

// Antigravity is read only on demand (`USAGE_ON_DEMAND_KINDS`): each read
// spawns `agy usage`, so the 10-minute sweep must never start one.
test.skipIf(AGETOR_WINDOWS_SKIP)("pollAllUsage never calls an on-demand provider; refreshOne does, behind the same floor", async () => {
  harnesses.setEnabled("antigravity", true);
  let agyCalls = 0;
  let claudeCalls = 0;
  __setUsageProviderForTest("antigravity", async (h: Harness) => {
    agyCalls++;
    return fakeQuota({ harnessId: h.id, kind: "antigravity" });
  });
  __setUsageProviderForTest("claude-code", async () => {
    claudeCalls++;
    return fakeQuota();
  });

  // No snapshot stored yet, so only the skip keeps the sweep away.
  await pollAllUsage();
  expect(claudeCalls).toBe(1);
  expect(agyCalls).toBe(0);
  expect(harnessUsage.get("antigravity")).toBeNull();

  // A turn's settle or the panel opening: not forced.
  await refreshOne("antigravity", { force: false });
  expect(agyCalls).toBe(1);
  await refreshOne("antigravity", { force: false });
  expect(agyCalls).toBe(1);
  // The Refresh button.
  await refreshOne("antigravity", { force: true });
  expect(agyCalls).toBe(2);

  // A stale snapshot does not make the sweep read it either.
  harnessUsage.upsert({ ...harnessUsage.get("antigravity")!, fetchedAtMs: Date.now() - USAGE_MIN_REFRESH_MS - 1000 });
  await pollAllUsage();
  expect(agyCalls).toBe(2);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshOne reads an antigravity harness through `agy usage --json`, with the plan its session reported", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-poller-agy-"));
  const log = path.join(dir, "calls");
  const bin = path.join(dir, "agy");
  const reply = {
    status: "SUCCESS",
    command: { data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }] }] } },
  };
  writeFileSync(path.join(dir, "reply.json"), JSON.stringify(reply));
  writeFileSync(
    bin,
    `#!/bin/sh\necho "$*" >> '${log}'\nif [ "$1" = "--version" ]; then echo 1.5.22; exit 0; fi\ncat '${dir}/reply.json'\n`,
    { mode: 0o755 },
  );
  harnesses.insert({ id: "stub-agy", kind: "antigravity", label: "stub agy", bin });
  harnesses.setEnabled("stub-agy", true);
  const events: AppEvent[] = [];
  trackSubscribe((e) => events.push(e));

  await pollAllUsage();
  expect(existsSync(log)).toBe(false);

  noteAntigravityTier("stub-agy", "Google AI Pro");
  const quota = await refreshOne("stub-agy");

  expect(readFileSync(log, "utf8")).toBe("--version\nusage --json\n");
  expect(quota).toMatchObject({
    status: "ok",
    planType: "Google AI Pro",
    meters: [{ id: "gemini-5h", label: "Session (5h)", scope: "Gemini Models", usedPercent: 10, resetsAtMs: null }],
  });
  expect(harnessUsage.get("stub-agy")).toEqual(quota);
  expect(events.some((e) => e.type === "harness_usage" && e.quota.harnessId === "stub-agy")).toBe(true);
});
