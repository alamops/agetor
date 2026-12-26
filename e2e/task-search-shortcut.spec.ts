import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, openSettingsGeneral, seedHarnessUsage } from "./helpers";
import type { HarnessQuota } from "../src/shared/types.ts";
import { openNewTask } from "./launch-helpers";

/**
 * E2E coverage for the Cmd/Ctrl+F board-search-focus feature
 * (docs/plans/cmd-f-board-search-focus.md, TT2). Pressing the platform find
 * chord — Meta+F on Mac, Ctrl+F elsewhere, `isFindShortcut` in
 * `src/mainview/lib/find-shortcut.ts` — while no task details panel is open
 * opens and focuses the free-text search box of the Tasks panel
 * (`src/mainview/components/kanban/KanbanFilters.tsx`, `aria-label="Search
 * tasks"`) and selects its contents; while a task's panel is open, the
 * panel's own Cmd/Ctrl+F (`src/mainview/components/kanban/RunPanel.tsx`
 * ~line 1637) owns the chord instead and opens its message-search bar
 * (`aria-label="Search messages"`); modal dialogs and non-escape-only
 * popovers outrank both, per `FIND_SHORTCUT_BLOCKING_LAYERS`. The panel's
 * listener is in `ProjectTasks.tsx`.
 *
 * Modeled on `e2e/font-size.spec.ts`'s harness (real Chromium against the
 * real webview + a per-worker headless Bun backend, `e2e/fixtures.ts`) and
 * `e2e/run-panel-header.spec.ts`'s task-creation/panel-opening idiom (task
 * helpers aren't shared across spec files, so `createAndStartFakeClaudeTask`
 * / `runPanel` / `openTask` are copied locally here). Assertions are
 * `document.activeElement` / focus / selection-range based rather than
 * screenshots — this is a keyboard-focus wiring test, and the DOM state is
 * exactly what the feature contract promises.
 *
 * Two gotchas from the team's knowledge base, both load-bearing here:
 *
 * 1. RunPanel's own Cmd/Ctrl+F listener is attached only once the panel's
 *    `open` state flips true, which lags task-selection by one
 *    `requestAnimationFrame` — the composer textarea being visible is NOT
 *    proof the listener is live. `openTask` below waits for the panel
 *    `<aside>` to carry `translate-x-0` (the class `open` drives) before any
 *    chord is pressed against it.
 * 2. The panel must never be closed with `keyboard.press("Escape")` — that
 *    key is claimed by several of the panel's own layers first. Close via
 *    the backdrop's "Close task panel" button and wait for the `<aside>` to
 *    carry `translate-x-full` before pressing the chord again.
 *
 * Serial: task (c) creates a real task via the API and leaves it on the
 * board for the remainder of the file/worker (same convention as every
 * sibling spec that creates fixture tasks) — harmless to the later tests,
 * which never assume an empty board.
 */

test.describe.configure({ mode: "serial" });

const NOW = Date.now();
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** A seeded `claude-code` usage snapshot — copied from `claudeCodeQuota()`
 *  in `e2e/usage-tracker.spec.ts`, which this test reuses
 *  only to get a real Harnesses panel on screen; the meter values themselves
 *  are irrelevant here. */
function claudeCodeQuota(): HarnessQuota {
  return {
    harnessId: "claude-code",
    kind: "claude-code",
    planType: "max",
    status: "ok",
    source: "cache",
    fetchedAtMs: NOW,
    meters: [
      { id: "five_hour", label: "Session (5h)", usedPercent: 42, resetsAtMs: NOW + 3 * HOUR_MS },
      { id: "seven_day", label: "Weekly", usedPercent: 95, resetsAtMs: NOW + 2 * DAY_MS },
    ],
    reason: null,
  };
}

interface TaskRow {
  id: string;
  title: string;
}

const projects = new Map<string, Promise<{ id: string; name: string }>>();

/** The project these tests search in, one per backend: only a project has the Tasks panel, tasks without one have a board. */
function searchProject(backend: E2EBackend): Promise<{ id: string; name: string }> {
  const known = projects.get(backend.apiBase);
  if (known) return known;
  const made = (async () => {
    const post = async (route: string, body: object) => {
      const res = await fetch(`${backend.apiBase}${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.ok, `POST ${route} -> ${res.status}`).toBe(true);
      return res.json();
    };
    await post("/projects", { path: tmpdir(), name: "tmp" });
    return (await post("/crews", { leadOff: false, name: `Search ${randomUUID().slice(0, 8)}`, folders: [{ path: tmpdir() }] })) as { id: string; name: string };
  })();
  projects.set(backend.apiBase, made);
  return made;
}

async function openProject(page: Page, backend: E2EBackend): Promise<void> {
  const { name } = await searchProject(backend);
  await gotoApp(page, backend.bootBase);
  const row = page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("tasks-panel")).toBeVisible();
}

/** Create a task (isolation "none", a plain non-git temp dir as workdir) and
 *  start it against the fake claude driver — same idiom as
 *  `e2e/run-panel-header.spec.ts`'s helper of the same name. */
async function createAndStartFakeClaudeTask(
  request: APIRequestContext,
  backend: E2EBackend,
  prompt: string,
): Promise<TaskRow> {
  const auth = { authorization: `Bearer ${backend.apiToken}` };
  const createRes = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth,
    data: { title: prompt, prompt, isolation: "none", workdir: tmpdir(), crewId: (await searchProject(backend)).id },
  });
  expect(createRes.ok(), `POST /tasks -> ${createRes.status()}: ${await createRes.text()}`).toBeTruthy();
  const task = (await createRes.json()) as TaskRow;

  const startRes = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, {
    headers: auth,
  });
  expect(
    startRes.ok(),
    `POST /tasks/${task.id}/start -> ${startRes.status()}: ${await startRes.text()}`,
  ).toBeTruthy();

  return task;
}

/** The New task form. */
function newTaskForm(page: Page): Locator {
  return page.getByTestId("new-task-panel");
}

/** The run panel's slide-over `<aside>` — the later one in DOM order once a
 *  task has been opened (mirrors `e2e/run-panel-header.spec.ts`). */
function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

/** Click a task card by its exact title and wait for the panel to have
 *  actually finished its open transition — `translate-x-0` is what proves
 *  RunPanel's own Cmd/Ctrl+F listener (rAF-gated on `open`) is attached; the
 *  composer textarea rendering is not sufficient proof (knowledge gotcha
 *  #1 above). */
async function openTask(page: Page, title: string): Promise<Locator> {
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel.locator("textarea")).toBeVisible();
  await expect(panel).toHaveClass(/translate-x-0/);
  return panel;
}

/** Closes the run panel via the backdrop button — never `Escape`, which
 *  several of the panel's own layers claim first (knowledge gotcha #2) — and
 *  waits for the exit transition to have actually started before returning,
 *  so a chord pressed right after this call is guaranteed to land while the
 *  task list (not the panel) owns it. The backdrop button is `fixed inset-0`
 *  (covers the whole viewport), so Playwright's default click point (the
 *  element's bounding-box center) can land underneath the panel `<aside>`
 *  itself — which sits on top in stacking order and intercepts the click —
 *  on a default-width (720px) panel over a ~1280px-wide Chromium viewport.
 *  Clicking a corner instead of the center keeps the click on backdrop that
 *  is actually uncovered, matching what a real user click there would hit. */
async function closeTaskPanel(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "Close task panel" })
    .click({ position: { x: 10, y: 10 } });
  // The panel slides out (`translate-x-full`) and then UNMOUNTS once its exit
  // animation ends (`if (!mountedTask) return null` in RunPanel) — its
  // backdrop button goes with it, and `runPanel()`'s `aside.last()` then
  // resolves to the Tasks panel. A bare class check races that unmount
  // under load, so "closed" is either state: sliding out, or gone.
  await expect
    .poll(
      async () => {
        const cls = (await runPanel(page).getAttribute("class")) ?? "";
        if (cls.includes("translate-x-full")) return true;
        return (await page.getByRole("button", { name: "Close task panel" }).count()) === 0;
      },
      { message: "expected the task panel to slide out or unmount" },
    )
    .toBe(true);
}

/** Same in-page Meta/Control sniff the app itself uses (`isMacPlatform` in
 *  `src/mainview/lib/platform.ts`), evaluated in-page so the correct
 *  modifier is pressed regardless of the host platform Chromium reports —
 *  copied from `e2e/font-size.spec.ts`'s helper of the same name (not
 *  exported, so every spec that needs it keeps its own copy). */
async function shortcutModifier(page: Page): Promise<"Meta" | "Control"> {
  const isMac = await page.evaluate(() => /mac/i.test(navigator.platform || navigator.userAgent || ""));
  return isMac ? "Meta" : "Control";
}

async function pressFindChord(page: Page, mod: "Meta" | "Control"): Promise<void> {
  await page.keyboard.press(`${mod}+KeyF`);
}

/** The Tasks panel's free-text filter box (`KanbanFilters.tsx`) — located by its
 *  accessible name, which also doubles as the stable e2e locator the plan
 *  calls for. */
function searchBox(page: Page): Locator {
  return page.getByRole("textbox", { name: "Search tasks" });
}

/** `[selectionStart, selectionEnd]` of whatever element currently has
 *  focus — used to prove the chord not only focuses the board box but also
 *  selects its full existing contents. */
function activeElementSelectionRange(page: Page): Promise<[number | null, number | null]> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLInputElement;
    return [el.selectionStart, el.selectionEnd];
  });
}

// Other files share this backend, and the app opens on a project when there is one.
test.afterAll(async ({ backend }) => {
  const made = await projects.get(backend.apiBase);
  projects.delete(backend.apiBase);
  if (made) await fetch(`${backend.apiBase}/crews/${made.id}`, { method: "DELETE", headers: { authorization: `Bearer ${backend.apiToken}` } });
});

test.describe("task search: Cmd/Ctrl+F focus", () => {
  test("(a) no task open: the chord focuses the search box and selects its existing text", async ({
    page,
    backend,
  }) => {
    await openProject(page, backend);
    const box = searchBox(page);
    const mod = await shortcutModifier(page);
    // The search is folded away until it is asked for.
    await expect(box).toHaveCount(0);
    await pressFindChord(page, mod);
    await expect(box).toBeFocused();
    await box.fill("hello");
    // Drop focus off the box before pressing the chord again, so the
    // assertion below proves the chord itself re-focuses it.
    await box.blur();
    await expect(box).not.toBeFocused();

    await pressFindChord(page, mod);

    await expect(box).toBeFocused();
    expect(await activeElementSelectionRange(page)).toEqual([0, 5]);
    await expect(box).toHaveValue("hello");
  });

  test("(b) the chord from the New task prompt shows the list again, with its search", async ({ page, backend }) => {
    await openProject(page, backend);
    await openNewTask(page);
    const textarea = newTaskForm(page).getByTestId("prompt-textarea");

    await textarea.click();
    await expect(textarea).toBeFocused();

    const mod = await shortcutModifier(page);
    await pressFindChord(page, mod);

    await expect(searchBox(page)).toBeFocused();
    await expect(newTaskForm(page)).toHaveCount(0);
  });

  test("(c) an open task panel owns the chord; closing it hands the chord back to the task search", async ({
    page,
    request,
    backend,
  }) => {
    const prompt = `board-search-e2e ${randomUUID()}`;
    await createAndStartFakeClaudeTask(request, backend, prompt);

    await openProject(page, backend);
    const panel = await openTask(page, prompt);
    const mod = await shortcutModifier(page);

    await pressFindChord(page, mod);

    const messageSearchInput = panel.getByRole("textbox", { name: "Search messages" });
    await expect(messageSearchInput).toBeVisible();
    await expect(messageSearchInput).toBeFocused();
    await expect(searchBox(page)).toHaveCount(0);

    await closeTaskPanel(page);

    await pressFindChord(page, mod);
    await expect(searchBox(page)).toBeFocused();
  });

  test("(d) an open modal dialog blocks the chord", async ({ page, backend }) => {
    await openProject(page, backend);
    const dialog = await openSettingsGeneral(page);
    const mod = await shortcutModifier(page);

    await pressFindChord(page, mod);

    await expect(searchBox(page)).toHaveCount(0);
    await expect(dialog).toBeVisible();

    // Dialogs close on Escape (`ui/dialog.tsx`) — distinct from the run
    // panel's own Escape rules (knowledge gotcha #2 above), which don't
    // apply here since no task panel is open.
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });

  test("(e) Escape blurs the focused search box but keeps the typed query", async ({ page, backend }) => {
    await openProject(page, backend);
    const box = searchBox(page);
    const mod = await shortcutModifier(page);

    await pressFindChord(page, mod);
    await expect(box).toBeFocused();

    await box.fill("keep me");
    await page.keyboard.press("Escape");

    await expect(box).not.toBeFocused();
    await expect(box).toHaveValue("keep me");
  });

  test("(f) Escape with the Harnesses panel open closes only the panel; the next Escape blurs the box", async ({
    page,
    backend,
  }) => {
    // The Harnesses panel is `role="dialog"` WITHOUT `aria-modal`, and carries
    // `data-popover-open` together with `data-popover-keys="escape-only"`, so
    // it isn't in `FIND_SHORTCUT_BLOCKING_LAYERS` — the chord still reaches
    // the board box while it's open. It IS matched by `KanbanFilters`'s
    // broader `[role="dialog"], [data-popover-open], [data-quote-open]`
    // Escape guard, so the box must yield the first Escape to it and only
    // blur on the second.
    seedHarnessUsage(backend, claudeCodeQuota());
    await openProject(page, backend);

    const button = page.getByRole("banner").getByRole("button", { name: "Harnesses", exact: true });
    await button.click();
    const popover = page.getByRole("dialog", { name: "Harnesses" });
    await expect(popover).toBeVisible();

    const box = searchBox(page);
    const mod = await shortcutModifier(page);
    await pressFindChord(page, mod);
    await expect(box).toBeFocused();
    await box.fill("keep me too");
    await expect(popover).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(box).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(box).not.toBeFocused();
    await expect(box).toHaveValue("keep me too");
  });
});
