import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Page } from "./fixtures";
import { NEW_PROJECT_LEAD_PREF } from "../src/shared/crew.ts";
import { gotoApp, openSettingsGeneral, getPreferences, putPreference } from "./helpers";
import { createPipelineRest, makeStep } from "./scroll-memory-helpers";

/**
 * E2E coverage for first-run onboarding — the welcome dialog + live
 * "Getting started" checklist (docs/plans/onboarding-first-run.md, §5 TT2).
 * Runs Chromium against the real webview + real Bun API/orchestrator, same
 * as theme/font-size/quote — no mocked fetches.
 *
 * Unlike those three specs, every test here uses `freshBackend`
 * (e2e/fixtures.ts) instead of the worker-scoped `backend`: onboarding's
 * visibility rules (`resolveOnboardingVisibility` in
 * src/mainview/lib/onboarding.ts) branch on whether the `onboardingDismissed`
 * preference has *ever* been written (`dismissedPref === undefined`), and
 * there's no "unset preference" API. Several cases below need that exact
 * "never evaluated" state independently — a fresh welcome dialog, a Skip
 * that then persists, an existing-user auto-dismiss on first load — so
 * sharing one backend/DB across tests (the theme.spec.ts pattern) would let
 * whichever test runs first permanently consume that state for the rest of
 * the file. `freshBackend` sidesteps that entirely: a brand-new headless
 * backend + SQLite DB per test.
 *
 * `gotoApp`'s default (`e2e/helpers.ts`) seeds `onboardingDismissed="true"`
 * before navigating, which is exactly wrong for these tests — they need the
 * real first-run state — so every navigation here passes
 * `{ seedOnboardingDismissed: false }` except where a test deliberately wants
 * the dismissed/replay state (case 4).
 */

function auth(backend: E2EBackend): { authorization: string } {
  return { authorization: `Bearer ${backend.apiToken}` };
}

interface TaskRow {
  id: string;
  column: string;
}

/** Registers a project by absolute path (an authed `POST /projects`, per
 *  src/bun/server.ts:546-572) — the API equivalent of the native folder
 *  picker. `os.tmpdir()` always exists, and the fake driver never touches
 *  the filesystem, so it doesn't need to be a real git repo. */
async function registerProject(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  const res = await request.post(`${backend.apiBase}/projects`, {
    headers: auth(backend),
    data: { path: tmpdir() },
  });
  expect(res.ok(), `POST /projects -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

/** Creates a task (isolation "none", a plain temp dir as workdir) via an
 *  authed `POST /tasks`. Returns the created row. */
async function createTask(
  request: APIRequestContext,
  backend: E2EBackend,
  title: string,
): Promise<TaskRow> {
  const res = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt: title, isolation: "none", workdir: tmpdir() },
  });
  expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

/** Starts a task via an authed `POST /tasks/:id/start`. The backend's fake
 *  claude driver (`AGETOR_CLAUDE_DRIVER=fake`, set by fixtures.ts) means this
 *  never launches a real agent — `startTask` still flips the task's column to
 *  "running" synchronously before returning, which is already enough for
 *  onboarding's "run" step (`RUN_DONE_COLUMNS` includes "running"). */
async function startTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<void> {
  const res = await request.post(`${backend.apiBase}/tasks/${id}/start`, { headers: auth(backend) });
  expect(res.ok(), `POST /tasks/${id}/start -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

function welcome(page: Page) {
  return page.getByTestId("onboarding-welcome");
}

function checklist(page: Page) {
  return page.getByTestId("onboarding-checklist");
}

type StepId = "harness" | "project" | "agent" | "task" | "run" | "pipeline";

function step(page: Page, id: StepId) {
  return page.getByTestId(`onboarding-step-${id}`);
}

/** The guide's detail pane for one step (the full guide only). */
function detail(page: Page, id: StepId) {
  return page.getByTestId(`onboarding-detail-${id}`);
}

/** Walks the welcome tour to its last slide and presses Get started. */
async function finishTour(page: Page): Promise<void> {
  for (let i = 0; i < 3; i++) await welcome(page).getByRole("button", { name: "Next" }).click();
  await welcome(page).getByRole("button", { name: "Get started" }).click();
}

test.describe("onboarding: fresh backend", () => {
  test("shows the welcome dialog and checklist, with the harness step already done", async ({
    page,
    freshBackend,
  }) => {
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });

    await expect(welcome(page)).toBeVisible();
    await expect(checklist(page)).toBeVisible();

    // The fake driver's claude-code binary probe points AGETOR_CLAUDE_BIN
    // at /bin/echo (fixtures.ts) — `checkHarness`
    // resolves that as an existing absolute path, spawns it with
    // `--version`, gets exit code 0, and reports `available: true`. Since
    // claude-code is enabled by default, the harness step is already done on
    // a totally virgin backend, before any project/task/run exists.
    await expect(step(page, "harness")).toHaveAttribute("data-done", "true");
    await expect(step(page, "project")).toHaveAttribute("data-done", "false");
    await expect(step(page, "task")).toHaveAttribute("data-done", "false");
    await expect(step(page, "run")).toHaveAttribute("data-done", "false");
    await expect(step(page, "agent")).toHaveAttribute("data-done", "false");
    await expect(step(page, "pipeline")).toHaveAttribute("data-done", "false");
    // The guide opens on the first step not done.
    await expect(detail(page, "project")).toBeVisible();
  });

  test("the tour walks four slides and arrow keys move between them", async ({ page, freshBackend }) => {
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });
    await expect(welcome(page)).toHaveAttribute("data-slide", "welcome");
    await page.keyboard.press("ArrowRight");
    await expect(welcome(page)).toHaveAttribute("data-slide", "concepts");
    await page.keyboard.press("ArrowLeft");
    await expect(welcome(page)).toHaveAttribute("data-slide", "welcome");
    await finishTour(page);
    await expect(welcome(page)).toHaveCount(0);

    // "Take the tour" brings it back, without Skip, and closing it keeps the guide.
    await checklist(page).getByRole("button", { name: "Take the tour" }).click();
    await expect(welcome(page)).toBeVisible();
    await expect(welcome(page).getByRole("button", { name: "Skip — I know my way around" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toBeVisible();
  });
});

test.describe("onboarding: skip", () => {
  test("Skip hides onboarding immediately and the dismissal persists across reload", async ({
    page,
    request,
    freshBackend,
  }) => {
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });
    await expect(welcome(page)).toBeVisible();

    await page.getByRole("button", { name: "Skip — I know my way around" }).click();
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toHaveCount(0);

    // Reload without re-seeding (still opting out of gotoApp's default
    // seeding) so this proves the *persisted* pref is what's keeping
    // onboarding hidden, not a redundant seed from this navigation.
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toHaveCount(0);

    const prefs = await getPreferences(request, freshBackend);
    expect(prefs.onboardingDismissed).toBe("true");
  });
});

test.describe("onboarding: progressive check-off", () => {
  test("each step checks off live, the guide stays up through the agent and pipeline steps, and Finish dismisses it", async ({
    page,
    request,
    freshBackend,
  }) => {
    // New projects have their orchestrator, as in the app itself.
    await putPreference(request, freshBackend, NEW_PROJECT_LEAD_PREF, "on");
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });
    await expect(welcome(page)).toBeVisible();

    await finishTour(page);
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toBeVisible();
    await expect(step(page, "project")).toHaveAttribute("data-done", "false");
    // Starting the guide records it as in progress.
    await expect
      .poll(() => getPreferences(request, freshBackend).then((p) => p.onboardingDismissed))
      .toBe("false");

    // The first project, made in the guide. The guide shrinks to the strip above it.
    await detail(page, "project").getByRole("button", { name: "Create your first project" }).click();
    const newProject = page.getByRole("dialog", { name: "New project" });
    await newProject.getByRole("textbox", { name: "Name" }).fill("Shop");
    await newProject.getByRole("button", { name: "Create project" }).click();
    await expect(newProject).toHaveCount(0);
    await expect(step(page, "project")).toHaveAttribute("data-done", "true", { timeout: 10_000 });
    await expect(checklist(page)).toHaveAttribute("data-compact", "true");
    // The orchestrator's own hidden task is no first task.
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await expect(step(page, "task")).toHaveAttribute("data-done", "false");

    // The task step leads into the chat, or to New task.
    await checklist(page).getByRole("button", { name: "Continue setup" }).click();
    await detail(page, "task").getByRole("button", { name: "Write to the orchestrator" }).click();
    await expect(page.getByTestId("project-chat").locator("textarea")).toBeFocused();
    await expect(detail(page, "task")).toHaveCount(0);
    await checklist(page).getByRole("button", { name: "Continue setup" }).click();
    await detail(page, "task").getByRole("button", { name: "New task" }).click();
    await expect(page.locator("#launch-title")).toBeFocused();

    const task = await createTask(request, freshBackend, `onboarding-e2e-${Date.now()}`);
    await expect(step(page, "task")).toHaveAttribute("data-done", "true", { timeout: 10_000 });

    // Starting the task flips its column to "running" synchronously
    // server-side, which satisfies the "run" step. The core steps are now
    // done, but the guide was started from the tour (pref "false"), so it
    // stays up for the agent and pipeline steps instead of auto-dismissing.
    await startTask(request, freshBackend, task.id);
    await expect(step(page, "run")).toHaveAttribute("data-done", "true", { timeout: 10_000 });

    // Create an agent from a starter, through the real New agent dialog.
    await expect(detail(page, "agent")).toBeVisible();
    await page.getByTestId("onboarding-agent-starter-reviewer").click();
    const agentDialog = page.getByTestId("agent-profile-form-dialog");
    await expect(agentDialog).toBeVisible();
    await expect(page.getByTestId("agent-profile-name")).toHaveValue("Reviewer");
    await page.getByTestId("agent-profile-save").click();
    await expect(agentDialog).toHaveCount(0);
    await expect(step(page, "agent")).toHaveAttribute("data-done", "true", { timeout: 10_000 });

    // A pipeline made elsewhere checks off the last step.
    const profiles = (await (await request.get(`${freshBackend.apiBase}/agent-profiles`, { headers: auth(freshBackend) })).json()) as { id: string }[];
    await createPipelineRest(freshBackend, "Onboarding pipeline", [makeStep({ id: "s1", name: "Review", agentProfileId: profiles[0]!.id })], []);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByTestId("onboarding-complete")).toBeVisible({ timeout: 20_000 });

    await page.getByTestId("onboarding-complete").getByRole("button", { name: "Finish" }).click();
    await expect(checklist(page)).toHaveCount(0);
    await expect
      .poll(() => getPreferences(request, freshBackend).then((p) => p.onboardingDismissed), { timeout: 10_000 })
      .toBe("true");
  });
});

test.describe("onboarding: replay from Settings", () => {
  test("Settings -> General -> 'Show getting started guide' brings the checklist back; dismiss hides it again", async ({
    page,
    request,
    freshBackend,
  }) => {
    // Seed a completed setup (project + task + run) on a virgin backend, then
    // let gotoApp's default seeding mark it dismissed — this is exactly
    // "a seeded-dismissed backend with a completed setup" per the plan.
    await registerProject(request, freshBackend);
    const task = await createTask(request, freshBackend, `onboarding-replay-e2e-${Date.now()}`);
    await startTask(request, freshBackend, task.id);

    await gotoApp(page, freshBackend.bootBase);
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toHaveCount(0);

    const dialog = await openSettingsGeneral(page);
    await dialog.getByTestId("settings-replay-onboarding").click();

    // The button's onClick awaits the preference write, then closes the
    // dialog — App re-reads the pref on close.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(checklist(page)).toBeVisible();
    await expect(welcome(page)).toHaveCount(0);

    // Everything was already set up before the first load, so replay shows
    // the core steps already done, and the agent and pipeline steps left.
    await expect(step(page, "harness")).toHaveAttribute("data-done", "true");
    await expect(step(page, "project")).toHaveAttribute("data-done", "true");
    await expect(step(page, "task")).toHaveAttribute("data-done", "true");
    await expect(step(page, "run")).toHaveAttribute("data-done", "true");
    await expect(step(page, "agent")).toHaveAttribute("data-done", "false");
    await expect(step(page, "pipeline")).toHaveAttribute("data-done", "false");

    await page.getByRole("button", { name: "Dismiss — I know my way around" }).click();
    await expect(checklist(page)).toHaveCount(0);

    const prefs = await getPreferences(request, freshBackend);
    expect(prefs.onboardingDismissed).toBe("true");
  });
});

test.describe("onboarding: existing-user guard", () => {
  test("a backend that already has a completed setup before first load never shows onboarding, and auto-marks it dismissed", async ({
    page,
    request,
    freshBackend,
  }) => {
    // Seed harness(already available)/project/task/run BEFORE the page ever
    // loads, with the dismissal pref left untouched (absent) — the scenario
    // an upgrading user's existing data represents.
    await registerProject(request, freshBackend);
    const task = await createTask(request, freshBackend, `onboarding-existing-e2e-${Date.now()}`);
    await startTask(request, freshBackend, task.id);

    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });

    // Never appears, not even for a beat — all 4 steps already derive as
    // done on the very first render pass that has real data loaded.
    await expect(welcome(page)).toHaveCount(0);
    await expect(checklist(page)).toHaveCount(0);

    await expect
      .poll(() => getPreferences(request, freshBackend).then((p) => p.onboardingDismissed), {
        message: "expected the existing-user upgrade path to auto-set onboardingDismissed=true",
        timeout: 10_000,
      })
      .toBe("true");
  });
});
