// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AppEvent, HarnessStatus } from "../shared/types.ts";
import { plantFakeCodexAppServer } from "./test-codex-app-server.ts";

// Top-level, before any db.ts-touching import: model-discovery.ts imports
// db.ts (unlike agent-discovery.ts, which is a deliberate leaf) so this file
// follows the fx-permissions-endpoint.test.ts / backlog.test.ts convention —
// set AGETOR_DATA_DIR as a plain statement here (import declarations are
// hoisted above it, so a static top-level `import "./db.ts"` would race this
// assignment), then load every db.ts-touching module dynamically inside
// beforeAll once the env var is guaranteed to be in place.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-"));

let harnesses: typeof import("./db.ts").harnesses;
let preferences: typeof import("./db.ts").preferences;
let subscribeAppEvents: typeof import("./quit-guard.ts").subscribeAppEvents;
let discovery: typeof import("./agent-discovery.ts");
let scheduler: typeof import("./model-discovery.ts");

// Every full sweep also runs the kind-level `discoverOpencode()`; point it at
// a binary that doesn't exist so a sweep here never spawns a real `opencode`.
// The opencode tests below give each harness row its own stub `bin`.
let prevOpencodeBin: string | undefined;
// A full sweep also runs the claude `initialize` probe against the built-in
// claude harness; point it at a missing binary so a sweep never spawns a real
// `claude` (the claude tests below plant their own stub per test).
let prevClaudeBin: string | undefined;

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  // `bun test` shares one process: leave no discovered catalog (or settle
  // hook) behind for a later file's pre-flight.
  scheduler.__testing.resetForTests();
  discovery.__testing.resetForTests();
  if (prevOpencodeBin === undefined) delete process.env.AGETOR_OPENCODE_BIN;
  else process.env.AGETOR_OPENCODE_BIN = prevOpencodeBin;
  if (prevClaudeBin === undefined) delete process.env.AGETOR_CLAUDE_BIN;
  else process.env.AGETOR_CLAUDE_BIN = prevClaudeBin;
});

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  prevOpencodeBin = process.env.AGETOR_OPENCODE_BIN;
  process.env.AGETOR_OPENCODE_BIN = "/nonexistent/agetor-test-opencode";
  prevClaudeBin = process.env.AGETOR_CLAUDE_BIN;
  process.env.AGETOR_CLAUDE_BIN = "/nonexistent/agetor-test-claude";
  ({ harnesses, preferences } = await import("./db.ts"));
  ({ subscribeAppEvents } = await import("./quit-guard.ts"));
  discovery = await import("./agent-discovery.ts");
  scheduler = await import("./model-discovery.ts");
});

function resetAll(): void {
  scheduler.__testing.resetForTests();
  discovery.__testing.resetForTests();
}

/** Harness ids created by a test, torn down in `afterEach` so leftover
 *  enabled aliases from one test can't skew a later test's "one key per
 *  enabled harness" / broadcast assertions (all tests share one on-disk DB
 *  for the whole file, per the mkdtemp-once convention above). */
const createdHarnessIds: string[] = [];

function insertFxHarness(overrides: { id: string; home?: string | null }): ReturnType<typeof import("./db.ts").harnesses.insert> {
  const created = harnesses.insert({
    id: overrides.id,
    kind: "fx",
    label: overrides.id,
    home: overrides.home ?? null,
    bin: null,
    env: {},
  });
  createdHarnessIds.push(created.id);
  return created;
}

/** Same idea as `insertFxHarness`, for an *additional* codex harness row —
 *  codex joined the fx per-harness discovery path (see `HarnessTarget` /
 *  `refreshHarnessTarget` in agent-discovery.ts), so a second codex harness
 *  with its own `home` (-> `HOME`+`CODEX_HOME` via `harnessEnv`) and/or its
 *  own `bin` gets its own account-scoped catalog exactly like an
 *  additional-account fx harness does. Unlike `insertFxHarness`, `bin` is
 *  accepted here — codex tests distinguish harnesses by pointing each at a
 *  different fake `codex app-server` stub binary (`plantFakeCodexAppServer`),
 *  not by a HOME-branching script the way the fx helpers above do. */
function insertCodexHarness(overrides: { id: string; home?: string | null; bin?: string | null }): ReturnType<typeof import("./db.ts").harnesses.insert> {
  const created = harnesses.insert({
    id: overrides.id,
    kind: "codex",
    label: overrides.id,
    home: overrides.home ?? null,
    bin: overrides.bin ?? null,
    env: {},
  });
  createdHarnessIds.push(created.id);
  return created;
}

if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  for (const id of createdHarnessIds.splice(0)) {
    try {
      harnesses.delete(id);
    } catch {
      /* best effort */
    }
  }
});

/* ── fx stub-binary helpers (local copies of agent-discovery.test.ts's —
 * that file is off-limits here, owned by a sibling wave-1 task) ────────── */

function plantFakeFxModelsBin(script: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-fxbin-"));
  const bin = path.join(dir, "fx");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return bin;
}

function plantHomeBranchingFxBin(homeForA: string): string {
  return plantFakeFxModelsBin(
    [
      `if [ "$1" = "models" ] && [ "$2" = "--json" ]; then`,
      `  if [ "$HOME" = "${homeForA}" ]; then echo '{"ids":["a/one"]}'; else echo '{"ids":["b/two"]}'; fi`,
      `  exit 0`,
      `fi`,
      `exit 1`,
    ].join("\n"),
  );
}

async function withFxBin(bin: string, run: () => Promise<void>): Promise<void> {
  const prev = process.env.AGETOR_FX_BIN;
  process.env.AGETOR_FX_BIN = bin;
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env.AGETOR_FX_BIN;
    else process.env.AGETOR_FX_BIN = prev;
  }
}

/** Same idea as `withFxBin`, for probing the real (kind-shared, non-fx)
 *  "codex" built-in harness row — used to distinguish a kind-targeted
 *  refresh (`refreshKindModels`) from a true no-op or a full sweep, since
 *  codex's discoverer (unlike claude-code's, which is always []) actually
 *  respects a stub binary's output. */
async function withCodexBin(bin: string, run: () => Promise<void>): Promise<void> {
  const prev = process.env.AGETOR_CODEX_BIN;
  process.env.AGETOR_CODEX_BIN = bin;
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env.AGETOR_CODEX_BIN;
    else process.env.AGETOR_CODEX_BIN = prev;
  }
}

function makeStatus(harnessId: string, overrides: Partial<HarnessStatus> = {}): HarnessStatus {
  return {
    harnessId,
    kind: "fx",
    bin: "fx",
    available: true,
    path: "/usr/local/bin/fx",
    version: "0.0.6",
    reason: null,
    installHint: null,
    account: null,
    usage: null,
    loggedIn: true,
    authHelp: null,
    ...overrides,
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ── transition detector (noteHarnessStatuses) ───────────────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: first sighting of a harness is recorded but schedules no refresh (boot already discovered it)", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("first-sight")]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: an unchanged status on a second sighting schedules no refresh", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("steady")]);
  await scheduler.noteHarnessStatuses([makeStatus("steady")]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: loggedIn false -> true schedules a debounced refresh", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("login-flip", { loggedIn: false })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  await scheduler.noteHarnessStatuses([makeStatus("login-flip", { loggedIn: true })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: available false -> true schedules a debounced refresh", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("avail-flip", { available: false, path: null, version: null, loggedIn: null })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  await scheduler.noteHarnessStatuses([makeStatus("avail-flip", { available: true })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: a --version probe that times out (version null on an available CLI) is no transition; a real version change still is", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("version-flap", { version: "0.0.6" })]);
  // Under load `--version` times out: same CLI, no version this poll.
  await scheduler.noteHarnessStatuses([makeStatus("version-flap", { version: null })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  await scheduler.noteHarnessStatuses([makeStatus("version-flap", { version: "0.0.6" })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  await scheduler.noteHarnessStatuses([makeStatus("version-flap", { version: null })]);
  await scheduler.noteHarnessStatuses([makeStatus("version-flap", { version: "0.0.7" })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: a path change (binary swap) schedules a debounced refresh", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("path-flip", { path: "/opt/homebrew/bin/fx" })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  await scheduler.noteHarnessStatuses([makeStatus("path-flip", { path: "/usr/local/bin/fx-v2" })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: rapid repeated transitions for the same harness collapse into one pending refresh (debounced, not queued)", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("flappy", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("flappy", { available: true })]);
  await scheduler.noteHarnessStatuses([makeStatus("flappy", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("flappy", { available: true })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: two different harnesses transitioning at once each get their own pending refresh", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("multi-a", { available: false }), makeStatus("multi-b", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("multi-a", { available: true }), makeStatus("multi-b", { available: true })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(2);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: a scheduled refresh actually fires after the debounce window and updates that harness's discovered catalog", async () => {
  resetAll();
  const homeA = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-home-a-"));
  await withFxBin(plantHomeBranchingFxBin(homeA), async () => {
    const created = insertFxHarness({ id: "fx-transition-live", home: homeA });
    await scheduler.noteHarnessStatuses([makeStatus(created.id)]);
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([]);
    await scheduler.noteHarnessStatuses([makeStatus(created.id, { loggedIn: false })]);
    expect(scheduler.__testing.pendingRefreshCount()).toBe(1);

    // pendingRefreshCount() drops to 0 the instant the 500ms debounce timer
    // fires (it reflects *scheduled* refreshes, not in-flight ones) — the
    // triggered probe (a real Bun.spawn + stdout read, even against a
    // trivial local script) then takes its own ~0.3-0.8s round trip on this
    // machine, so poll rather than sleep a single fixed window to avoid
    // flaking on a slower CI box.
    const deadline = Date.now() + 5_000;
    while (discovery.getHarnessDiscoveredModels(created.id).length === 0 && Date.now() < deadline) {
      await wait(50);
    }

    expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "a/one" }]);
  });
});

/* ── startPeriodicDiscovery ───────────────────────────────────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("startPeriodicDiscovery: idempotent (a second call returns the existing timer, not a new one) and unref'd", () => {
  scheduler.stopPeriodicDiscovery();
  const first = scheduler.startPeriodicDiscovery(60_000);
  const second = scheduler.startPeriodicDiscovery(60_000);
  expect(second).toBe(first);
  expect((first as unknown as { hasRef: () => boolean }).hasRef()).toBe(false);
  scheduler.stopPeriodicDiscovery();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("stopPeriodicDiscovery: a subsequent startPeriodicDiscovery call creates a fresh timer", () => {
  scheduler.stopPeriodicDiscovery();
  const first = scheduler.startPeriodicDiscovery(60_000);
  scheduler.stopPeriodicDiscovery();
  const second = scheduler.startPeriodicDiscovery(60_000);
  expect(second).not.toBe(first);
  scheduler.stopPeriodicDiscovery();
});

/* ── publishIfChanged / broadcast (via refreshAllModels + refreshHarnessModels) ── */

// NOTE on the assertions below: `bun test` runs every *.test.ts file in one
// process (see db.ts's own comment on this), so every test file in a full
// suite run shares this one on-disk DB — a sibling file elsewhere in the
// repo may leave its own enabled harness rows behind (established repo
// convention: e.g. orchestrator-fx.test.ts's "fx-alt", reconcile-session
// .test.ts's "codex-alias" — neither is deleted after its test). None of
// that affects the SAME two back-to-back calls inside a single test below
// (no other file's code can interleave mid-test), but it does mean the
// exact *count*/*set* of changed harnesses on a bare `refreshAllModels()`
// isn't fully under this test's control — so assertions here check "our
// harness's change was broadcast, with the right shape" via `.toContain`
// rather than pinning the whole `harnessIds` array or event count.

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: claude-code's kind-level list has no discoverer (always []), so it never appears as a 'changed' harness — an empty list never counts as changed even on the first publish", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  try {
    await scheduler.refreshAllModels();
    for (const e of events) {
      if (e.type === "agent_models_changed") expect(e.harnessIds).not.toContain("claude-code");
    }
  } finally {
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: broadcasts agent_models_changed with the changed harness id when an enabled fx harness's catalog goes from empty to non-empty, then broadcasts nothing on a no-op re-refresh", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  try {
    await withFxBin(plantFakeFxModelsBin(`echo '{"ids":["m1","m2"]}'; exit 0`), async () => {
      const created = insertFxHarness({ id: "fx-broadcast-live" });

      await scheduler.refreshAllModels();
      const changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
      expect(changeEvents.length).toBeGreaterThanOrEqual(1);
      const ourEvent = changeEvents.find((e) => e.harnessIds.includes(created.id));
      expect(ourEvent).toBeDefined();
      expect(typeof ourEvent!.ts).toBe("number");
      events.length = 0;

      // Same catalog again -> no change for our harness -> not broadcast again.
      await scheduler.refreshAllModels();
      for (const e of events) {
        if (e.type === "agent_models_changed") expect(e.harnessIds).not.toContain(created.id);
      }
    });
  } finally {
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: probing one fx harness broadcasts that harness's id when its catalog changed", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  try {
    const created = insertFxHarness({ id: "fx-single-refresh" });
    // Seed a non-broadcasting baseline first publish.
    await withFxBin(plantFakeFxModelsBin(`exit 1`), async () => {
      await scheduler.refreshAllModels();
    });
    events.length = 0;

    await withFxBin(plantFakeFxModelsBin(`echo '{"ids":["fresh"]}'; exit 0`), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    const changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
    expect(changeEvents.some((e) => e.harnessIds.includes(created.id))).toBe(true);
  } finally {
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: an unknown harness id is a true no-op — never throws, never touches any kind-level cache, never publishes", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  try {
    const codexBin = plantFakeCodexAppServer({ pages: [[{ id: "unused-model-x" }]] });
    await withCodexBin(codexBin, async () => {
      await expect(scheduler.refreshHarnessModels("does-not-exist")).resolves.toBeUndefined();
      // A true no-op never probes anything, so codex's kind-level cache
      // (which this stub, if probed, would populate) must stay exactly as
      // it was before the call — [] here since resetAll() cleared it.
      expect(discovery.getDiscoveredModels("codex")).toEqual([]);
    });
  } finally {
    unsubscribe();
  }
  expect(events.filter((e) => e.type === "agent_models_changed")).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: a known non-fx harness id (e.g. codex, a real built-in row) does a kind-targeted refresh — not a full sweep, not a no-op", async () => {
  resetAll();
  const codexBin = plantFakeCodexAppServer({ pages: [[{ id: "gpt-9-test" }]] });
  await withCodexBin(codexBin, async () => {
    await expect(scheduler.refreshHarnessModels("codex")).resolves.toBeUndefined();
    expect(discovery.getDiscoveredModels("codex")).toEqual([{ id: "gpt-9-test", label: "gpt-9-test" }]);
  });
});

/* ── snapshot key hashes efforts too (not just ids) ──────────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: an efforts-only catalog change (same ids, different discovered efforts) still publishes agent_models_changed — the snapshot key hashes efforts, not just ids", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  // The built-in "codex" harness row ships disabled by default (migration
  // 016) — publishIfChanged() skips disabled harnesses entirely, so a
  // publish keyed on the "codex" harness id needs it enabled for the
  // duration of this test. Restored afterward so sibling tests in this file
  // (which assume today's default-disabled state) aren't affected.
  const wasEnabled = harnesses.get("codex")?.enabled !== false;
  harnesses.setEnabled("codex", true);
  try {
    // First refresh (resetAll() cleared previousSnapshot, so this is the
    // "first publish" — any non-empty harness catalog counts as changed).
    await withCodexBin(plantFakeCodexAppServer({ pages: [[{ id: "m", efforts: ["low", "high"] }]] }), async () => {
      await scheduler.refreshHarnessModels("codex");
    });
    expect(discovery.getDiscoveredModels("codex")).toEqual([{ id: "m", label: "m", efforts: ["low", "high"], defaultEffort: "low" }]);
    let changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
    expect(changeEvents.some((e) => e.harnessIds.includes("codex"))).toBe(true);
    events.length = 0;

    // Same id ("m"), but the reported effort list grew -> snapshot key
    // changed even though the id set didn't -> publishes again.
    await withCodexBin(plantFakeCodexAppServer({ pages: [[{ id: "m", efforts: ["low", "high", "ultra"] }]] }), async () => {
      await scheduler.refreshHarnessModels("codex");
    });
    expect(discovery.getDiscoveredModels("codex")).toEqual([{ id: "m", label: "m", efforts: ["low", "high", "ultra"], defaultEffort: "low" }]);
    changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
    expect(changeEvents.some((e) => e.harnessIds.includes("codex"))).toBe(true);
    events.length = 0;

    // Identical output as the previous refresh -> snapshot key unchanged ->
    // not published again.
    await withCodexBin(plantFakeCodexAppServer({ pages: [[{ id: "m", efforts: ["low", "high", "ultra"] }]] }), async () => {
      await scheduler.refreshHarnessModels("codex");
    });
    changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
    expect(changeEvents.some((e) => e.harnessIds.includes("codex"))).toBe(false);
  } finally {
    harnesses.setEnabled("codex", wasEnabled);
    unsubscribe();
  }
});

/* ── snapshot key hashes fx 0.0.14 labels and speed flags too ────────────── */

/** An fx 0.0.14 `models --json` envelope with a single `models[]` entry. */
function fx0014ModelsBin(entry: Record<string, unknown>): string {
  const body = JSON.stringify({ kind: "models", count: 1, ids: [entry.id], models: [entry] });
  return plantFakeFxModelsBin(`if [ "$1" = "models" ] && [ "$2" = "--json" ]; then echo '${body}'; exit 0; fi\nexit 1`);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: an fx flag-only change (same id, label and efforts; fast/ultrafast flipped) publishes agent_models_changed, and a label-only change does too", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  const ourChange = () =>
    events.some((e) => e.type === "agent_models_changed" && e.harnessIds.includes(created.id));
  const created = insertFxHarness({ id: "fx-flag-only-change" });
  const base = { id: "vendor/flagged", name: "Flagged", efforts: ["low", "high"], fast: false, ultrafast: false };
  try {
    // First publish: the non-empty catalog counts as changed.
    await withFxBin(fx0014ModelsBin(base), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([
      { id: "vendor/flagged", label: "Flagged", efforts: ["low", "high", "auto"] },
    ]);
    expect(ourChange()).toBe(true);
    events.length = 0;

    // Only `fast` flips -> publishes.
    await withFxBin(fx0014ModelsBin({ ...base, fast: true }), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    expect(ourChange()).toBe(true);
    events.length = 0;

    // Only `ultrafast` flips -> publishes.
    await withFxBin(fx0014ModelsBin({ ...base, fast: true, ultrafast: true }), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    expect(ourChange()).toBe(true);
    events.length = 0;

    // Identical output -> not published again.
    await withFxBin(fx0014ModelsBin({ ...base, fast: true, ultrafast: true }), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    expect(ourChange()).toBe(false);

    // Only the display name changes -> publishes.
    await withFxBin(fx0014ModelsBin({ ...base, name: "Flagged (renamed)", fast: true, ultrafast: true }), async () => {
      await scheduler.refreshHarnessModels(created.id);
    });
    expect(ourChange()).toBe(true);
  } finally {
    unsubscribe();
  }
});

/* ── getHarnessModelMap ───────────────────────────────────────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("getHarnessModelMap: ready mirrors isDiscoveryReady() — false before any refresh, true after", async () => {
  resetAll();
  expect((await scheduler.getHarnessModelMap()).ready).toBe(false);
  expect((await scheduler.getHarnessModelMap()).ready).toBe(discovery.isDiscoveryReady());
  await scheduler.refreshAllModels();
  expect((await scheduler.getHarnessModelMap()).ready).toBe(true);
  expect((await scheduler.getHarnessModelMap()).ready).toBe(discovery.isDiscoveryReady());
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getHarnessModelMap: includes the built-in claude-code harness (enabled by default) mapped to the kind-level list", async () => {
  resetAll();
  await scheduler.refreshAllModels();
  const map = await scheduler.getHarnessModelMap();
  expect(map.byHarness["claude-code"]).toEqual(discovery.getDiscoveredModels("claude-code"));
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getHarnessModelMap: an enabled fx harness is keyed by its own per-harness catalog, and a disabled harness is excluded entirely", async () => {
  resetAll();
  const homeA = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-home-map-"));
  await withFxBin(plantHomeBranchingFxBin(homeA), async () => {
    const created = insertFxHarness({ id: "fx-map-live", home: homeA });
    await scheduler.refreshAllModels();

    const map = await scheduler.getHarnessModelMap();
    expect(map.byHarness[created.id]).toEqual([{ id: "a/one" }]);
    // The harness-keyed entry must come from the per-harness cache, not the
    // shared kind-level "fx" list (which — probed under agetor's own
    // process env, i.e. not homeA — would read the "b/two" branch instead).
    expect(map.byHarness[created.id]).not.toEqual(discovery.getDiscoveredModels("fx"));

    harnesses.setEnabled(created.id, false);
    const mapAfterDisable = await scheduler.getHarnessModelMap();
    expect(mapAfterDisable.byHarness[created.id]).toBeUndefined();
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getHarnessModelMap: every Antigravity sign-in class lists every row `agy models` reports, in CLI order", async () => {
  resetAll();
  const wasEnabled = harnesses.get("antigravity")?.enabled !== false;
  harnesses.setEnabled("antigravity", true);
  try {
    discovery.seedDiscoveryCache({ scope: "kind", kind: "antigravity" }, [
      { id: "claude-opus-5-5" },
      { id: "gemini-4-neon" },
      { id: "gpt-oss-120b" },
      { id: "gemini-3.1-pro" },
    ]);
    const key = harnesses.insert({
      id: "agy-map-key",
      kind: "antigravity",
      label: "agy key",
      home: mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-agy-key-")),
      env: { GEMINI_API_KEY: "k" },
    });
    createdHarnessIds.push(key.id);
    const map = await scheduler.getHarnessModelMap();
    const all = ["claude-opus-5-5", "gemini-4-neon", "gpt-oss-120b", "gemini-3.1-pro"];
    // The built-in row is a Google account: its non-Gemini rows are listed too.
    expect(map.byHarness["antigravity"]!.map((m) => m.id)).toEqual(all);
    expect(map.byHarness[key.id]!.map((m) => m.id)).toEqual(all);
  } finally {
    harnesses.setEnabled("antigravity", wasEnabled);
  }
});

/* ── codex per-harness discovery (codex joined the fx-only per-harness
 * discovery path — see `HarnessTarget`/`refreshHarnessTarget` in
 * agent-discovery.ts; the built-in "codex" harness row ships disabled by
 * default (migration 016), so every test below that needs it enabled
 * flips it for the duration of the test and restores it in `finally`,
 * matching the "efforts-only catalog change" test above) ─────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: a full sweep probes each enabled codex harness under its own bin — the built-in row via AGETOR_CODEX_BIN, an additional codex harness via its own configured bin", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  const wasEnabled = harnesses.get("codex")?.enabled !== false;
  harnesses.setEnabled("codex", true);
  try {
    const binA = plantFakeCodexAppServer({ pages: [[{ id: "codex-sweep-a" }]] });
    const homeB = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-codex-home-b-"));
    const binB = plantFakeCodexAppServer({ pages: [[{ id: "codex-sweep-b" }]] });

    await withCodexBin(binA, async () => {
      const created = insertCodexHarness({ id: "codex-2", home: homeB, bin: binB });

      await scheduler.refreshAllModels();

      const map = await scheduler.getHarnessModelMap();
      expect(map.byHarness["codex"]).toEqual([{ id: "codex-sweep-a", label: "codex-sweep-a" }]);
      expect(map.byHarness[created.id]).toEqual([{ id: "codex-sweep-b", label: "codex-sweep-b" }]);

      const changeEvents = events.filter(
        (e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed",
      );
      expect(changeEvents.length).toBeGreaterThanOrEqual(1);
      const publishedIds = changeEvents.flatMap((e) => e.harnessIds);
      expect(publishedIds).toContain("codex");
      expect(publishedIds).toContain(created.id);
    });
  } finally {
    harnesses.setEnabled("codex", wasEnabled);
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: refreshing an additional codex harness re-probes only that harness's own bin — the built-in codex kind-level entry is left untouched", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  const wasEnabled = harnesses.get("codex")?.enabled !== false;
  harnesses.setEnabled("codex", true);
  try {
    const binA = plantFakeCodexAppServer({ pages: [[{ id: "codex-refresh-a" }]] });
    const homeB = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-codex-home-refresh-"));
    const dirB = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-codex-binb-refresh-"));
    const binB = plantFakeCodexAppServer({ dir: dirB, pages: [[{ id: "codex-refresh-b1" }]] });

    await withCodexBin(binA, async () => {
      const created = insertCodexHarness({ id: "codex-2-refresh", home: homeB, bin: binB });

      await scheduler.refreshAllModels();
      expect(discovery.getDiscoveredModels("codex")).toEqual([{ id: "codex-refresh-a", label: "codex-refresh-a" }]);
      expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "codex-refresh-b1", label: "codex-refresh-b1" }]);
      events.length = 0;

      // Overwrite the stub *at the same bin path* with a different catalog —
      // `created.id`'s harness row still points at `binB`, so a refresh of
      // just that harness must see the new models.
      plantFakeCodexAppServer({ dir: dirB, pages: [[{ id: "codex-refresh-b2" }]] });

      await scheduler.refreshHarnessModels(created.id);

      expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "codex-refresh-b2", label: "codex-refresh-b2" }]);
      // The built-in "codex" kind-level cache must be untouched by a
      // per-harness refresh of a *different* harness.
      expect(discovery.getDiscoveredModels("codex")).toEqual([{ id: "codex-refresh-a", label: "codex-refresh-a" }]);

      const changeEvents = events.filter(
        (e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed",
      );
      expect(changeEvents.some((e) => e.harnessIds.includes(created.id))).toBe(true);
      for (const e of changeEvents) {
        expect(e.harnessIds).not.toContain("codex");
      }
    });
  } finally {
    harnesses.setEnabled("codex", wasEnabled);
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("getHarnessModelMap: an additional codex harness is keyed by its own per-harness catalog, not the shared kind-level codex list — modelsForHarness reads harnessCache for codex, mirroring fx", async () => {
  resetAll();
  const wasEnabled = harnesses.get("codex")?.enabled !== false;
  harnesses.setEnabled("codex", true);
  try {
    const binA = plantFakeCodexAppServer({ pages: [[{ id: "codex-map-a" }]] });
    const homeB = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-codex-home-map-"));
    const binB = plantFakeCodexAppServer({ pages: [[{ id: "codex-map-b" }]] });

    await withCodexBin(binA, async () => {
      const created = insertCodexHarness({ id: "codex-2-map", home: homeB, bin: binB });
      await scheduler.refreshAllModels();

      const map = await scheduler.getHarnessModelMap();
      expect(map.byHarness[created.id]).toEqual([{ id: "codex-map-b", label: "codex-map-b" }]);
      // Must come from the per-harness cache, not the shared kind-level
      // "codex" list (which — probed under agetor's own process env/bin,
      // i.e. stub A, not stub B — would read the "codex-map-a" entry instead).
      expect(map.byHarness[created.id]).not.toEqual(discovery.getDiscoveredModels("codex"));
    });
  } finally {
    harnesses.setEnabled("codex", wasEnabled);
  }
});

/* ── noteHarnessRemoved (code-review finding #2: the DELETE route used to
 * call a full refreshAllModels() sweep just to exercise its own
 * pruning-by-absence logic — noteHarnessRemoved prunes directly instead) ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessRemoved: prunes the harness's discovered-models cache entry (mirrors server.ts's DELETE route, which calls this right after harnesses.delete)", async () => {
  resetAll();
  await withFxBin(plantFakeFxModelsBin(`echo '{"ids":["m1"]}'; exit 0`), async () => {
    const created = insertFxHarness({ id: "fx-remove-cache-test" });
    await scheduler.refreshHarnessModels(created.id);
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "m1" }]);

    harnesses.delete(created.id);
    await scheduler.noteHarnessRemoved(created.id);
  });
  expect(discovery.getHarnessDiscoveredModels("fx-remove-cache-test")).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessRemoved: prunes an additional codex harness's per-harness discovered-models cache entry, mirroring the fx case above — codex joined the per-harness discovery path", async () => {
  resetAll();
  const home = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-codex-home-prune-"));
  const bin = plantFakeCodexAppServer({ pages: [[{ id: "codex-prune-model" }]] });
  const created = insertCodexHarness({ id: "codex-2-prune", home, bin });

  await scheduler.refreshHarnessModels(created.id);
  expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "codex-prune-model", label: "codex-prune-model" }]);

  harnesses.delete(created.id);
  await scheduler.noteHarnessRemoved(created.id);

  expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([]);
  // The harness is gone from the DB and pruned from the cache, so a fresh
  // map built after the prune + publish must not carry its id either.
  expect((await scheduler.getHarnessModelMap()).byHarness[created.id]).toBeUndefined();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessRemoved: clears the harness's transition-detector bookkeeping — lastStatusKey and any pending debounce timer", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("remove-bookkeeping", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("remove-bookkeeping", { available: true })]); // schedules a debounce
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);
  expect(scheduler.__testing.hasLastStatusKey("remove-bookkeeping")).toBe(true);

  await scheduler.noteHarnessRemoved("remove-bookkeeping");

  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
  expect(scheduler.__testing.hasLastStatusKey("remove-bookkeeping")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessRemoved: never throws, even for a harness id that was never tracked", async () => {
  resetAll();
  await scheduler.noteHarnessRemoved("never-existed");
});

/* ── noteHarnessStatuses pruning + unref (code-review finding #8:
 * lastStatusKey/pendingDebounce never pruned a departed harness id, and the
 * debounce timer itself was never unref'd) ──────────────────────────────── */

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: a harness absent from a later statuses list is pruned from lastStatusKey — reappearing later is treated as a first sighting again (no refresh scheduled)", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("pruned-a", { available: true })]);
  expect(scheduler.__testing.hasLastStatusKey("pruned-a")).toBe(true);

  await scheduler.noteHarnessStatuses([]); // "pruned-a" no longer reported -> pruned

  expect(scheduler.__testing.hasLastStatusKey("pruned-a")).toBe(false);

  // Reappears with a status that would read as a transition had the prior
  // key survived — since it was pruned, this is a fresh first sighting, so
  // no refresh is scheduled.
  await scheduler.noteHarnessStatuses([makeStatus("pruned-a", { available: false, path: null, version: null, loggedIn: null })]);
  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: pruning a harness absent from a later statuses list also clears its pending debounce timer", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("pruned-timer", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("pruned-timer", { available: true })]); // transition -> schedules a debounce
  expect(scheduler.__testing.pendingRefreshCount()).toBe(1);

  await scheduler.noteHarnessStatuses([]); // no longer reported -> pruned + timer cleared

  expect(scheduler.__testing.pendingRefreshCount()).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: a harness still present in a later statuses list is not pruned, even when a sibling harness is absent", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("keep-a"), makeStatus("keep-b")]);
  await scheduler.noteHarnessStatuses([makeStatus("keep-a")]); // "keep-b" no longer reported

  expect(scheduler.__testing.hasLastStatusKey("keep-a")).toBe(true);
  expect(scheduler.__testing.hasLastStatusKey("keep-b")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("noteHarnessStatuses: the scheduled debounce timer is unref'd (never itself keeps the process alive)", async () => {
  resetAll();
  await scheduler.noteHarnessStatuses([makeStatus("unref-check", { available: false })]);
  await scheduler.noteHarnessStatuses([makeStatus("unref-check", { available: true })]);
  const timer = scheduler.__testing.debounceTimerFor("unref-check");
  expect(timer).toBeDefined();
  expect((timer as unknown as { hasRef: () => boolean }).hasRef()).toBe(false);
});

/* ── opencode: per-harness discovery gates ──────────────────────────────────
 * OpenCode lists only the providers its own config/env credential (spike
 * Q7), so each opencode harness is probed under its own env + bin, like fx
 * and codex. */

/** A v2-shaped stub `opencode`: `--version`, `models --standalone` and
 *  `api --standalone model.list`, the last answering `apiBody` (or failing
 *  when it's `null`). */
function plantFakeOpencodeBin(ids: string[], apiBody: string | null): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-model-discovery-opencode-"));
  const bin = path.join(dir, "opencode");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      'case "$*" in',
      '  "--version") echo "opencode v2.1.3" ;;',
      `  "models --standalone") printf '${ids.map((id) => `${id}\\n`).join("")}' ;;`,
      apiBody === null ? '  "api --standalone model.list") exit 1 ;;' : `  "api --standalone model.list") echo '${apiBody}' ;;`,
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return bin;
}

function insertOpencodeHarness(overrides: { id: string; bin: string }): ReturnType<typeof import("./db.ts").harnesses.insert> {
  const created = harnesses.insert({
    id: overrides.id,
    kind: "opencode",
    label: overrides.id,
    home: null,
    bin: overrides.bin,
    env: {},
  });
  createdHarnessIds.push(created.id);
  return created;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: an enabled opencode harness is a per-harness target, probed under its own bin, and keyed by its own catalog", async () => {
  resetAll();
  const bin = plantFakeOpencodeBin(
    ["opencode/a", "opencode/b"],
    '{"data":[{"providerID":"opencode","id":"a","name":"A","variants":[{"id":"low"},{"id":"high"}]},{"providerID":"opencode","id":"b","variants":[]}]}',
  );
  const created = insertOpencodeHarness({ id: "opencode-scheduler", bin });
  await scheduler.refreshAllModels();
  const expected = [
    { id: "opencode/a", label: "A", efforts: ["low", "high"] },
    { id: "opencode/b", efforts: [] },
  ];
  expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual(expected);
  expect((await scheduler.getHarnessModelMap()).byHarness[created.id]).toEqual(expected);
  // The kind-level list (the missing built-in binary) is untouched by it.
  expect(discovery.getDiscoveredModels("opencode")).toEqual([]);
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshHarnessModels: an opencode harness refresh probes that harness (not the kind cache), and a variants-known → unknown flip publishes", async () => {
  resetAll();
  const events: AppEvent[] = [];
  const unsubscribe = subscribeAppEvents((e) => events.push(e));
  try {
    const known = plantFakeOpencodeBin(["opencode/b"], '{"data":[{"providerID":"opencode","id":"b","variants":[]}]}');
    const created = insertOpencodeHarness({ id: "opencode-refresh", bin: known });
    await scheduler.refreshHarnessModels(created.id);
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "opencode/b", efforts: [] }]);
    expect(discovery.getDiscoveredModels("opencode")).toEqual([]);
    events.length = 0;

    // Same ids, but the variant probe now fails: `efforts: []` ("no
    // variants") becomes an absent key ("unknown") — a real picker change.
    harnesses.update(created.id, { bin: plantFakeOpencodeBin(["opencode/b"], null) });
    await scheduler.refreshHarnessModels(created.id);
    expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([{ id: "opencode/b" }]);
    const changeEvents = events.filter((e): e is Extract<AppEvent, { type: "agent_models_changed" }> => e.type === "agent_models_changed");
    expect(changeEvents.some((e) => e.harnessIds.includes(created.id))).toBe(true);
  } finally {
    unsubscribe();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: a disabled opencode harness is not probed", async () => {
  resetAll();
  const created = insertOpencodeHarness({ id: "opencode-disabled", bin: plantFakeOpencodeBin(["opencode/a"], null) });
  harnesses.setEnabled(created.id, false);
  await scheduler.refreshAllModels();
  expect(discovery.getHarnessDiscoveredModels(created.id)).toEqual([]);
  expect((await scheduler.getHarnessModelMap()).byHarness[created.id]).toBeUndefined();
}, 30_000);


/* ── persisted catalog (modelCatalog:* preferences) ─────────────────────────── */

const CLAUDE_KEY = "modelCatalog:kind:claude-code";

/** A stub `claude` that answers `--version` and the `initialize` control request. */
function plantClaudeStub(models: unknown[], opts: { account?: unknown } = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-md-claude-"));
  const reply = path.join(dir, "reply.json");
  writeFileSync(reply, `${JSON.stringify({ models, ...(opts.account ? { account: opts.account } : {}) })}\n`);
  const bin = path.join(dir, "claude");
  writeFileSync(
    bin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.326 (Claude Code)"; exit 0; fi
read line
printf '{"type":"control_response","response":{"subtype":"success","request_id":"init-1","response":%s}}\\n' "$(cat "${reply}")"
sleep 2
`,
    { mode: 0o755 },
  );
  return bin;
}

async function withClaudeBin(bin: string, run: () => Promise<void>): Promise<void> {
  const prev = process.env.AGETOR_CLAUDE_BIN;
  process.env.AGETOR_CLAUDE_BIN = bin;
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env.AGETOR_CLAUDE_BIN;
    else process.env.AGETOR_CLAUDE_BIN = prev;
  }
}

const OPUS6 = { value: "claude-opus-6", resolvedModel: "claude-opus-6", displayName: "Opus 6", supportsEffort: true, supportedEffortLevels: ["low", "turbo"] };

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: a stub claude's catalog is cached, persisted without any account data, and an identical sweep rewrites nothing", async () => {
  resetAll();
  preferences.delete(CLAUDE_KEY);
  const bin = plantClaudeStub([OPUS6], { account: { email: "leak@example.com", organization: "Leaky Org" } });
  await withClaudeBin(bin, async () => {
    await scheduler.refreshAllModels();
  });
  expect(discovery.getDiscoveredModels("claude-code").map((m) => m.id)).toEqual(["opus-6"]);
  const stored = preferences.get(CLAUDE_KEY);
  expect(stored).not.toBeNull();
  expect(stored).not.toMatch(/leak@example\.com|Leaky Org|"account"|"email"|"organization"/);
  const parsed = JSON.parse(stored as string) as { v: number; cliVersion: string | null; models: { id: string; cliId?: string }[] };
  expect(parsed.v).toBe(1);
  expect(parsed.models[0]).toMatchObject({ id: "opus-6", cliId: "claude-opus-6" });
  expect(parsed.cliVersion).toContain("2.1.326");
  await wait(5);
  await withClaudeBin(bin, async () => {
    await scheduler.refreshAllModels();
  });
  expect(preferences.get(CLAUDE_KEY)).toBe(stored); // same bytes, same savedAt: no write
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: the persisted catalog is served before any probe finishes, and a failed (offline) probe keeps it", async () => {
  resetAll();
  preferences.set(CLAUDE_KEY, JSON.stringify({ v: 1, cliVersion: "2.1.326 (Claude Code)", savedAt: 1, models: [{ id: "opus-6", label: "Opus 6", efforts: ["low", "turbo"], bogus: "dropped" }] }));
  let pending: Promise<void> | null = null;
  await withClaudeBin("/nonexistent/agetor-offline-claude", async () => {
    pending = scheduler.refreshAllModels();
    // Hydrated (the sweep awaits the same read) before any probe has settled.
    await scheduler.__testing.hydrateFromStore();
    expect(discovery.getDiscoveredModels("claude-code")).toEqual([{ id: "opus-6", label: "Opus 6", efforts: ["low", "turbo"] }]);
    await pending;
  });
  // The probe found nothing (binary missing), the catalog is kept and the row survives.
  expect(discovery.getDiscoveredModels("claude-code").map((m) => m.id)).toEqual(["opus-6"]);
  expect(preferences.get(CLAUDE_KEY)).not.toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("settle: a new CLI version or an unavailable harness drops the stale catalog; the same version keeps it", async () => {
  resetAll();
  const rows = [{ id: "opus-6" }];
  const key = { scope: "kind", kind: "claude-code" } as const;
  preferences.set(CLAUDE_KEY, JSON.stringify({ v: 1, cliVersion: "1.0.0", savedAt: 1, models: rows }));
  await scheduler.__testing.hydrateFromStore();
  // Same version, transient empty: kept.
  await scheduler.noteHarnessStatuses([makeStatus("claude-code", { kind: "claude-code", version: "1.0.0" })]);
  expect(scheduler.__testing.settleCatalog(key, [], rows)).toEqual(rows);
  expect(preferences.get(CLAUDE_KEY)).not.toBeNull();
  // The CLI was upgraded: an empty probe drops it, stored row included.
  await scheduler.noteHarnessStatuses([makeStatus("claude-code", { kind: "claude-code", version: "2.0.0" })]);
  expect(scheduler.__testing.settleCatalog(key, [], rows)).toEqual([]);
  // The drop is posted to the database worker, not awaited (the settle hook is sync).
  await new Promise((r) => setTimeout(r, 30));
  expect(preferences.get(CLAUDE_KEY)).toBeNull();
  // Unavailable: dropped too.
  preferences.set(CLAUDE_KEY, JSON.stringify({ v: 1, cliVersion: "2.0.0", savedAt: 1, models: rows }));
  resetAll();
  await scheduler.__testing.hydrateFromStore();
  await scheduler.noteHarnessStatuses([makeStatus("claude-code", { kind: "claude-code", version: "2.0.0", available: false })]);
  expect(scheduler.__testing.settleCatalog(key, [], rows)).toEqual([]);
  // The drop is posted to the database worker, not awaited (the settle hook is sync).
  await new Promise((r) => setTimeout(r, 30));
  expect(preferences.get(CLAUDE_KEY)).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("hydrate: malformed rows, unknown kinds, per-harness kinds under a kind key and ghost harnesses are ignored", async () => {
  resetAll();
  preferences.set("modelCatalog:kind:claude-code", "not json");
  preferences.set("modelCatalog:kind:bogus", JSON.stringify({ v: 1, cliVersion: null, savedAt: 1, models: [{ id: "x" }] }));
  preferences.set("modelCatalog:kind:codex", JSON.stringify({ v: 1, cliVersion: null, savedAt: 1, models: [{ id: "x" }] }));
  preferences.set("modelCatalog:harness:ghost", JSON.stringify({ v: 1, cliVersion: null, savedAt: 1, models: [{ id: "x" }] }));
  preferences.set("modelCatalog:kind:gemini", JSON.stringify({ v: 2, cliVersion: null, savedAt: 1, models: [{ id: "x" }] }));
  preferences.set("modelCatalog:kind:antigravity", JSON.stringify({ v: 1, cliVersion: null, savedAt: 1, models: "nope" }));
  await scheduler.__testing.hydrateFromStore();
  for (const kind of ["claude-code", "codex", "gemini", "antigravity"] as const) {
    expect(discovery.getDiscoveredModels(kind), kind).toEqual([]);
  }
  expect(discovery.getHarnessDiscoveredModels("ghost")).toEqual([]);
  for (const k of ["claude-code", "bogus", "codex", "gemini", "antigravity"]) preferences.delete(`modelCatalog:kind:${k}`);
  preferences.delete("modelCatalog:harness:ghost");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a per-harness catalog is persisted under its harness key and hydrated back, kind slot included for the built-in", async () => {
  resetAll();
  preferences.delete("modelCatalog:harness:codex");
  const wasEnabled = harnesses.get("codex")?.enabled ?? false;
  harnesses.setEnabled("codex", true);
  try {
    await withCodexBin(plantFakeCodexAppServer({ pages: [[{ id: "m1", displayName: "M One", efforts: ["low", "high"] }]] }), async () => {
      await scheduler.refreshHarnessModels("codex");
    });
    const stored = preferences.get("modelCatalog:harness:codex");
    expect(stored).not.toBeNull();
    expect(preferences.get("modelCatalog:kind:codex")).toBeNull();
    resetAll();
    await scheduler.__testing.hydrateFromStore();
    expect(discovery.getHarnessDiscoveredModels("codex").map((m) => m.id)).toEqual(["m1"]);
    expect(discovery.getDiscoveredModels("codex").map((m) => m.id)).toEqual(["m1"]);
    // Removing a harness drops its stored catalog.
    await scheduler.noteHarnessRemoved("codex");
    expect(preferences.get("modelCatalog:harness:codex")).toBeNull();
  } finally {
    harnesses.setEnabled("codex", wasEnabled);
    preferences.delete("modelCatalog:harness:codex");
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("kindTargets: a sweep skips the copilot ACP probe while a copilot catalog is held; a manual refresh and a first catalog do not", async () => {
  resetAll();
  const copilot = harnesses.get("copilot");
  expect(copilot).not.toBeNull();
  const wasEnabled = copilot?.enabled ?? false;
  harnesses.setEnabled("copilot", true);
  try {
    // No catalog yet: even a sweep probes (a first catalog is wanted).
    expect((await scheduler.__testing.kindTargets({ sweep: true })).copilot?.skip).toBeUndefined();
    discovery.seedDiscoveryCache({ scope: "kind", kind: "copilot" }, [{ id: "gpt-6.1-sol" }]);
    // Held: a sweep never re-opens an ACP session for it...
    expect((await scheduler.__testing.kindTargets({ sweep: true })).copilot?.skip).toBe(true);
    // ...but a manual refresh / status change / version change does.
    expect((await scheduler.__testing.kindTargets()).copilot?.skip).toBeUndefined();
  } finally {
    harnesses.setEnabled("copilot", wasEnabled);
    resetAll();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: a held copilot catalog stored under no CLI version, or under another one, is re-probed by the sweep and re-stamped; the same version is not", async () => {
  resetAll();
  const statusTesting = (await import("./agent-status.ts")).__testing;
  statusTesting.clearStatusCache();
  const copilot = harnesses.get("copilot");
  expect(copilot).not.toBeNull();
  const wasEnabled = copilot?.enabled ?? false;
  harnesses.setEnabled("copilot", true);
  // A stub copilot that reports a version, answers `help config` with one
  // model, and logs every invocation but `--version`.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-md-copilot-ver-"));
  const log = path.join(dir, "calls.log");
  const bin = path.join(dir, "copilot");
  const version = "GitHub Copilot CLI 1.0.200";
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${version}'; exit 0; fi\necho "$*" >> '${log}'\n` +
      `if [ "$1" = "help" ]; then printf 'model:\\n  - "gpt-6.2-sol"\\n'; fi\nexit 0\n`,
    { mode: 0o755 },
  );
  const probes = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const store = (cliVersion: string | null): void => {
    preferences.set(
      "modelCatalog:kind:copilot",
      JSON.stringify({ v: 1, cliVersion, savedAt: Date.now(), models: [{ id: "gpt-6.1-sol" }] }),
    );
  };
  const storedVersion = (): unknown => JSON.parse(preferences.get("modelCatalog:kind:copilot") ?? "{}").cliVersion;
  const fresh = (): void => {
    resetAll();
    statusTesting.clearStatusCache();
    rmSync(log, { force: true });
  };
  const prevBin = process.env.AGETOR_COPILOT_BIN;
  const prevProbe = process.env.AGETOR_COPILOT_ACP_PROBE;
  process.env.AGETOR_COPILOT_BIN = bin;
  // `help config` only, so the test needs no ACP stub.
  process.env.AGETOR_COPILOT_ACP_PROBE = "0";
  try {
    // Saved before the CLI version was known (a slow first `--version`):
    // re-probed, replaced, and stamped with the installed version...
    store(null);
    await scheduler.__testing.hydrateFromStore();
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.1-sol"]);
    await scheduler.refreshAllModels();
    expect(probes().length).toBeGreaterThan(0);
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(storedVersion()).toBe(version);
    // ...so the next sweep leaves it alone.
    rmSync(log, { force: true });
    await scheduler.refreshAllModels();
    expect(probes()).toEqual([]);

    // Saved under the installed version: the sweep leaves it alone.
    fresh();
    store(version);
    await scheduler.__testing.hydrateFromStore();
    await scheduler.refreshAllModels();
    expect(probes()).toEqual([]);
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.1-sol"]);

    // Saved under an older build (upgraded while the app was closed).
    fresh();
    store("GitHub Copilot CLI 1.0.100");
    await scheduler.__testing.hydrateFromStore();
    await scheduler.refreshAllModels();
    expect(probes().length).toBeGreaterThan(0);
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(storedVersion()).toBe(version);
  } finally {
    if (prevBin === undefined) delete process.env.AGETOR_COPILOT_BIN;
    else process.env.AGETOR_COPILOT_BIN = prevBin;
    if (prevProbe === undefined) delete process.env.AGETOR_COPILOT_ACP_PROBE;
    else process.env.AGETOR_COPILOT_ACP_PROBE = prevProbe;
    harnesses.setEnabled("copilot", wasEnabled);
    preferences.delete("modelCatalog:kind:copilot");
    statusTesting.clearStatusCache();
    resetAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("refreshAllModels: a sweep probes copilot for a first catalog, never re-probes one it holds (and keeps it), while refreshHarnessModels does probe", async () => {
  resetAll();
  preferences.delete("modelCatalog:kind:copilot");
  const copilot = harnesses.get("copilot");
  expect(copilot).not.toBeNull();
  const wasEnabled = copilot?.enabled ?? false;
  harnesses.setEnabled("copilot", true);
  // A stub copilot that records every invocation and answers nothing.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-md-copilot-"));
  const log = path.join(dir, "calls.log");
  const bin = path.join(dir, "copilot");
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${log}'\nexit 0\n`, { mode: 0o755 });
  const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  // Only a catalog probe counts: a `--version` status probe is not one.
  const probes = (): string[] => calls().filter((line) => line !== "--version");
  const prevBin = process.env.AGETOR_COPILOT_BIN;
  process.env.AGETOR_COPILOT_BIN = bin;
  try {
    // A held catalog (seeded before any probe settles the slot): the sweep
    // spawns no probe at all, and the catalog survives it.
    discovery.seedDiscoveryCache({ scope: "kind", kind: "copilot" }, [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }]);
    await scheduler.refreshAllModels();
    expect(probes()).toEqual([]);
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.1-sol"]);

    // A manual refresh (or a status / version change) re-probes; its empty
    // answer is transient, so the held catalog is kept.
    await scheduler.refreshHarnessModels("copilot");
    expect(probes().length).toBeGreaterThan(0);
    expect(discovery.getDiscoveredModels("copilot").map((m) => m.id)).toEqual(["gpt-6.1-sol"]);

    // No catalog: the sweep probes for a first one.
    resetAll();
    rmSync(log, { force: true });
    await scheduler.refreshAllModels();
    expect(probes().length).toBeGreaterThan(0);
  } finally {
    if (prevBin === undefined) delete process.env.AGETOR_COPILOT_BIN;
    else process.env.AGETOR_COPILOT_BIN = prevBin;
    harnesses.setEnabled("copilot", wasEnabled);
    preferences.delete("modelCatalog:kind:copilot");
    resetAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("preflightCatalogFor: a catalog probed under another CLI version judges nothing; the same or an unknown version does", async () => {
  resetAll();
  preferences.delete("modelCatalog:harness:codex");
  const codexHarness = harnesses.get("codex");
  expect(codexHarness).not.toBeNull();
  if (!codexHarness) return;
  const row = { id: "m1", label: "M One" };
  try {
    preferences.set(
      "modelCatalog:harness:codex",
      JSON.stringify({ v: 1, cliVersion: "codex-cli 0.166.0", savedAt: 1, models: [row] }),
    );
    discovery.seedDiscoveryCache({ scope: "harness", kind: "codex", harnessId: "codex" }, [row]);
    const wasEnabled = codexHarness.enabled;
    harnesses.setEnabled("codex", true);
    scheduler.__testing.resetForTests();
    await scheduler.__testing.hydrateFromStore();
    try {
      expect(scheduler.preflightCatalogFor(codexHarness, "codex-cli 0.166.0").map((m) => m.id)).toEqual(["m1"]);
      expect(scheduler.preflightCatalogFor(codexHarness, null).map((m) => m.id)).toEqual(["m1"]);
      expect(scheduler.preflightCatalogFor(codexHarness, "codex-cli 0.170.0")).toEqual([]);
    } finally {
      harnesses.setEnabled("codex", wasEnabled);
    }
  } finally {
    preferences.delete("modelCatalog:harness:codex");
    resetAll();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("kindTargets: the built-in claude harness gets its own env, bin and an empty probe cwd; a disabled one gets none", async () => {
  resetAll();
  await withClaudeBin("/nonexistent/agetor-offline-claude", async () => {
    const targets = await scheduler.__testing.kindTargets();
    const claude = targets["claude-code"];
    expect(claude?.bin).toBe("/nonexistent/agetor-offline-claude");
    expect(claude?.skip).toBe(true); // not installed -> no spawn
    expect(claude?.cwd).toMatch(/discovery\/probe-cwd$/);
    expect(targets.copilot?.env.COPILOT_HOME).toBeTruthy();
  });
  const was = harnesses.get("claude-code")?.enabled ?? true;
  harnesses.setEnabled("claude-code", false);
  try {
    expect((await scheduler.__testing.kindTargets())["claude-code"]).toBeUndefined();
  } finally {
    harnesses.setEnabled("claude-code", was);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("antigravity: the boot sweep and the periodic timer run `agy models`; a failure keeps the held catalog; a missing binary lists nothing", async () => {
  resetAll();
  preferences.delete("modelCatalog:kind:antigravity");
  // A stub agy that records every invocation and lists one model, until the
  // `signed-out` flag file makes it fail the way a signed-out agy does.
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-md-agy-"));
  const log = path.join(dir, "calls.log");
  const signedOut = path.join(dir, "signed-out");
  const bin = path.join(dir, "agy");
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      `if [ -f '${signedOut}' ]; then echo 'Error: Please sign in to view available models.' >&2; exit 1; fi`,
      `echo 'gemini-9-test-high Gemini 9 Test'`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  // Keep the timer's sweeps quick: no other kind's real CLI is started.
  const bins = {
    AGETOR_ANTIGRAVITY_BIN: bin,
    AGETOR_CODEX_BIN: "/nonexistent/agetor-test-codex",
    AGETOR_CURSOR_BIN: "/nonexistent/agetor-test-cursor",
    AGETOR_GEMINI_BIN: "/nonexistent/agetor-test-gemini",
    AGETOR_FX_BIN: "/nonexistent/agetor-test-fx",
    AGETOR_CLAUDE_BIN: "/nonexistent/agetor-test-claude",
    AGETOR_COPILOT_BIN: "/nonexistent/agetor-test-copilot",
    AGETOR_OPENCODE_BIN: "/nonexistent/agetor-test-opencode",
  };
  const prev = Object.fromEntries(Object.keys(bins).map((k) => [k, process.env[k]]));
  Object.assign(process.env, bins);
  // Every antigravity row, not only the built-in one: another file in this
  // process may have left an account behind, and any enabled one counts.
  const antigravityRows = harnesses.list()
    .filter((h) => h.kind === "antigravity")
    .map((h) => ({ id: h.id, enabled: h.enabled !== false }));
  const grouped = [
    {
      id: "gemini-9-test",
      label: "Gemini 9 Test",
      efforts: ["high"],
      antigravity: { effortIds: { high: "gemini-9-test-high" } },
    },
  ];
  try {
    // Off: agy is signed in as the user, so nothing runs it.
    for (const row of antigravityRows) harnesses.setEnabled(row.id, false);
    await scheduler.refreshAllModels();
    await scheduler.refreshHarnessModels("antigravity");
    expect(calls()).toEqual([]);

    // Only an additional account is On: `agy` is run as that account.
    const home = path.join(dir, "account-home");
    harnesses.insert({ id: "agy-md-account", kind: "antigravity", label: "a", home, bin, env: { AGY_MD_MARK: "account" } });
    try {
      harnesses.setEnabled("agy-md-account", true);
      const target = (await scheduler.__testing.kindTargets()).antigravity;
      expect([target?.skip, target?.bin, target?.env.AGY_MD_MARK, target?.env.HOME]).toEqual([undefined, bin, "account", home]);
    } finally {
      harnesses.delete("agy-md-account");
    }

    // Targets that can't be resolved say nothing about which accounts are On.
    await discovery.refreshDiscoveredModels({ kindTargets: async () => { throw new Error("synthetic"); } });
    expect(calls()).toEqual([]);
    harnesses.setEnabled("antigravity", true);

    // Boot (index.ts / headless.ts call it bare): one `agy models`.
    await scheduler.refreshAllModels();
    expect(calls()).toEqual(["models"]);
    expect(discovery.getDiscoveredModels("antigravity")).toEqual(grouped);

    // The periodic timer runs the same sweep.
    scheduler.stopPeriodicDiscovery();
    scheduler.startPeriodicDiscovery(100);
    try {
      const deadline = Date.now() + 15_000;
      while (calls().length < 2 && Date.now() < deadline) await Bun.sleep(20);
    } finally {
      scheduler.stopPeriodicDiscovery();
    }
    expect(calls().length).toBeGreaterThanOrEqual(2);
    expect(new Set(calls())).toEqual(new Set(["models"]));
    // Drain whatever the timer queued before changing the stub.
    await scheduler.refreshAllModels();

    // A signed-out agy keeps the last catalog.
    writeFileSync(signedOut, "");
    const before = calls().length;
    await scheduler.refreshAllModels();
    expect(calls().length).toBeGreaterThan(before);
    expect(discovery.getDiscoveredModels("antigravity")).toEqual(grouped);

    // With nothing held, a binary that is not there lists nothing and the
    // sweep still resolves.
    resetAll();
    preferences.delete("modelCatalog:kind:antigravity");
    process.env.AGETOR_ANTIGRAVITY_BIN = "/nonexistent/agetor-test-agy";
    await scheduler.refreshAllModels();
    expect(discovery.getDiscoveredModels("antigravity")).toEqual([]);
  } finally {
    scheduler.stopPeriodicDiscovery();
    for (const row of antigravityRows) harnesses.setEnabled(row.id, row.enabled);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    preferences.delete("modelCatalog:kind:antigravity");
    rmSync(dir, { recursive: true, force: true });
    resetAll();
  }
}, 60_000);

// `agy` runs signed in as an account, so the sweep starts it as one the user
// has On: with that account's own binary and env (its HOME), and the built-in
// row ahead of any other.
test.skipIf(AGETOR_WINDOWS_SKIP)("antigravity: `agy models` runs as an account that is On, with its binary and env, the built-in row first", async () => {
  resetAll();
  preferences.delete("modelCatalog:kind:antigravity");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-md-agy-as-"));
  const log = path.join(dir, "calls.log");
  const plant = (name: string): string => {
    const bin = path.join(dir, name);
    writeFileSync(
      bin,
      ["#!/bin/sh", `echo "${name} $* home=$HOME mark=$AGY_MD_MARK" >> '${log}'`, "echo 'gemini-9-test-high Gemini 9 Test'", ""].join("\n"),
      { mode: 0o755 },
    );
    return bin;
  };
  const builtinBin = plant("agy-builtin");
  const accountBin = plant("agy-account");
  const calls = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []);
  const bins = {
    AGETOR_ANTIGRAVITY_BIN: builtinBin,
    AGETOR_CODEX_BIN: "/nonexistent/agetor-test-codex",
    AGETOR_CURSOR_BIN: "/nonexistent/agetor-test-cursor",
    AGETOR_GEMINI_BIN: "/nonexistent/agetor-test-gemini",
    AGETOR_FX_BIN: "/nonexistent/agetor-test-fx",
    AGETOR_CLAUDE_BIN: "/nonexistent/agetor-test-claude",
    AGETOR_COPILOT_BIN: "/nonexistent/agetor-test-copilot",
    AGETOR_OPENCODE_BIN: "/nonexistent/agetor-test-opencode",
  };
  const prev = Object.fromEntries(Object.keys(bins).map((k) => [k, process.env[k]]));
  Object.assign(process.env, bins);
  const antigravityRows = harnesses.list()
    .filter((h) => h.kind === "antigravity")
    .map((h) => ({ id: h.id, enabled: h.enabled !== false }));
  const home = path.join(dir, "account-home");
  try {
    for (const row of antigravityRows) harnesses.setEnabled(row.id, false);
    harnesses.insert({ id: "agy-md-as", kind: "antigravity", label: "a", home, bin: accountBin, env: { AGY_MD_MARK: "account" } });
    harnesses.setEnabled("agy-md-as", true);
    const asAccount = `agy-account models home=${home} mark=account`;

    // Only the account is On: the sweep, and a refresh of the account, run
    // its binary with its env.
    await scheduler.refreshAllModels();
    expect(calls()).toEqual([asAccount]);
    await scheduler.refreshHarnessModels("agy-md-as");
    expect(calls()).toEqual([asAccount, asAccount]);
    expect(discovery.getDiscoveredModels("antigravity").map((m) => m.id)).toEqual(["gemini-9-test"]);

    // With the built-in row On too, that row is the one `agy` runs as.
    harnesses.setEnabled("antigravity", true);
    await scheduler.refreshAllModels();
    expect(calls()).toHaveLength(3);
    expect(calls()[2]).toStartWith("agy-builtin models home=");
    expect(calls()[2]).not.toContain("mark=account");
  } finally {
    harnesses.delete("agy-md-as");
    for (const row of antigravityRows) harnesses.setEnabled(row.id, row.enabled);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    preferences.delete("modelCatalog:kind:antigravity");
    rmSync(dir, { recursive: true, force: true });
    resetAll();
  }
}, 30_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("antigravity: hydrating a legacy flat modelCatalog:kind:antigravity preference normalizes it into grouped base + efforts", async () => {
  resetAll();
  preferences.set(
    "modelCatalog:kind:antigravity",
    JSON.stringify({
      v: 1,
      cliVersion: "1.5.18",
      savedAt: 1,
      models: [
        { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
        { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
      ],
    }),
  );
  try {
    await scheduler.__testing.hydrateFromStore();
    expect(discovery.getDiscoveredModels("antigravity")).toEqual([
      {
        id: "gemini-4-neon",
        label: "Gemini 4 Neon",
        efforts: ["high", "xhigh"],
        antigravity: { effortIds: { high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" } },
      },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    ]);
  } finally {
    preferences.delete("modelCatalog:kind:antigravity");
    resetAll();
  }
});
