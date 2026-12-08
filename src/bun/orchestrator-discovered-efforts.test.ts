// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { plantFakeCodexAppServer } from "./test-codex-app-server.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

/**
 * TEST-5 (docs/plans/add-gpt-6-astra.md) — pins the two bun-side consumers
 * of discovered efforts that IMPL-5 wired up in `orchestrator.ts`/`server.ts`:
 *
 *   - `createTask`'s default-effort computation (orchestrator.ts:3585-3590):
 *     `supportedEfforts(kind, model, getDiscoveredEfforts(kind, model, harness.id))`,
 *     then "kind default if offered, else strongest offered, else null".
 *   - the PATCH `/tasks/:id` null-clear guard (server.ts:3532-3563): same
 *     discovered-then-curated `supportedEfforts` call, still NULL-CLEAR-ONLY
 *     (a non-null effort id is never validated against the set).
 *
 * Discovery itself (`discoverCodex`, `parseCodexModelList`, `getDiscoveredEfforts`'s
 * harness-then-kind lookup) is pinned by agent-discovery.test.ts — this file
 * only proves the two *consumers* read that state correctly, via
 * `refreshKindModels("codex")` + the shared `plantFakeCodexAppServer` stub
 * (see its own doc comment: shared by agent-discovery.test.ts,
 * model-discovery.test.ts and this file).
 *
 * Mirrors src/bun/orchestrator-codex.test.ts's harness (mkdtemp AGETOR_DATA_DIR
 * set before any db.ts import, `isolation: "none"` so no real git worktrees
 * are created in this shared checkout) for the createTask-only cases, and
 * src/bun/agent-models-endpoint.test.ts's harness (startApiServer on a
 * dedicated port, bearer-token fetch) for the PATCH-guard-over-HTTP case.
 */

// db.ts captures AGETOR_DATA_DIR at first import — set before any bun-side
// module is touched (same convention as orchestrator-codex.test.ts /
// task-unread.test.ts). A dedicated port avoids colliding with any other
// test file's server in the same `bun test` run (4597 isn't claimed by any
// existing *-endpoint.test.ts file as of this writing).
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-discovered-efforts-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "4597";

const BASE = "http://127.0.0.1:4597";

let tasks: typeof import("./db.ts").tasks;
let harnesses: typeof import("./db.ts").harnesses;
let createTask: typeof import("./orchestrator.ts").createTask;
let refreshKindModels: typeof import("./agent-discovery.ts").refreshKindModels;
let refreshHarnessTarget: typeof import("./agent-discovery.ts").refreshHarnessTarget;
let discoveryTesting: typeof import("./agent-discovery.ts").__testing;
let server: { stop: () => void } | null = null;
let token: string;
let prevCodexBinEnv: string | undefined;

/** Harness id created by the "second codex harness" section below, torn
 *  down in `afterAll` — mirrors model-discovery.test.ts's
 *  `createdHarnessIds` convention, just scoped to the one row this file
 *  needs rather than a full afterEach sweep. */
const CODEX_2_HARNESS_ID = "codex-2";

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  ({ tasks, harnesses } = await import("./db.ts"));
  ({ createTask } = await import("./orchestrator.ts"));
  const discovery = await import("./agent-discovery.ts");
  refreshKindModels = discovery.refreshKindModels;
  refreshHarnessTarget = discovery.refreshHarnessTarget;
  discoveryTesting = discovery.__testing;
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  token = API_TOKEN;

  // `checkHarness`/`startTask` gate on `harness.enabled`, but neither
  // `createTask` nor the PATCH `/tasks/:id` route this file exercises does
  // (verified by reading both — no `.enabled` read in `createTask`'s body,
  // and server.ts's PATCH handler only reads `.enabled` from the harness
  // PATCH route, not the task one). Both `codex` and `gemini` ship disabled
  // by default (migrations 016 / 037), so this file deliberately does NOT
  // flip them on — it doubles as a pin that a disabled harness still works
  // for task creation and effort-guard editing, only `startTask` gates on
  // enablement.
  prevCodexBinEnv = process.env.AGETOR_CODEX_BIN;
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  discoveryTesting.resetForTests();
  try {
    harnesses.delete(CODEX_2_HARNESS_ID);
  } catch {
    /* best effort — may not exist if the section below never ran */
  }
  if (prevCodexBinEnv === undefined) delete process.env.AGETOR_CODEX_BIN;
  else process.env.AGETOR_CODEX_BIN = prevCodexBinEnv;
  server?.stop?.();
  // Same convention as orchestrator-codex.test.ts / task-unread.test.ts:
  // this file's tasks live in its own throwaway mkdtemp DB, so nothing
  // deletes them individually. `rmTestDataDir` is still the correct call
  // per CLAUDE.md's Persistence rules — it refuses (no-op) whenever
  // agetor.sqlite still lives there (the common case when this file runs
  // standalone, since db.ts opens it here as the first-imported file).
  rmTestDataDir(DATA_DIR);
});

/** Scope an env var override to one async block, restoring it afterwards —
 *  mirrors agent-discovery.test.ts's identically-named local helper (not
 *  exported from that file, so duplicated here rather than reached into). */
async function withEnvOverride(name: string, value: string, run: () => Promise<void>): Promise<void> {
  const prev = process.env[name];
  process.env[name] = value;
  try {
    await run();
  } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

function authedFetch(p: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${BASE}${p}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

/* ── Case 1: discovery empty — createTask falls back to the curated table ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovery empty): unknown model id falls back to gpt-6.1-sol's curated effort set, defaulting to 'high'", async () => {
  discoveryTesting.resetForTests();
  const created = await createTask({
    title: "case1-unknown-model",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.model).toBe("gpt-9-test");
  // supportedEfforts("codex", "gpt-9-test", null) — unknown key falls back to
  // MODEL_EFFORT_SUPPORT.codex[DEFAULT_MODEL.codex] (6.1 Sol's curated set,
  // which includes "high" == DEFAULT_EFFORT.codex).
  expect(created.task.effort).toBe("high");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovery empty): no model given → DEFAULT_MODEL.codex ('gpt-6.1-sol'), effort 'high'", async () => {
  discoveryTesting.resetForTests();
  const created = await createTask({
    title: "case1-no-model",
    prompt: "p",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.model).toBe("gpt-6.1-sol");
  expect(created.task.effort).toBe("high");
});

/* ── Case 2: discovery populated via refreshKindModels("codex") — the
      discovered set wins over the curated fallback ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovered efforts without 'high'): defaults to the strongest offered id, canonical order (medium over low)", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    // The CLI names no default effort here, so the strongest offered id wins.
    pages: [[{ id: "gpt-9-test", efforts: ["low", "medium"], defaultEffort: null }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });

  const created = await createTask({
    title: "case2-no-high",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  // Discovered set {low, medium} filtered into EFFORT_OPTIONS' canonical
  // (highest → lowest) order is [medium, low]; DEFAULT_EFFORT.codex ("high")
  // isn't offered, so the strongest offered id wins.
  expect(created.task.effort).toBe("medium");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovered efforts without 'high'): the CLI's own default effort for the model wins over the strongest offered one", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    pages: [[{ id: "gpt-9-test", efforts: ["low", "medium", "xhigh"], defaultEffort: "medium" }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });
  const created = await createTask({
    title: "case2-cli-default-effort",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  // DEFAULT_EFFORT.codex ("high") isn't offered; the CLI says medium.
  expect(created.task.effort).toBe("medium");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovered efforts including 'high'): the kind default wins when it's among the offered ids", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    pages: [[{ id: "gpt-9-test", efforts: ["low", "high", "ultra"] }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });

  const created = await createTask({
    title: "case2-with-high",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBe("high");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (codex, discovered efforts present): an explicit input.effort is stored verbatim, bypassing the default computation entirely", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    pages: [[{ id: "gpt-9-test", efforts: ["low", "high", "ultra"] }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });

  const created = await createTask({
    title: "case2-explicit-effort",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    effort: "ultra",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBe("ultra");
});

/* ── Case 3: the PATCH /tasks/:id null-clear guard, over real HTTP ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id (codex, discovered efforts): clearing effort (null) is rejected with 400 'cannot be cleared'", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    pages: [[{ id: "gpt-9-test", efforts: ["low", "medium"], defaultEffort: null }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });

  const created = await createTask({
    title: "case3-clear-guard",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);

  const res = await authedFetch(`/tasks/${created.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: null }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe(`effort cannot be cleared for model "gpt-9-test"`);

  // The row itself must be untouched by the rejected patch.
  const stillHas = tasks.get(created.task.id);
  expect(stillHas?.effort).toBe("medium");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id (codex, discovered efforts): a non-null effort id is never validated against the discovered/curated set — 'none' isn't offered anywhere, but the PATCH still succeeds", async () => {
  discoveryTesting.resetForTests();
  const bin = plantFakeCodexAppServer({
    pages: [[{ id: "gpt-9-test", efforts: ["low", "medium"] }]],
  });
  await withEnvOverride("AGETOR_CODEX_BIN", bin, async () => {
    await refreshKindModels("codex");
  });

  const created = await createTask({
    title: "case3-unvalidated-effort",
    prompt: "p",
    agent: "codex",
    model: "gpt-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);

  // PATCH accepts "none" unconditionally — it never validates a non-null
  // effort id against either the discovered set ({low, medium}) or the
  // curated fallback set "gpt-9-test" would otherwise resolve to (now
  // Sol's, {ultra, max, xhigh, high, medium, low, none} — which happens to
  // include "none" too, but that's beside the point: the guard blocks only
  // the null-clear case, not arbitrary non-null ids).
  const res = await authedFetch(`/tasks/${created.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: "none" }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { effort: string | null };
  expect(body.effort).toBe("none");
  expect(tasks.get(created.task.id)?.effort).toBe("none");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id (codex, discovery empty): the curated table alone still blocks a null-clear", async () => {
  discoveryTesting.resetForTests();
  const created = await createTask({
    title: "case3-discovery-empty",
    prompt: "p",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.model).toBe("gpt-6.1-sol");

  const res = await authedFetch(`/tasks/${created.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: null }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe(`effort cannot be cleared for model "gpt-6.1-sol"`);
});

/* ── Case 4: an unlisted gemini model id, no discovery ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (gemini, unlisted model id, no discovery): stores effort null — the intentional post-fix behavior change (was 'high')", async () => {
  discoveryTesting.resetForTests();
  // Neither createTask nor the PATCH route reads harness.enabled (only
  // startTask does — see the beforeAll comment above), so the built-in
  // gemini harness being disabled by default (migration 037) doesn't need
  // to be worked around here.
  const created = await createTask({
    title: "case4-gemini-unlisted",
    prompt: "p",
    agent: "gemini",
    model: "gemini-9-test",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.model).toBe("gemini-9-test");
  // supportedEfforts("gemini", "gemini-9-test", null): unknown key falls
  // back to MODEL_EFFORT_SUPPORT.gemini[DEFAULT_MODEL.gemini], which is []
  // (gemini has no per-invocation effort flag for any curated model) — so
  // `support.length === 0` and createTask stores null, not
  // DEFAULT_EFFORT.gemini. Before this fix, an *unlisted* id read `undefined`
  // from the curated table (failing the old direct `Array.isArray` check)
  // and fell all the way through to DEFAULT_EFFORT.gemini ("high") instead —
  // see orchestrator.ts's "Deliberate side effect" comment on createTask.
  expect(created.task.effort).toBeNull();
});

/* ── Case 5: a second, non-built-in codex harness has its own catalog —
      `createTask`/the PATCH guard must key discovered efforts off
      `harness.id`, not just `kind`, so a custom harness alias doesn't blend
      into (or get blended into by) the built-in "codex" harness's own
      discovered set. ── */

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask + PATCH guard: a second codex harness's own discovered catalog wins over the built-in harness's catalog for the same model id", async () => {
  discoveryTesting.resetForTests();

  // Plant the second harness's own account (its own HOME/CODEX_HOME) and
  // stub app-server, reporting a *different* effort set than the built-in
  // harness will report for the exact same model id ("m1") below — this is
  // what proves the lookup is harness-scoped, not kind-scoped. Inserted once
  // in this file (see CODEX_2_HARNESS_ID / afterAll teardown above) — a
  // duplicate `harnesses.insert` for the same id would violate the table's
  // `id TEXT PRIMARY KEY` constraint, so every assertion about codex-2 lives
  // in this single test.
  const codex2Home = mkdtempSync(path.join(tmpdir(), "agetor-codex2-home-"));
  const codex2Bin = plantFakeCodexAppServer({ pages: [[{ id: "m1", efforts: ["low", "medium"], defaultEffort: null }]] });
  harnesses.insert({
    id: CODEX_2_HARNESS_ID,
    kind: "codex",
    label: "Codex 2",
    home: codex2Home,
    bin: codex2Bin,
    env: { HOME: codex2Home, CODEX_HOME: path.join(codex2Home, ".codex") },
  });
  await refreshHarnessTarget({
    harnessId: CODEX_2_HARNESS_ID,
    kind: "codex",
    env: { HOME: codex2Home, CODEX_HOME: path.join(codex2Home, ".codex") },
    bin: codex2Bin,
  });

  // Populate the *built-in* "codex" harness's kind-level cache under a
  // separate stub reporting a different effort set for the same "m1" id.
  const codex1Bin = plantFakeCodexAppServer({ pages: [[{ id: "m1", efforts: ["low", "high"] }]] });
  await withEnvOverride("AGETOR_CODEX_BIN", codex1Bin, async () => {
    await refreshKindModels("codex");
  });

  // Second harness: discovered {low, medium} — "high" isn't offered, so the
  // strongest offered id (canonical EFFORT_OPTIONS order) wins: "medium".
  const created2 = await createTask({
    title: "case5-codex-2",
    prompt: "p",
    agent: CODEX_2_HARNESS_ID,
    model: "m1",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created2) throw new Error(created2.error);
  expect(created2.task.agent).toBe(CODEX_2_HARNESS_ID);
  expect(created2.task.effort).toBe("medium");

  // Built-in harness: discovered {low, high} — "high" == DEFAULT_EFFORT.codex
  // and is offered, so the kind default wins outright, exactly as case 2
  // above already pins for the kind-level cache alone. This is the same
  // model id ("m1") as the codex-2 task, proving the two harnesses' catalogs
  // don't bleed into each other.
  const created1 = await createTask({
    title: "case5-codex-builtin",
    prompt: "p",
    agent: "codex",
    model: "m1",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created1) throw new Error(created1.error);
  expect(created1.task.agent).toBe("codex");
  expect(created1.task.effort).toBe("high");

  // PATCH null-clear guard, over real HTTP, for the codex-2 task: its
  // harness-scoped discovered set ({low, medium}) is non-empty, so clearing
  // effort must be rejected — mirroring Case 3 above, but proving the guard
  // reads `resolvedHarness?.id` (server.ts), not just `resolvedKind`.
  const res = await authedFetch(`/tasks/${created2.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: null }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe(`effort cannot be cleared for model "m1"`);

  // The row itself must be untouched by the rejected patch.
  const stillHas = tasks.get(created2.task.id);
  expect(stillHas?.effort).toBe("medium");
});

/* ── Case 6: fx 0.0.14 discovered efforts (docs/plans/fx-0.0.14-and-cursor-updates.md
      §3.4 "discovery first") — `parseFxModels` reads `models[].efforts` and
      appends `auto`, and both consumers honour that set exactly as they do
      codex's. `minimax/minimax-m3` is a curated fx row whose curated effort
      set is `[]`, so a discovered set is the only way it can offer efforts:
      that is what makes "discovery wins" observable here. ── */

/** A fake `fx` binary answering `models --json` with an fx 0.0.14 envelope. */
function plantFakeFx0014ModelsBin(models: Array<Record<string, unknown>>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-discovered-efforts-fx-"));
  const bin = path.join(dir, "fx");
  const body = JSON.stringify({ kind: "models", count: models.length, ids: models.map((m) => m.id), models });
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "models" ] && [ "$2" = "--json" ]; then echo '${body}'; exit 0; fi\nexit 1\n`,
    { mode: 0o755 },
  );
  return bin;
}

async function refreshFxWith(models: Array<Record<string, unknown>>): Promise<void> {
  discoveryTesting.resetForTests();
  await withEnvOverride("AGETOR_FX_BIN", plantFakeFx0014ModelsBin(models), async () => {
    await refreshKindModels("fx");
  });
}

const FX_NO_CURATED_EFFORTS = "minimax/minimax-m3";

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (fx, discovery empty): a model whose curated effort set is [] stores effort null", async () => {
  discoveryTesting.resetForTests();
  const created = await createTask({
    title: "case6-fx-curated-empty",
    prompt: "p",
    agent: "fx",
    model: FX_NO_CURATED_EFFORTS,
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (fx, 0.0.14 discovered efforts): the discovered set wins over the curated [] — defaults to DEFAULT_EFFORT.fx ('auto'), which discovery appends", async () => {
  await refreshFxWith([
    { id: FX_NO_CURATED_EFFORTS, name: "MiniMax M3", efforts: ["low", "medium", "high"], fast: false, ultrafast: false },
  ]);
  const created = await createTask({
    title: "case6-fx-discovered",
    prompt: "p",
    agent: "fx",
    model: FX_NO_CURATED_EFFORTS,
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBe("auto");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTask (fx, ids-only ≤0.0.13 envelope): no discovered efforts, so the curated table still decides", async () => {
  discoveryTesting.resetForTests();
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-discovered-efforts-fx-ids-"));
  const bin = path.join(dir, "fx");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ "$1" = "models" ]; then echo '{"ids":["${FX_NO_CURATED_EFFORTS}"]}'; exit 0; fi\nexit 1\n`,
    { mode: 0o755 },
  );
  await withEnvOverride("AGETOR_FX_BIN", bin, async () => {
    await refreshKindModels("fx");
  });
  const created = await createTask({
    title: "case6-fx-ids-only",
    prompt: "p",
    agent: "fx",
    model: FX_NO_CURATED_EFFORTS,
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id (fx, discovery empty): a curated no-effort model allows the null-clear", async () => {
  discoveryTesting.resetForTests();
  const created = await createTask({
    title: "case6-fx-clear-allowed",
    prompt: "p",
    agent: "fx",
    model: FX_NO_CURATED_EFFORTS,
    effort: "auto",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  const res = await authedFetch(`/tasks/${created.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: null }),
  });
  expect(res.status).toBe(200);
  expect(tasks.get(created.task.id)?.effort).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("PATCH /tasks/:id (fx, 0.0.14 discovered efforts): the same model now offers efforts, so the null-clear is rejected", async () => {
  await refreshFxWith([
    { id: FX_NO_CURATED_EFFORTS, name: "MiniMax M3", efforts: ["low", "high"], fast: false, ultrafast: false },
  ]);
  const created = await createTask({
    title: "case6-fx-clear-guard",
    prompt: "p",
    agent: "fx",
    model: FX_NO_CURATED_EFFORTS,
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  expect(created.task.effort).toBe("auto");

  const res = await authedFetch(`/tasks/${created.task.id}`, {
    method: "PATCH",
    body: JSON.stringify({ effort: null }),
  });
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error: string };
  expect(body.error).toBe(`effort cannot be cleared for model "${FX_NO_CURATED_EFFORTS}"`);
  expect(tasks.get(created.task.id)?.effort).toBe("auto");
});
