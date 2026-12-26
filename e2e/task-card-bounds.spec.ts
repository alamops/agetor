import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type E2EBackend, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { checkBoardCards, type CardCheckResult } from "./card-checks";
import { newStep } from "../src/shared/pipeline.ts";
import type { PipelineRunState, PipelineStepRecord, Task, TaskDelta } from "../src/shared/types.ts";
import { showTaskFilters } from "./launch-helpers";

/**
 * Guardrail for the kanban `TaskCard` (layout C1, docs/architecture/task-card.md):
 * every child of every card stays inside the card, in every state, in light and
 * dark, in Chromium and WebKit (the `webkit` project, playwright.config.ts).
 *
 * It drives the REAL board. Each state is a real task created over the API
 * (`isolation: "none"`, a temp dir: no git, no worktree, no agent), and the
 * board's `GET /tasks` response is merged with fixture fields for the
 * server-managed state a fake run would otherwise need: pipeline run, counts,
 * stack state, pending interactions, unread, archive. The producers of those
 * fields have their own specs (todo-progress, sent-files, fx-recovery,
 * pipelines-run, harness-stack-swap, unread-indicator).
 *
 * The strings are the worst cases from the design gate: a 128-character title,
 * a 25-character profile name, a 31-character model id, a 26- and a
 * 68-character pipeline name, a 60-character step name. They are synthetic.
 *
 * Checks live in `./card-checks.ts` (bounds, row spill, sibling overlap,
 * squeezed text, uncut hat and title, 24x24 targets, aria-labels, nested
 * buttons, contrast >= 4.5:1). Each state is screenshotted to
 * `test-results/task-card-bounds/<browser>-<theme>-<state>.png` and attached.
 */

test.describe.configure({ mode: "serial" });

// The board polls `GET /tasks` every 2 s, so a merge handler can be mid-fetch
// when the test ends; closing the page under it hangs the context teardown.
test.afterEach(async ({ page, request, backend }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
  // Other files share this backend, and the app opens on a project when there is one.
  const headers = { authorization: `Bearer ${backend.apiToken}` };
  const left = (await (await request.get(`${backend.apiBase}/crews`, { headers })).json()) as { id: string; name: string }[];
  for (const c of left.filter((c) => c.name.startsWith("Bounds "))) await request.delete(`${backend.apiBase}/crews/${c.id}`, { headers });
});

const LONG_TITLE =
  "Refactor src/mainview/components/kanban/TaskCard.tsx so the pipeline hat, chips and action row never overflow the narrow card".slice(0, 128);
const PROFILE_25 = "Exemplars Helper (Cursor)";
const MODEL_LONG = "opencode-go/deepseek-v4.1-flash";
const PIPE_26 = "My Implementation Pipeline";
const PIPE_LONG = "Implementation Pipeline With A Very Long Descriptive Name (No Video)";
const STEP_60 = "Code Review against the investigation brief and grill record";
const WORKDIR = "/Users/me/Projects/acme";

const STEPS = Array.from({ length: 10 }, (_, i) => newStep({ id: `s${i + 1}`, name: i === 2 ? "Implementing" : i === 5 ? STEP_60 : `Step ${i + 1}` }));
const rec = (seq: number, stepId: string, outcome: PipelineStepRecord["outcome"] = "succeeded", taskId: string | null = `t${seq}`): PipelineStepRecord => ({
  seq, stepId, taskId, startedAt: seq, endedAt: outcome ? seq + 1 : null, outcome, handoff: null, nextStepIds: [],
});
function run(over: Partial<PipelineRunState>): PipelineRunState {
  return {
    pipelineId: "pipe-1",
    pipelineName: PIPE_26,
    snapshot: { graph: { steps: STEPS, edges: [], startStepId: "s1" }, maxSteps: 25, profiles: {}, capturedAt: 1 },
    status: "running",
    active: [],
    joins: {},
    blocked: [],
    history: [],
    stepCount: 0,
    startedAt: 0,
    endedAt: null,
    ...over,
  };
}
const LOOP_IDS = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s6", "s6", "s9"];
const loopHistory = () => LOOP_IDS.map((id, i) => rec(i + 1, id));

const ALL_COUNTS: Partial<Task> = {
  runningSubagents: 3,
  openTerminalCount: 2,
  todoProgress: { completed: 7, total: 12 },
  sentFiles: ["/tmp/a/report.md", "/tmp/a/notes.md", "/tmp/b.png", "/tmp/c.txt"].map((p, i) => ({
    path: p, size: 1, mediaType: null, isImage: false, sentAt: i + 1, runId: "r1",
  })),
  fxRecovery: { state: "paused", runId: "r1", pausedAt: 1, autoResume: { at: Date.now() + 5 * 60_000, attempt: 1, max: 3, delaySec: 300 }, autoResumeCount: 0 } as Task["fxRecovery"],
};
const STACK = (over: Record<string, unknown> = {}) => ({
  harnessState: { stackId: "stack-x", position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null, ...over } as unknown as Task["harnessState"],
});
// One unbroken word: the identity line must cut it, never let it run out.
const PROFILE_UNBROKEN = "ExemplarsHelperCursorProfileWithNoSpacesAnywhereInItsName";
const PROFILE = { id: "p", name: PROFILE_25, harness: "claude-code", harnessKind: "cursor", harnessLabel: "Cursor", model: MODEL_LONG, effort: null, mode: "auto" } as unknown as Task["agentProfile"];

/** One entry per state: the title it is seeded under, and the fields merged
 *  into the `GET /tasks` row. */
const STATES: { key: string; patch: Partial<Task> }[] = [
  { key: "backlog", patch: { title: "Fix login redirect loop", prompt: "The login page sends the user back to itself after a successful sign-in when the session cookie is set on a subdomain.", model: "opus-5.5", mode: "auto", workdir: `${WORKDIR}/web-dashboard`, branch: null, baseRef: "a1b2c3d4" } },
  { key: "ready-worst", patch: { title: LONG_TITLE, taskType: "bug", column: "ready", agentProfile: PROFILE, model: MODEL_LONG, mode: "auto", ...ALL_COUNTS, ...STACK(), workdir: `${WORKDIR}/agetor-companion-mobile-app`, branch: "agetor/1f2e3d4c-refactor-taskcard-so-the-pipeline-hat-chips", checkoutBranch: "main", branchSource: "existing", baseRef: "a1b2c3d4", prompt: "Every child of the card must stay inside the card box in every state, with the longest names we have seen in a real database." } },
  { key: "identity-unbroken", patch: { title: "Long unbroken profile name", column: "ready", agentProfile: { ...PROFILE!, name: PROFILE_UNBROKEN } as Task["agentProfile"], model: MODEL_LONG, mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "fix/identity-unbroken", baseRef: "a1b2c3d4" } },
  // Waits in its project's line, with an earlier run to open: two buttons and `⋯`.
  { key: "waiting", patch: { title: LONG_TITLE, column: "ready", crewQueuedAt: 5, hasOpenableRun: true, runId: "run-6", agentProfile: PROFILE, model: MODEL_LONG, mode: "auto", ...ALL_COUNTS, ...STACK(), workdir: `${WORKDIR}/agetor`, branch: "fix/agetor-card-ui-improvement", baseRef: "a1b2c3d4" } },
  { key: "start-error", patch: { title: "Update the outdated packages", column: "ready", crewStartError: "The branch release no longer exists in storefront-api", model: "opus-5.5", mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "chore/update-packages", baseRef: "a1b2c3d4" } },
  { key: "held", patch: { title: "Update the outdated packages", column: "backlog", runId: null, crewReason: "One clear job", crewHeld: "outside", model: "opus-5.5", mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "chore/update-packages", baseRef: "a1b2c3d4" } },
  { key: "running", patch: { title: "Spike: can WKWebView lay out the card like Chromium?", taskType: "spike", column: "running", runId: "run-1", hasOpenableRun: true, model: "opus-5.5", mode: "auto", runningSubagents: 3, todoProgress: { completed: 7, total: 12 }, ...STACK({ scheduledSwitch: { requestedAt: 1 }, count: 1 }), workdir: `${WORKDIR}/agetor`, branch: "agetor/9a8b7c6d-spike-wkwebview-layout", baseRef: "a1b2c3d4" } },
  { key: "awaiting", patch: { title: LONG_TITLE, column: "running", pendingInteractionCount: 12, unread: true, agentProfile: PROFILE, model: MODEL_LONG, mode: "auto", ...ALL_COUNTS, ...STACK({ position: 1 }), workdir: `${WORKDIR}/agetor`, branch: "fix/agetor-card-ui-improvement", baseRef: "a1b2c3d4", prompt: "The agent asked twelve questions about the layout contract and is waiting for your answers before it continues." } },
  // An awaiting task in Review: Answer (N) + Done + `⋯` share the 233 px row.
  { key: "awaiting-review", patch: { title: "Answer the layout questions before marking this done", column: "review", pendingInteractionCount: 12, hasOpenableRun: true, runId: "run-5", model: "opus-5.5", mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "fix/awaiting-in-review", baseRef: "a1b2c3d4" } },
  { key: "review", patch: { title: "Add keyboard dragging between board columns", column: "review", hasOpenableRun: true, runId: "run-2", model: "gpt-6-codex", mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "feature/keyboard-drag-between-columns", checkoutBranch: "other-branch", baseRef: "a1b2c3d4", prompt: "Space picks the card up, the arrow keys move it to the next column, and Escape puts it back." } },
  { key: "done", patch: { title: "Dark-mode Done button looks like a hole", taskType: "bug", column: "done", hasOpenableRun: true, runId: "run-3", model: "sonnet-5.5", mode: "plan", workdir: `${WORKDIR}/agetor`, branch: "fix/done-button-dark", baseRef: "a1b2c3d4" } },
  { key: "archived", patch: { title: "Old experiment with a wider board column", column: "done", archivedAt: 1_700_000_000_000, hasOpenableRun: true, runId: "run-4", workdir: `${WORKDIR}/agetor`, branch: "spike/wider-columns", baseRef: "a1b2c3d4" } },
  { key: "multi-repo", patch: { title: "Rename the shared task type across the API, web and mobile apps", multiRepo: true, repositories: [{ path: "/p/api-gateway", name: "api-gateway", branch: "b", branchSource: "created", worktreePath: "/w/api-gateway", baseRef: null, checkoutBranch: null, prUrl: null }, { path: "/p/web-dashboard", name: "web-dashboard", branch: "b", branchSource: "created", worktreePath: "/w/web-dashboard", baseRef: null, checkoutBranch: null, prUrl: null }, { path: "/p/mobile-companion", name: "mobile-companion", branch: "b", branchSource: "created", worktreePath: "/w/mobile-companion", baseRef: null, checkoutBranch: null, prUrl: null }], model: "opus-5.5", mode: "auto" } },
  { key: "screenshot-markdown", patch: { title: "Acme Sync - Keep the inbox watched for the whole session", column: "review", hasOpenableRun: true, prompt: "# Spec — keep the inbox watched\n| Field | Value |\n| --- | --- |\n| Owner | me |\n\n```bash\nrm -rf /\n```\n\nAgents miss **peer messages** between turns because nothing watches the [inbox](https://example.com) while idle.", workdir: `${WORKDIR}/acme-sync`, branch: "feature/acme-sync-inbox-session-watch", baseRef: "a1b2c3d4" } },
  { key: "pipe-running", patch: { title: LONG_TITLE, column: "running", unread: true, pipelineId: "pipe-1", pipelineRun: run({ pipelineName: PIPE_LONG, status: "running", history: [rec(1, "s1"), rec(2, "s2"), rec(3, "s3", null)], active: [{ stepId: "s3", taskId: "t3", seq: 3 }] }), model: MODEL_LONG, mode: "auto", ...ALL_COUNTS, ...STACK(), workdir: `${WORKDIR}/agetor`, branch: "fix/agetor-card-ui-improvement", baseRef: "a1b2c3d4", hasOpenableRun: false } },
  { key: "pipe-gate", patch: { title: "Ship the inbox watcher behind a setting", column: "review", pipelineId: "pipe-1", pipelineRun: run({ status: "review", history: [...[1, 2, 3, 4, 5].map((n) => rec(n, `s${n}`)), rec(6, "s6", null, null)], humanSteps: [{ stepId: "s6", seq: 6, startedAt: 6, arrivals: [] }] }), model: "opus-5.5", mode: "auto", ...STACK(), workdir: `${WORKDIR}/acme-sync`, branch: "feature/acme-sync-inbox-session-watch", baseRef: "a1b2c3d4" } },
  { key: "pipe-done", patch: { title: "Acme Sync - Keep the inbox watched for the whole session", column: "review", pipelineId: "pipe-1", pipelineRun: run({ pipelineName: "Zebra Pipeline (No Audio)", status: "done", history: loopHistory() }), model: "opus-5.5", mode: "auto", ...STACK(), workdir: `${WORKDIR}/acme-sync`, branch: "feature/acme-sync-inbox-session-watch", checkoutBranch: "main", baseRef: "a1b2c3d4" } },
  { key: "pipe-blocked", patch: { title: "Bug fix flow for the drag-and-drop regression", taskType: "bug", column: "blocked", pipelineId: "pipe-1", pipelineRun: run({ status: "blocked", history: [rec(1, "s1"), rec(2, "s2"), rec(3, "s3"), rec(4, "s4", null)], active: [{ stepId: "s4", taskId: "t4", seq: 4 }], blocked: [{ taskId: "t4", stepId: "s4", kind: "handoff-missing", message: "Bug Fix ended without a handoff" }] }), model: "opus-5.5", mode: "auto", workdir: `${WORKDIR}/agetor`, branch: "fix/drag-drop-same-column", baseRef: "a1b2c3d4" } },
];

const OUT_DIR = path.join("test-results", "task-card-bounds");

interface Seeded {
  byId: Map<string, string>;
  crew: { id: string; name: string };
}

/** A project with one task per state. */
async function seed(request: import("@playwright/test").APIRequestContext, backend: E2EBackend): Promise<Seeded> {
  const byId = new Map<string, string>();
  const suffix = randomUUID().slice(0, 8);
  const headers = { authorization: `Bearer ${backend.apiToken}` };
  expect((await request.post(`${backend.apiBase}/projects`, { headers, data: { path: tmpdir(), name: "tmp" } })).ok()).toBe(true);
  const made = await request.post(`${backend.apiBase}/crews`, { headers, data: { leadOff: false, name: `Bounds ${suffix}`, folders: [{ path: tmpdir() }] } });
  expect(made.ok(), `POST /crews -> ${made.status()}`).toBe(true);
  const crew = (await made.json()) as Seeded["crew"];
  for (const s of STATES) {
    const res = await request.post(`${backend.apiBase}/tasks`, {
      headers,
      data: { crewId: crew.id, title: `bounds ${s.key} ${suffix}`, prompt: "seed", isolation: "none", workdir: tmpdir(), agent: "claude-code" },
    });
    expect(res.ok(), `POST /tasks (${s.key}) -> ${res.status()}`).toBeTruthy();
    byId.set(((await res.json()) as { id: string }).id, s.key);
  }
  return { byId, crew };
}

async function mergeFixtures(page: Page, backend: E2EBackend, byId: Map<string, string>): Promise<void> {
  const patches = new Map(STATES.map((s) => [s.key, s.patch]));
  // The board poll adds `?archived=exclude&keep=…` (core-responsiveness.md),
  // so match the list path with or without a query.
  await page.route((u) => u.href.split("?")[0] === `${backend.apiBase}/tasks`, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    // The board asks for `?delta=1`: a delta answer carries the changed rows in
    // `tasks` (all of them on a snapshot); a bare array is the legacy full list.
    const body = (await response.json()) as Task[] | TaskDelta;
    const merge = (rows: Task[]) => rows.map((t) => {
      const key = byId.get(t.id);
      return key ? { ...t, ...patches.get(key) } : t;
    });
    await route.fulfill({ response, json: Array.isArray(body) ? merge(body) : { ...body, tasks: merge(body.tasks) } });
  });
}

function report(results: CardCheckResult[], byId: Map<string, string>): string {
  return results
    .filter((r) => r.fails.length > 0)
    .map((r) => `[${r.theme}] ${byId.get(r.taskId) ?? r.taskId}:\n  - ${r.fails.join("\n  - ")}`)
    .join("\n");
}

// The checker itself: a long unbroken identity name whose text runs out of its
// block must fail, even though every element box fits; the same name in a
// `truncate` span (clipped by design) must pass.
test("the checker flags text that overflows its block, not text a truncate span clips", async ({ page }) => {
  const card = (key: string, identityClass: string) =>
    `<div data-task-id="${key}" style="width:233px;padding:8px;overflow:hidden;background:#fff;color:#111;font:11px/16px system-ui">` +
    `<div data-part="identity" style="${identityClass}">${PROFILE_UNBROKEN}</div></div>`;
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:#fff"><div style="width:260px">` +
      card("spill", "") +
      card("clipped", "overflow:hidden;text-overflow:ellipsis;white-space:nowrap") +
      `</div></body></html>`,
  );
  const results = await page.evaluate(checkBoardCards);
  const spill = results.find((r) => r.taskId === "spill")!;
  const clipped = results.find((r) => r.taskId === "clipped")!;
  expect(spill.fails.join("\n")).toContain("text outside the card");
  expect(spill.fails.join("\n")).toContain("text spills out of its row");
  expect(clipped.fails).toEqual([]);
});

for (const theme of ["light", "dark"] as const) {
  test(`every card state stays inside its card — ${theme}`, async ({ page, request, backend, browserName }, testInfo) => {
    test.setTimeout(180_000);
    mkdirSync(OUT_DIR, { recursive: true });
    await page.setViewportSize({ width: 1680, height: 1400 });
    const { byId, crew } = await seed(request, backend);
    await putPreference(request, backend, "theme", theme);
    await mergeFixtures(page, backend, byId);
    await gotoApp(page, backend.bootBase);
    await page.getByTestId("project-row").filter({ hasText: crew.name }).click();
    // Archived cards are hidden until asked for, and the filter opens the folded Done.
    await showTaskFilters(page);
    const settle = async () => {
      await page.getByTitle("Filter by archive state").selectOption("all");
      // No animation or transition while measuring (the awaiting pulse, hover).
      await page.addStyleTag({ content: "*{animation:none!important;transition:none!important;caret-color:transparent!important}" });
      for (const id of byId.keys()) await expect(page.locator(`[data-task-id="${id}"]`)).toBeVisible({ timeout: 15_000 });
      // Let the fixture-driven rows settle (two polls) before measuring.
      await page.waitForTimeout(2_500);
    };
    await settle();

    // The backend is shared by this file's tests: measure only this test's cards.
    const results = (await page.evaluate(checkBoardCards)).filter((r) => byId.has(r.taskId));
    expect(results.length, "every seeded card was measured").toBe(STATES.length);
    expect(report(results, byId), "card geometry, labels and contrast").toBe("");

    // The pipeline hat names the whole pipeline and never the old 13/10.
    const done = page.locator(`[data-task-id="${[...byId].find(([, k]) => k === "pipe-done")![0]}"]`);
    await expect(done.getByTestId("task-card-pipeline")).toContainText("Zebra Pipeline (No Audio)");
    await expect(done.getByTestId("task-card-pipeline")).toContainText("✓ Done");
    await expect(done.getByTestId("task-card-pipeline")).not.toContainText("13/10");
    // Raw markdown never reaches the preview.
    const md = page.locator(`[data-task-id="${[...byId].find(([, k]) => k === "screenshot-markdown")![0]}"]`);
    await expect(md.locator('[data-part="preview"]')).toHaveText("Agents miss peer messages between turns because nothing watches the inbox while idle.");

    for (const [id, key] of byId) {
      const file = path.join(OUT_DIR, `${browserName}-${theme}-${key}.png`);
      await page.locator(`[data-task-id="${id}"]`).screenshot({ path: file });
      await testInfo.attach(`${browserName}-${theme}-${key}`, { path: file, contentType: "image/png" });
    }

    // The same cards at the panel's narrowest and widest.
    for (const key of ["Home", "End"]) {
      await page.getByTestId("tasks-panel-resize").press(key);
      const resized = (await page.evaluate(checkBoardCards)).filter((r) => byId.has(r.taskId));
      expect(resized.length, `every seeded card was measured after ${key}`).toBe(STATES.length);
      expect(report(resized, byId), `card geometry after ${key}`).toBe("");
    }

    // And in the columns of the board, which a project without its orchestrator has.
    const off = await request.patch(`${backend.apiBase}/crews/${crew.id}`, { headers: { authorization: `Bearer ${backend.apiToken}` }, data: { leadOff: true } });
    expect(off.ok(), `PATCH /crews -> ${off.status()}`).toBe(true);
    await page.reload();
    await expect(page.getByTestId("project-board")).toBeVisible();
    await settle();
    const onBoard = (await page.evaluate(checkBoardCards)).filter((r) => byId.has(r.taskId));
    expect(onBoard.length, "every seeded card was measured on the board").toBe(STATES.length);
    expect(report(onBoard, byId), "card geometry on the board").toBe("");
  });
}
