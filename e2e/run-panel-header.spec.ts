import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Page } from "./fixtures";
import type { Overview, ServersResponse } from "../src/shared/claude-ext.ts";
import { gotoApp } from "./helpers";

/**
 * E2E coverage for the restructured task-details header in
 * `RunPanel.tsx` (~lines 2562-2716): row 1 is a right-aligned row of
 * icon-only buttons (each carrying a static `aria-label`), row 2 the task
 * title, row 3 the subtitle (`agent · column ...`).
 *
 * Mirrors the boot/task-creation/panel-opening idiom from
 * `e2e/quote.spec.ts` and `e2e/unread-indicator.spec.ts`: a per-worker
 * headless backend (`e2e/fixtures.ts`'s `backend` fixture) with
 * `AGETOR_CLAUDE_DRIVER=fake`, an isolation:"none" task in a plain temp dir
 * (the fake driver never touches the filesystem), started via the real
 * HTTP API so the run panel has real content to render.
 */

test.describe.configure({ mode: "serial" });

interface TaskRow {
  id: string;
  title: string;
}

/** Create a task (isolation "none", a plain non-git temp dir as workdir)
 *  and start it — same idiom as `e2e/quote.spec.ts`'s
 *  `createAndStartFakeClaudeTask`. Agent is left unset so the server's
 *  default (`"claude-code"`, `src/bun/orchestrator.ts`) applies, which is
 *  what the subtitle-row assertion below checks for. */
async function createAndStartFakeClaudeTask(
  request: APIRequestContext,
  backend: E2EBackend,
  prompt: string,
): Promise<TaskRow> {
  const auth = { authorization: `Bearer ${backend.apiToken}` };
  const createRes = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth,
    data: { title: prompt, prompt, isolation: "none", workdir: tmpdir() },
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

/** The run panel's slide-over `<aside>` — see `e2e/quote.spec.ts`'s
 *  identical helper for why `.last()` is the right pick (NewTaskForm's
 *  sidebar is also an `<aside>`, mounted first in App.tsx's JSX). */
function runPanel(page: Page) {
  return page.locator("aside").last();
}

/** Click a task card by its exact title and wait for the composer textarea
 *  to mount as proof the panel is open — same idiom as `e2e/quote.spec.ts`'s
 *  `openTask`. */
async function openTask(page: Page, title: string) {
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel.locator("textarea")).toBeVisible();
  return panel;
}

/** The header `<header>` element at the top of the run panel — scoping
 *  queries here (rather than to the whole panel or the whole page) is what
 *  keeps "Close task details" (the header button, RunPanel.tsx:2704) from
 *  colliding with "Close task panel" (a *different* element: the backdrop
 *  button at RunPanel.tsx:335, present at the same time the panel is
 *  open). */
function panelHeader(page: Page) {
  return runPanel(page).locator("header").first();
}

test.describe("task details header", () => {
  test("row 1 is icon-only header buttons, row 2/3 are title/subtitle, and Close task details closes the panel", async ({
    page,
    request,
    backend,
  }) => {
    const prompt = `header-e2e ${randomUUID()}`;
    await createAndStartFakeClaudeTask(request, backend, prompt);

    await gotoApp(page, backend.bootBase);
    const panel = await openTask(page, prompt);
    const header = panelHeader(page);

    // --- (1) always-present header buttons are visible by accessible name,
    // scoped to the header row (not the whole page, not the whole panel —
    // see panelHeader()'s doc comment for the "Close task panel" backdrop
    // button this must not match). ------------------------------------
    const viewDiffButton = header.getByRole("button", { name: "View diff" });
    const openFolderButton = header.getByRole("button", { name: "Open working folder" });
    const searchButton = header.getByRole("button", { name: "Search messages" });
    const closeButton = header.getByRole("button", { name: "Close task details" });
    const extensionsButton = header.getByRole("button", { name: "Manage extensions", exact: true });

    await expect(viewDiffButton).toBeVisible();
    await expect(openFolderButton).toBeVisible();
    await expect(searchButton).toBeVisible();
    await expect(extensionsButton).toBeVisible();
    await expect(closeButton).toBeVisible();

    // The distinct backdrop "Close task panel" button also exists while the
    // panel is open, but only outside the header — confirms the two labels
    // really are two different elements, not a scoping fluke.
    await expect(page.getByRole("button", { name: "Close task panel" })).toBeVisible();
    await expect(header.getByRole("button", { name: "Close task panel" })).toHaveCount(0);

    // --- (2) icon-only: no visible text on the icon buttons ---------------
    await expect(async () => {
      expect((await viewDiffButton.innerText()).trim()).toBe("");
      expect((await openFolderButton.innerText()).trim()).toBe("");
      expect((await extensionsButton.innerText()).trim()).toBe("");
    }).toPass();

    // --- (3) title row (task title) and subtitle row (agent · column),
    // both rendered below the button row. ----------------------------------
    const buttonRowBox = await header.locator("div").first().boundingBox();
    const titleRow = header.getByText(prompt, { exact: true });
    // The subtitle names the account by its display label ("Claude Code"), not
    // the internal harness id — the same label Settings/New Task/TaskCard use
    // (docs/architecture/harness-stacks.md, "Surfaces").
    const subtitleRow = header.getByText(/Claude Code/);

    await expect(titleRow).toBeVisible();
    await expect(subtitleRow).toBeVisible();
    await expect(subtitleRow).toContainText("Claude Code");

    expect(buttonRowBox, "header's button row should have a bounding box").not.toBeNull();
    const titleBox = await titleRow.boundingBox();
    const subtitleBox = await subtitleRow.boundingBox();
    expect(titleBox, "title row should have a bounding box").not.toBeNull();
    expect(subtitleBox, "subtitle row should have a bounding box").not.toBeNull();
    if (buttonRowBox && titleBox && subtitleBox) {
      expect(titleBox.y).toBeGreaterThan(buttonRowBox.y);
      expect(subtitleBox.y).toBeGreaterThan(titleBox.y);
    }

    // --- (4) clicking "Close task details" closes the panel ---------------
    await closeButton.click();
    // The panel first slides out (`translate-x-full`) and then UNMOUNTS once
    // its exit animation ends (`if (!mountedTask) return null` in RunPanel),
    // at which point `runPanel()`'s `aside.last()` resolves to the New Task
    // sidebar instead — so a bare class check races the unmount under load.
    // "Closed" is either state: sliding out, or gone (no aside still shows
    // this task's title).
    await expect
      .poll(
        async () => {
          const aside = runPanel(page);
          const cls = (await aside.getAttribute("class")) ?? "";
          if (cls.includes("translate-x-full")) return true;
          return (await aside.getByText(prompt, { exact: false }).count()) === 0;
        },
        { message: "expected the task panel to slide out or unmount" },
      )
      .toBe(true);
  });

  test("header icon buttons show a hover tooltip and carry no native title", async ({
    page,
    request,
    backend,
  }) => {
    const prompt = `header-tooltip-e2e ${randomUUID()}`;
    await createAndStartFakeClaudeTask(request, backend, prompt);

    await gotoApp(page, backend.bootBase);
    await openTask(page, prompt);
    const header = panelHeader(page);
    const viewDiffButton = header.getByRole("button", { name: "View diff" });
    // The bubble portals to document.body (scroll-container clipping + the
    // aside's transform), so it is looked up page-wide — safe from strict-mode
    // ambiguity because the Tooltip primitive only ever paints one bubble.
    const tooltip = page.getByTestId("tooltip");

    // --- (1) hovering the button shows the `Tooltip` bubble (auto-waiting
    // covers the 300ms `TOOLTIP_SHOW_DELAY_MS` from tooltip.tsx) with the
    // expected label text. -------------------------------------------------
    await expect(tooltip).not.toBeVisible();
    await viewDiffButton.hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText("View this task's changes (git diff)");

    // --- (2) moving the mouse away hides the bubble (mouseleave) -----------
    await page.mouse.move(0, 0);
    await expect(tooltip).not.toBeVisible();

    // --- (3) the wrapped button no longer carries a native `title` attribute
    // — guards against the double-tooltip regression (native title tooltip
    // stacking on top of the new hover bubble). -----------------------------
    await expect(viewDiffButton).not.toHaveAttribute("title");
  });
});

/**
 * The entry points to the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.15). The manager's own routes
 * are answered here: these tests are about the run panel, and the core must not look into this machine's Claude folders for
 * them. What the routes really answer is covered by the `claude-ext-*.spec.ts` files.
 */
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };

const OVERVIEW: Overview = {
  session: "none", supported: true, pending: [], attention: [], asks: [], quiet: 0, waitingChanges: 0, restart: null, strict: null, holdOff: false, violations: [], stack: null,
};
const PENDING: Overview["pending"][number] = { name: "shop-db", folder: "/repos/shop", entry: { command: "node" }, fingerprint: "f1", state: "new", liveConnect: true };
const SERVERS: ServersResponse = {
  context: {
    harnessId: "claude-code", harnessLabel: "Claude Code", email: null, taskId: null, answeredBy: "files", project: "account", scopes: ["user"],
    turnOpen: false, hasConversation: false, claudeVersion: null, stack: null,
  },
  servers: [], strict: null, holdOff: false, censusAt: null,
};

/** `answers.overview` can be replaced while the page is open; `answers.reconnect` holds the answer to "Reconnect" back. */
interface ManagerAnswers { overview: Overview; reconnect?: Promise<void> }

async function answerManagerRoutes(page: Page, backend: E2EBackend, answers: ManagerAnswers = { overview: OVERVIEW }): Promise<void> {
  // Only the backend's own: Vite serves the source files of `components/claude-ext/` to the same page.
  const isManagerRoute = (url: URL) => url.port === new URL(backend.apiBase).port && url.pathname.includes("/claude-ext/");
  await page.route(isManagerRoute, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const { pathname } = new URL(route.request().url());
    if (pathname.endsWith("/reconnect")) await answers.reconnect;
    if (pathname.endsWith("/session/apply")) answers.overview = { ...answers.overview, waitingChanges: 0 };
    const body = pathname.endsWith("/claude-ext/overview") ? answers.overview
      : pathname.endsWith("/reconnect") ? { ok: true, status: "connected" }
      : pathname.endsWith("/session/apply") ? { ok: true, waiting: 0, held: false }
      : SERVERS;
    await route.fulfill({ status: 200, contentType: "application/json", headers: CORS, body: JSON.stringify(body) });
  });
}

async function createTask(request: APIRequestContext, backend: E2EBackend, agent: string): Promise<TaskRow> {
  const title = `manager-e2e ${randomUUID()}`;
  const res = await request.post(`${backend.apiBase}/tasks`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
    data: { title, prompt: "never started", agent, isolation: "none", workdir: tmpdir() },
  });
  expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

test.describe("extensions manager entry points", () => {
  test("/mcp on a Claude task that never ran opens the manager, sends nothing and saves nothing", async ({ page, request, backend }) => {
    await answerManagerRoutes(page, backend);
    const task = await createTask(request, backend, "claude-code");
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);
    const box = page.getByTestId("send-textarea");
    const manager = page.getByTestId("claude-ext-dialog");

    await box.pressSequentially("/mcp");
    // The slash list offers the command; the first Enter takes the row, the second one is the message's.
    await expect(runPanel(page).getByTestId("slash-autocomplete-row").first()).toContainText("/mcp");
    await box.press("Enter");
    await expect(box).toHaveValue("/mcp ");
    await expect(manager).toHaveCount(0);
    await box.press("Enter");
    await expect(manager).toBeVisible();
    await expect(box).toHaveValue("");

    // Closing gives the focus back to the message box, and ordinary text is still saved there.
    await page.keyboard.press("Escape");
    await expect(manager).toHaveCount(0);
    await expect(box).toBeFocused();
    await expect(page.getByTestId("backlog-tray")).toHaveCount(0);

    const now = async () => {
      const res = await request.get(`${backend.apiBase}/tasks/${task.id}`, { headers: { authorization: `Bearer ${backend.apiToken}` } });
      return (await res.json()) as { runId: string | null; backlog: unknown[]; draft: unknown };
    };
    // The saved draft goes too, so the command does not come back with the panel.
    await expect.poll(async () => (await now()).draft ?? null).toBeNull();
    expect(await now()).toMatchObject({ runId: null, backlog: [] });

    await box.fill("fix the build");
    await box.press("Enter");
    await expect(page.getByTestId("backlog-tray")).toBeVisible();
  });

  test("a task of another agent has no button, and its /mcp is a message", async ({ page, request, backend }) => {
    await answerManagerRoutes(page, backend);
    const task = await createTask(request, backend, "codex");
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);
    await expect(panelHeader(page).getByRole("button", { name: "View diff" })).toBeVisible();
    await expect(page.getByTestId("claude-ext-button")).toHaveCount(0);

    const box = page.getByTestId("send-textarea");
    await box.fill("/mcp");
    await box.press("Enter");
    await expect(page.getByTestId("backlog-tray")).toContainText("/mcp");
    await expect(page.getByTestId("claude-ext-dialog")).toHaveCount(0);
  });

  test("the badge counts what waits, the notice names it, and the pickers' action opens the manager", async ({ page, request, backend }) => {
    await answerManagerRoutes(page, backend, { overview: { ...OVERVIEW, quiet: 5, pending: [PENDING], attention: [{ name: "crm", status: "needs-auth" }] } });
    const task = await createTask(request, backend, "claude-code");
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);

    const button = page.getByTestId("claude-ext-button");
    const badge = page.getByTestId("claude-ext-badge");
    await expect(badge).toHaveText("2");
    await expect(badge).toHaveAttribute("data-tone", "warning");
    // The count is in the description: the name stays the same whatever waits.
    await expect(button).toHaveAccessibleName("Manage extensions");
    await expect(page.getByTestId("claude-ext-notice-pending")).toContainText("shop-db");
    await expect(page.getByTestId("claude-ext-notice-attention")).toContainText("needs a sign-in");

    const manager = page.getByTestId("claude-ext-dialog");
    await page.getByTestId("claude-ext-notice-review").click();
    await expect(manager).toBeVisible();
    await page.getByTestId("claude-ext-close").click();
    await expect(manager).toHaveCount(0);

    const panel = runPanel(page);
    await panel.getByTestId("extension-picker-trigger").click();
    await panel.getByTestId("extension-picker-manage").click();
    await expect(manager).toBeVisible();
    await expect(page.getByTestId("extension-picker-popover")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(manager).toHaveCount(0);
    await expect(panel.getByTestId("extension-picker-trigger")).toBeFocused();
  });

  test("what the extensions need is told on every tab, and a server's request leads back to its form", async ({ page, request, backend }) => {
    const answers: ManagerAnswers = { overview: { ...OVERVIEW, session: "live", pending: [PENDING] } };
    await answerManagerRoutes(page, backend, answers);
    const task = await createTask(request, backend, "claude-code");
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);
    const panel = runPanel(page);
    const tab = (name: string) => panel.getByTestId(`task-panel-tab-${name}`);
    const bar = panel.getByTestId("task-panel-waiting");
    const notice = page.getByTestId("claude-ext-notice");

    // A server to decide on blocks nothing: the count and the dot say it, not the bar.
    await expect(notice).toBeVisible();
    await tab("runs").click();
    await expect(notice).toBeHidden();
    await expect(panel.getByTestId("claude-ext-badge")).toHaveText("1");
    await expect(tab("conversation").getByLabel("waiting for you")).toBeVisible();
    await expect(bar).toHaveCount(0);

    answers.overview = { ...OVERVIEW, session: "live", asks: [{ id: "a1", server: "crm", message: "Which region?", requestedSchema: { type: "object", properties: { region: { type: "string" } } } }] };
    await page.reload();
    await openTask(page, task.title);
    await tab("details").click();
    await expect(bar).toContainText("The MCP server “crm” is waiting on your answer");
    await panel.getByTestId("task-panel-waiting-jump").click();
    await expect(tab("conversation")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("claude-ext-notice-ask")).toBeInViewport();
  });

  test("the focus has somewhere to go when the notice is gone: after a visit to the manager, and after an action of its own", async ({ page, request, backend }) => {
    let reconnected = () => {};
    const answers: ManagerAnswers = {
      overview: { ...OVERVIEW, session: "live", pending: [PENDING], attention: [{ name: "crm", status: "failed" }] },
      reconnect: new Promise<void>((resolve) => { reconnected = resolve; }),
    };
    await answerManagerRoutes(page, backend, answers);
    const task = await createTask(request, backend, "claude-code");
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);
    const manager = page.getByTestId("claude-ext-dialog");
    const notice = page.getByTestId("claude-ext-notice");

    // What was waiting is settled while the manager is open, so the button that opened it is not there any more.
    await page.getByTestId("claude-ext-notice-reconnect").click();
    await page.getByTestId("claude-ext-notice-review").focus();
    await page.keyboard.press("Enter");
    await expect(manager).toBeVisible();
    answers.overview = { ...OVERVIEW, session: "live" };
    reconnected();
    await expect(notice).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(manager).toHaveCount(0);
    await expect(page.getByTestId("claude-ext-button")).toBeFocused();

    answers.overview = { ...OVERVIEW, session: "live", waitingChanges: 1 };
    await page.reload();
    await openTask(page, task.title);
    await page.getByTestId("claude-ext-notice-apply-now").focus();
    await page.keyboard.press("Enter");
    await expect(notice).toHaveCount(0);
    const home = page.getByRole("group", { name: "What the extensions need" });
    await expect(home).toBeFocused();
    expect((await home.boundingBox())?.height).toBe(0);
  });

  test("a saved manager command opens the manager on a task that cannot send, and is used up", async ({ page, request, backend }) => {
    await answerManagerRoutes(page, backend);
    const task = await createTask(request, backend, "claude-code");
    const saved = await request.post(`${backend.apiBase}/tasks/${task.id}/backlog`, {
      headers: { authorization: `Bearer ${backend.apiToken}` },
      data: { text: "/mcp" },
    });
    expect(saved.ok()).toBeTruthy();
    await gotoApp(page, backend.bootBase);
    await openTask(page, task.title);
    await page.getByTestId("backlog-tray").getByRole("button", { name: "Open the extensions manager" }).click();
    const manager = page.getByTestId("claude-ext-dialog");
    await expect(manager).toBeVisible();
    await expect(page.getByTestId("backlog-tray")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(manager).toHaveCount(0);
    await expect(page.getByTestId("claude-ext-button")).toBeFocused();
  });

  test("/mcp on another account waits in the box until the accounts are loaded", async ({ page, request, backend }) => {
    await answerManagerRoutes(page, backend);
    const headers = { authorization: `Bearer ${backend.apiToken}` };
    const id = `second-${randomUUID()}`;
    const made = await request.post(`${backend.apiBase}/harnesses`, { headers, data: { id, kind: "claude-code", label: "Second account", bin: "/bin/echo" } });
    expect(made.ok(), `POST /harnesses -> ${made.status()}: ${await made.text()}`).toBeTruthy();
    let load = () => {};
    const loaded = new Promise<void>((resolve) => { load = resolve; });
    try {
      const task = await createTask(request, backend, id);
      await page.route((url) => url.port === new URL(backend.apiBase).port && url.pathname === "/harnesses", async (route) => {
        await loaded;
        await route.continue();
      });
      await gotoApp(page, backend.bootBase);
      await openTask(page, task.title);
      const box = page.getByTestId("send-textarea");
      const hint = runPanel(page).getByRole("paragraph").filter({ hasText: "The accounts are still loading." });
      await box.fill("/mcp");
      await box.press("Enter");
      await expect(hint).toBeVisible();
      await expect(box).toHaveValue("/mcp");
      await expect(page.getByTestId("backlog-tray")).toHaveCount(0);

      load();
      await expect(page.getByTestId("claude-ext-button")).toBeVisible();
      await expect(hint).toHaveCount(0);
      // The slash list offers the command now, so the first Enter is its.
      await expect(runPanel(page).getByTestId("slash-autocomplete-row").first()).toContainText("/mcp");
      await box.press("Enter");
      await expect(box).toHaveValue("/mcp ");
      await box.press("Enter");
      await expect(page.getByTestId("claude-ext-dialog")).toBeVisible();
      await expect(box).toHaveValue("");
    } finally {
      load();
    }
  });
});
