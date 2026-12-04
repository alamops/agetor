import { test, expect, mock, afterAll, beforeEach, afterEach } from "bun:test";
import type { AgetorClient } from "./api-client.ts";
import type { PipelineRunState, Task, TaskFxRecovery } from "../shared/types.ts";

/**
 * `cmdLs` (commands/ls.ts) reaches for a client via `getClient(flags)`,
 * internally — same mocking idiom `files.test.ts`/`resume.test.ts` use: mock
 * `./context.ts` (for `getClient`) and `./output.ts` (to capture `out()`).
 * `ls.ts`'s `needsCell` helper isn't exported, so this suite drives it
 * indirectly through `cmdLs`'s rendered table and asserts on the "needs"
 * column text of the printed rows — the `c.*` color wrappers are mocked to
 * plain identity functions (mirroring `files.test.ts`) so the printed text
 * has no ANSI codes to strip.
 *
 * Both mocked modules are snapshotted before mocking and restored in
 * `afterAll` — `mock.module` overwrites the module record in place (Bun's
 * documented behavior for already-loaded modules), and other test files in
 * the same `bun test` process import these same modules.
 */

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };

let currentClient: AgetorClient | null = null;
const outputs: string[] = [];

void mock.module("./context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no fake client set for this test");
    return currentClient;
  },
}));

void mock.module("./output.ts", () => ({
  ...realOutputSnapshot,
  c: {
    dim: (s: string) => s,
    bold: (s: string) => s,
    red: (s: string) => s,
    green: (s: string) => s,
    yellow: (s: string) => s,
    cyan: (s: string) => s,
    gray: (s: string) => s,
    magenta: (s: string) => s,
    blue: (s: string) => s,
  },
  out: (msg = "") => {
    outputs.push(msg);
  },
  errln: () => {},
}));

afterAll(() => {
  void mock.module("./context.ts", () => realContextSnapshot);
  void mock.module("./output.ts", () => realOutputSnapshot);
});

const { cmdLs } = await import("./commands/ls.ts");

const flags = { json: false, plain: true, noDaemon: true } as unknown as Parameters<typeof cmdLs>[1];

function pausedFxRecovery(autoResume: TaskFxRecovery["autoResume"] = null): TaskFxRecovery {
  return {
    state: "paused",
    runId: "run-1",
    pausedAt: Date.now(),
    autoResume,
    autoResumeCount: 0,
  };
}

function task(over: Partial<Task>): Task {
  return {
    id: "t1",
    title: "T",
    prompt: "p",
    agent: "fx",
    column: "ready",
    workdir: "/tmp",
    isolation: "none",
    taskType: "task",
    archivedAt: null,
    pendingInteractionCount: 0,
    hasOpenableRun: false,
    ...over,
  } as unknown as Task;
}

function makeClient(tasks: Task[]): AgetorClient {
  return { listTasks: async () => tasks } as unknown as AgetorClient;
}

/** The rendered table is a single multi-line string pushed once via `out()`.
 *  Split into lines (skipping the header) so each test can find "its" row —
 *  every test here uses exactly one task, so the sole data row suffices. */
function dataRowLine(): string {
  expect(outputs).toHaveLength(1);
  const lines = outputs[0]!.split("\n");
  // lines[0] is the header row ("" id title agent column needs).
  expect(lines.length).toBeGreaterThanOrEqual(2);
  return lines[1]!;
}

beforeEach(() => {
  outputs.length = 0;
});

// Real Date.now is monkey-patched (not `spyOn`, to keep this file dependency-
// free) for the countdown-text tests below — always restored in `afterEach`
// so it can never leak into a sibling test/file in the same `bun test`
// process.
const realDateNow = Date.now;
afterEach(() => {
  Date.now = realDateNow;
});

test("needs column: no pending interactions, no fx pause -> empty needs cell", async () => {
  currentClient = makeClient([task({ pendingInteractionCount: 0 })]);
  await cmdLs([], flags);

  const row = dataRowLine();
  // No "!" or "⏸" marker anywhere on the row.
  expect(row).not.toContain("!");
  expect(row).not.toContain("⏸");
});

test("agent column: stack position comes from /harness-stacks, never a /harnesses probe", async () => {
  let harnessesCalled = false;
  let stacksCalled = false;
  currentClient = {
    listTasks: async () => [task({ agent: "acct-b" })],
    listHarnessStacks: async () => {
      stacksCalled = true;
      return {
        stacks: [{
          id: "st1",
          label: "train",
          kind: "claude-code",
          mirrorMode: "full",
          createdAt: 0,
          updatedAt: 0,
          warnings: [],
          members: [
            { harnessId: "acct-a", position: 0, label: "a" },
            { harnessId: "acct-b", position: 1, label: "b" },
          ],
        }],
        limitStates: [],
      } as never;
    },
    listHarnesses: async () => {
      harnessesCalled = true;
      throw new Error("ls must not force the harness probe fan-out");
    },
  } as unknown as AgetorClient;

  await cmdLs([], flags);
  expect(dataRowLine()).toContain("· 2/2");
  expect(stacksCalled).toBe(true);
  expect(harnessesCalled).toBe(false);
});

test("agent column: a one-member stack shows no position suffix (review N1)", async () => {
  currentClient = {
    listTasks: async () => [task({ agent: "acct-a" })],
    listHarnessStacks: async () => ({
      stacks: [{
        id: "st1",
        label: "train",
        kind: "claude-code",
        mirrorMode: "full",
        createdAt: 0,
        updatedAt: 0,
        warnings: [],
        members: [{ harnessId: "acct-a", position: 0, label: "a" }],
      }],
      limitStates: [],
    }) as never,
  } as unknown as AgetorClient;

  await cmdLs([], flags);
  expect(dataRowLine()).toContain("acct-a");
  expect(dataRowLine()).not.toContain("1/1");
  expect(dataRowLine()).not.toContain("·");
});

test("needs column: pendingInteractionCount only -> '! N', no pause hint", async () => {
  currentClient = makeClient([task({ pendingInteractionCount: 3 })]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("! 3");
  expect(row).not.toContain("⏸");
});

test("needs column: fx task paused, no auto-resume timer -> '⏸ paused'", async () => {
  currentClient = makeClient([
    task({ agent: "fx", column: "ready", fxRecovery: pausedFxRecovery(null) }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("⏸ paused");
  expect(row).not.toContain("⏸ auto");
  expect(row).not.toContain("!");
});

test("needs column: fx task paused with a pending auto-resume timer -> '⏸ auto m:ss'", async () => {
  const now = 1_000_000;
  Date.now = () => now;
  currentClient = makeClient([
    task({
      agent: "fx",
      column: "ready",
      fxRecovery: pausedFxRecovery({ at: now + 118_000, attempt: 1, max: 3, delaySec: 120 }),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  // 118s remaining -> 1:58 (fxAutoResumeCountdownText: floor(118/60)=1, 118%60=58).
  expect(row).toContain("⏸ auto 1:58");
  expect(row).not.toContain("⏸ paused");
});

test("needs column: '0:07' just under a minute remaining, seconds zero-padded", async () => {
  const now = 1_000_000;
  Date.now = () => now;
  currentClient = makeClient([
    task({
      agent: "fx",
      column: "ready",
      fxRecovery: pausedFxRecovery({ at: now + 7_000, attempt: 2, max: 3, delaySec: 120 }),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("⏸ auto 0:07");
});

test("needs column: pendingInteractionCount AND paused (no timer) -> '! N ⏸ paused', space-joined", async () => {
  currentClient = makeClient([
    task({
      agent: "fx",
      column: "ready",
      pendingInteractionCount: 2,
      fxRecovery: pausedFxRecovery(null),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("! 2 ⏸ paused");
});

test("needs column: pendingInteractionCount AND paused-with-timer -> '! N ⏸ auto m:ss', space-joined", async () => {
  const now = 1_000_000;
  Date.now = () => now;
  currentClient = makeClient([
    task({
      agent: "fx",
      column: "ready",
      pendingInteractionCount: 1,
      fxRecovery: pausedFxRecovery({ at: now + 65_000, attempt: 1, max: 3, delaySec: 120 }),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("! 1 ⏸ auto 1:05");
});

test("needs column: fxRecovery paused but column is 'running' -> isTaskFxPaused is false, no pause hint (matches the board card's own gate)", async () => {
  currentClient = makeClient([
    task({ agent: "fx", column: "running", fxRecovery: pausedFxRecovery(null) }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).not.toContain("⏸");
});

test("needs column: fxRecovery null -> no pause hint", async () => {
  currentClient = makeClient([task({ agent: "fx", column: "ready", fxRecovery: null })]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).not.toContain("⏸");
});

test("needs column: fxRecovery undefined (legacy fixture, field never set) -> no pause hint", async () => {
  currentClient = makeClient([task({ agent: "fx", column: "ready" })]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).not.toContain("⏸");
});

// Code-review check (the "⏸ is double-width in most terminals" finding that
// required a `pauseW` fix in the TUI's `Dashboard.tsx`): `table()` pads every
// column using a plain, non-wcwidth-aware `.length`, which under-measures a
// row's own "needs" text by one cell whenever the pause glyph is present.
// Unlike the TUI's fixed-width row, that miscount has nothing to overflow
// into here — "needs" is the table's LAST column (`table()`'s `fmt()`
// immediately `.trimEnd()`s its padding) and the title column's budget
// (`truncate(t.title, 44)`) is a fixed constant, not derived from the needs
// cell's width the way the TUI row's `titleMax` is. These two tests pin
// that: alignment of every column BEFORE "needs" holds regardless of the
// glyph, and the countdown text itself is never chopped short.
test("needs column: table alignment before 'needs' is unaffected by the pause hint's double-width ⏸ glyph — 'needs' is the table's last, trimmed column", async () => {
  const now = 1_000_000;
  Date.now = () => now;
  currentClient = makeClient([
    task({ id: "aaaa1111", title: "No hint", agent: "fx", column: "ready" }),
    task({
      id: "bbbb2222",
      title: "Has hint",
      agent: "fx",
      column: "ready",
      fxRecovery: pausedFxRecovery({ at: now + 65_000, attempt: 1, max: 3, delaySec: 120 }),
    }),
  ]);
  await cmdLs([], flags);

  expect(outputs).toHaveLength(1);
  const lines = outputs[0]!.split("\n");
  expect(lines.length).toBe(3); // header + 2 rows
  const [, rowA, rowB] = lines;
  // The "column" cell ("ready") must start at the same character offset on
  // both rows — the pause hint lives only in the trailing "needs" column, so
  // its (miscounted) width must never shift anything that precedes it.
  const colIdxA = rowA!.indexOf("ready");
  const colIdxB = rowB!.indexOf("ready");
  expect(colIdxA).toBeGreaterThan(0);
  expect(colIdxA).toBe(colIdxB);
  // The countdown text itself renders in full — not chopped short the way an
  // undercounted width budget chopped Dashboard.tsx's TaskRow countdown.
  expect(rowB).toContain("⏸ auto 1:05");
});

test("needs column: a long title truncates identically with or without the pause hint present — the title budget (fixed 44 chars) never consults the needs cell's width", async () => {
  const now = 1_000_000;
  Date.now = () => now;
  const longTitle = "X".repeat(60);
  currentClient = makeClient([
    task({
      id: "cccc3333",
      title: longTitle,
      agent: "fx",
      column: "ready",
      fxRecovery: pausedFxRecovery({ at: now + 65_000, attempt: 1, max: 3, delaySec: 120 }),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  // truncate(s, 44): 43 chars kept + an ellipsis, unchanged whether or not
  // the row also carries a pause hint.
  expect(row).toContain("X".repeat(43) + "…");
  expect(row).not.toContain("X".repeat(44));
  expect(row).toContain("⏸ auto 1:05");
});

// ── agent / profile columns (docs/plans/task-details-agent-row.md D5) ─────
// The `agent` column always shows the raw harness id; a separate `profile`
// column shows the bound agent profile's snapshot name, or `-` when unbound.

test("agent/profile columns: a task with no agent profile shows the harness id in 'agent' and '-' in 'profile'", async () => {
  currentClient = makeClient([task({ agent: "claude-code" })]);
  await cmdLs([], flags);

  expect(outputs).toHaveLength(1);
  const lines = outputs[0]!.split("\n");
  const header = lines[0]!;
  const row = lines[1]!;
  expect(header).toContain("profile");
  expect(row).toContain("claude-code");

  // Columns are fixed-width and left-aligned, so a column's header text and
  // every row's cell text start at the same character offset — slice the
  // row there and take up to the next column boundary (2+ spaces) to read
  // the "profile" cell in isolation, rather than a bare `toContain("-")`
  // that any row (e.g. the id column's dashes-free hex, or padding) could
  // satisfy regardless of what the profile column actually renders.
  const profileColStart = header.indexOf("profile");
  expect(profileColStart).toBeGreaterThan(-1);
  const profileCell = row.slice(profileColStart).split(/\s{2,}/)[0]!.trim();
  expect(profileCell).toBe("-");
  // Cross-checked against the name the sibling "bound" test below asserts
  // renders for an actually-bound task — an unbound row must never show it.
  expect(row).not.toContain("Reviewer");
});

test("agent/profile columns: a task bound to an agent profile shows the harness id in 'agent' and the profile's snapshot name in 'profile'", async () => {
  currentClient = makeClient([
    task({
      agent: "claude-code",
      agentProfileId: "prof-1",
      agentProfile: {
        id: "prof-1",
        name: "Reviewer",
        harness: "claude-code",
        harnessKind: "claude-code",
        harnessLabel: "claude-code",
        model: "opus-5",
        effort: null,
        mode: null,
        speed: "off",
        maxMode: false,
        instructions: "",
        skills: [],
        capturedAt: 0,
      },
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("claude-code");
  expect(row).toContain("Reviewer");
});

// ── pipeline step hiding + blocked-run "needs" hint (docs/plans/pipelines.md
// §3 D11/T7) — GET /tasks also returns hidden step tasks (pipelineParentId
// set); `ls` hides them by default like the board/TUI, and a parent task's
// blocked run extends the "needs" cell the same way the fx-pause hint does.

function pipelineRun(overrides: Partial<PipelineRunState> = {}): PipelineRunState {
  return {
    pipelineId: "pipe-1",
    pipelineName: "Bug fix flow",
    snapshot: {
      graph: {
        steps: [
          { id: "s1", name: "Investigate", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
          { id: "s2", name: "Fix", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
          { id: "s3", name: "Verify", instructions: "", agentProfileId: null, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" },
        ],
        edges: [],
        startStepId: "s1",
      },
      maxSteps: 25,
      profiles: {},
      capturedAt: 0,
    },
    status: "blocked",
    active: [{ stepId: "s2", taskId: "step-task-1", seq: 2 }],
    joins: {},
    blocked: [{ taskId: "step-task-1", stepId: "s2", kind: "handoff-missing", message: "no <handoff> block found" }],
    history: [
      { seq: 1, stepId: "s1", taskId: "step-task-0", startedAt: 0, endedAt: 1, outcome: "succeeded", handoff: null, nextStepIds: ["s2"] },
    ],
    stepCount: 2,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  };
}

test("cmdLs: hides pipeline step tasks (pipelineParentId set) by default", async () => {
  currentClient = makeClient([
    task({ id: "parent01", title: "Parent" }),
    task({ id: "stepaaaa", title: "Step", pipelineParentId: "parent01" }),
  ]);
  await cmdLs([], flags);

  expect(outputs).toHaveLength(1);
  const lines = outputs[0]!.split("\n");
  expect(lines.length).toBe(2); // header + only the parent row
  expect(lines[1]).toContain("Parent");
  expect(lines[1]).not.toContain("Step");
});

test("cmdLs --steps: also lists pipeline step tasks — `↳ `-prefixed title, parent short id in the needs cell; the parent row gets the `»` glyph", async () => {
  currentClient = makeClient([
    task({ id: "parent01", title: "Parent", pipelineId: "pipe-1" }),
    task({ id: "stepaaaa", title: "Step", pipelineParentId: "parent01" }),
  ]);
  await cmdLs(["--steps"], flags);

  expect(outputs).toHaveLength(1);
  const lines = outputs[0]!.split("\n");
  expect(lines.length).toBe(3); // header + both rows
  const parentRow = lines.find((l) => l.includes("parent01"))!;
  const stepRow = lines.find((l) => l.includes("stepaaaa"))!;
  expect(parentRow.trimStart().startsWith("»")).toBe(true);
  expect(parentRow).not.toContain("↳");
  expect(stepRow).toContain("↳ Step");
  expect(stepRow).toContain("step of parent01");
  expect(stepRow.trimStart().startsWith("○")).toBe(true); // a step keeps its own column glyph
});

test("cmdLs: helper tasks are hidden by default, and --steps marks them as helpers, never as steps", async () => {
  const rows = [
    task({ id: "parent01", title: "Parent", pipelineId: "pipe-1" }),
    task({
      id: "helpaaaa",
      title: "Review",
      pipelineParentId: "parent01",
      pipelineStepId: null,
      helperOfTaskId: "stepaaaa-1234",
    }),
  ];
  currentClient = makeClient(rows);
  await cmdLs([], flags);
  expect(outputs[0]!.split("\n").length).toBe(2); // header + only the parent row

  outputs.length = 0;
  await cmdLs(["--steps"], flags);
  const helperRow = outputs[0]!.split("\n").find((l) => l.includes("helpaaaa"))!;
  expect(helperRow).toContain("↳ Review");
  expect(helperRow).toContain("helper of stepaaaa");
  expect(helperRow).not.toContain("step of");
});

test("cmdLs: a plain task keeps its column glyph (no `»`) and no `↳`", async () => {
  currentClient = makeClient([task({ id: "t1", title: "Plain", column: "running" })]);
  await cmdLs([], flags);
  const row = dataRowLine();
  expect(row.trimStart().startsWith("▸")).toBe(true);
  expect(row).not.toContain("↳");
  expect(row).not.toContain("step of");
});

test("needs column: a pipeline (parent) task whose run is blocked shows 'pipeline blocked · <progress>'", async () => {
  currentClient = makeClient([
    task({ pipelineId: "pipe-1", pipelineRun: pipelineRun({ status: "blocked" }) }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("pipeline blocked · 1/3 · Fix");
});

test("needs column: a pipeline (parent) task whose run is running (not blocked) shows no pipeline hint", async () => {
  currentClient = makeClient([
    task({ pipelineId: "pipe-1", pipelineRun: pipelineRun({ status: "running", blocked: [] }) }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).not.toContain("pipeline");
});

test("needs column: pendingInteractionCount AND a blocked pipeline run -> space-joined", async () => {
  currentClient = makeClient([
    task({
      pendingInteractionCount: 1,
      pipelineId: "pipe-1",
      pipelineRun: pipelineRun({ status: "blocked" }),
    }),
  ]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).toContain("! 1 pipeline blocked · 1/3 · Fix");
});

test("needs column: a plain (non-pipeline) task's null pipelineId never shows a pipeline hint even with pipelineRun set (defensive)", async () => {
  currentClient = makeClient([task({ pipelineId: null, pipelineRun: pipelineRun({ status: "blocked" }) })]);
  await cmdLs([], flags);

  const row = dataRowLine();
  expect(row).not.toContain("pipeline");
});

test("--repo matches a multi task's selected repositories, not just its workspace workdir", async () => {
  const multi = task({
    id: "multi001",
    title: "Cross-repo",
    // The workspace root is what `workdir` holds — it names neither repo.
    workdir: "/data/worktrees/multi001",
    repositories: [
      "/src/frontend",
      "/src/backend",
    ].map((p) => ({
      path: p,
      name: p.split("/").pop()!,
      branch: "feature/auth",
      branchSource: "created" as const,
      worktreePath: null,
      baseRef: null,
      checkoutBranch: null,
      prUrl: null,
    })),
  } as unknown as Partial<Task>);
  currentClient = makeClient([multi]);

  await cmdLs(["--repo", "backend"], flags);
  expect(dataRowLine()).toContain("Cross-repo");
  expect(outputs[0]).toContain("2 repos");

  outputs.length = 0;
  await cmdLs(["--repo", "nope"], flags);
  expect(outputs).toEqual(["no matching tasks"]);
});

test("--search matches a multi task's per-repository branch and checkout (review S13)", async () => {
  const multi = task({
    id: "multi002",
    title: "Cross-repo search",
    workdir: "/data/worktrees/multi002",
    branch: null,
    checkoutBranch: null,
    repositories: [
      { path: "/src/frontend", name: "frontend", branch: "feature/auth-ui", branchSource: "created" as const, worktreePath: null, baseRef: null, checkoutBranch: "implement/drift", prUrl: null },
      { path: "/src/backend", name: "backend", branch: "feature/auth-api", branchSource: "created" as const, worktreePath: null, baseRef: null, checkoutBranch: null, prUrl: null },
    ],
  } as unknown as Partial<Task>);
  currentClient = makeClient([multi]);

  await cmdLs(["--search", "auth-api"], flags);
  expect(dataRowLine()).toContain("Cross-repo search");

  outputs.length = 0;
  await cmdLs(["--search", "implement/drift"], flags);
  expect(dataRowLine()).toContain("Cross-repo search");

  outputs.length = 0;
  await cmdLs(["--search", "no-such-branch"], flags);
  expect(outputs).toEqual(["no matching tasks"]);
});

test("a multi task left with one repository still shows its repository count (round 15)", async () => {
  const multi = task({
    id: "multi003",
    title: "Down to one",
    workdir: "/data/worktrees/multi003",
    multiRepo: true,
    repositories: [
      { path: "/src/backend", name: "backend", branch: "feature/a", branchSource: "created" as const, worktreePath: null, baseRef: null, checkoutBranch: null, prUrl: null },
    ],
  } as unknown as Partial<Task>);
  const single = task({
    id: "single01",
    title: "Plain",
    multiRepo: false,
    repositories: [
      { path: "/repo", name: "repo", branch: null, branchSource: "created" as const, worktreePath: null, baseRef: null, checkoutBranch: null, prUrl: null },
    ],
  } as unknown as Partial<Task>);
  currentClient = makeClient([multi, single]);
  await cmdLs([], flags);
  const text = outputs.join("\n");
  expect(text).toContain("1 repo");
  expect(text).not.toContain("1 repos");
  expect(outputs.filter((l) => l.includes(" repo")).length).toBe(1);
});

test("archive flags pick the server-side filter: exclude by default, only for --archived, include for --all", async () => {
  const seen: unknown[] = [];
  currentClient = {
    listTasks: async (opts?: unknown) => {
      seen.push(opts);
      return [];
    },
  } as unknown as AgetorClient;
  await cmdLs([], flags);
  await cmdLs(["--archived"], flags);
  await cmdLs(["--all"], flags);
  expect(seen).toEqual([{ archived: "exclude" }, { archived: "only" }, { archived: "include" }]);
});

test("an older core that ignores ?archived= still gets the client-side archive filter", async () => {
  currentClient = makeClient([task({ id: "live-task-0001", title: "live one" }), task({ id: "arch-task-0002", title: "gone one", archivedAt: 5 })]);
  await cmdLs([], flags);
  expect(outputs.join("\n")).toContain("live one");
  expect(outputs.join("\n")).not.toContain("gone one");
});
