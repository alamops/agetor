import type { ServerRow } from "../src/shared/claude-ext.ts";
import {
  OVERVIEW,
  SERVERS,
  answerManagerRoutes,
  createIdleTask,
  focusIsIn,
  managerBadge,
  managerButton,
  managerWindow,
  openManagerFromSettings,
  openManagerFromTask,
  openManagerTab,
  taskNotice,
  type ManagerAnswers,
} from "./claude-ext-helpers";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, headerSettingsButton, putPreference } from "./helpers";
import { openTask, runPanel } from "./host-e2e-util";

/**
 * The page around the Claude extensions manager, where only a browser has the answer: what is seen of its state on every tab of
 * a task, where the Tab key goes in it, what a dialog that is brought to the front keeps, and what is left in the message box
 * after a slash command was looked up. In Chromium and WebKit. The manager's routes are answered here (`answerManagerRoutes`).
 */

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const rows = (n: number): ServerRow[] => Array.from({ length: n }, (_, i) => ({
  name: `server-${i}`, source: "user", sourceLabel: "All my projects", scope: "user", status: "connected", config: null, toolCount: 3, actions: ["remove", "disable"],
}));
const LIVE = { ...OVERVIEW, session: "live" } as const;

async function openIdleTask(page: Page, request: Parameters<typeof createIdleTask>[0], backend: E2EBackend, answers: ManagerAnswers): Promise<string> {
  await answerManagerRoutes(page, backend, answers);
  const { id } = await createIdleTask(request, backend, "claude-code");
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  await expect(managerButton(page)).toBeVisible();
  return id;
}

/* ── The signs of what waits ────────────────────────────────────────────── */

for (const theme of ["light", "dark"] as const) {
  test(`the notice, the dot, the count and the tooltip agree on every tab, ${theme}`, async ({ page, request, backend }) => {
    // Each state is a new load of the page.
    test.setTimeout(90_000);
    await putPreference(request, backend, "theme", theme);
    const answers: ManagerAnswers = { overview: LIVE };
    const id = await openIdleTask(page, request, backend, answers);
    await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/);
    await expect(managerBadge(page)).toHaveCount(0);
    for (const [state, over, count] of [
      ["a server runs without approval", { violations: ["crm"] }, "1"],
      ["a session without servers", { strict: "unreadable" }, "1"],
      ["a server that should have stopped", { restart: "stale-server" }, "1"],
      ["a useful restart", { restart: "load-approved" }, "1"],
      ["servers that are only not connected", { quiet: 4 }, "4"],
    ] as const) {
      await test.step(state, async () => {
        answers.overview = { ...LIVE, ...over } as ManagerAnswers["overview"];
        await page.reload();
        await openTask(page, id);
        const waits = state !== "servers that are only not connected";
        const conversation = runPanel(page).getByTestId("task-panel-tab-conversation");
        const dot = conversation.getByTestId("task-panel-waiting-dot");
        await expect(managerBadge(page)).toHaveText(count);
        await expect(managerBadge(page)).toHaveAttribute("data-tone", waits ? "warning" : "muted");
        await expect(taskNotice(page)).toHaveCount(waits ? 1 : 0);
        // In view with the notice, the dot has no words: a screen reader gets the notice's.
        await expect(conversation.getByLabel("waiting for you")).toHaveCount(0);
        await expect(dot).toHaveCount(waits ? 1 : 0);

        for (const tab of ["changes", "terminal", "runs", "details"]) {
          await runPanel(page).getByTestId(`task-panel-tab-${tab}`).click();
          await expect(conversation.getByLabel("waiting for you")).toHaveCount(waits ? 1 : 0);
          await expect(managerBadge(page)).toBeVisible();
        }
        if (waits) {
          await expect(taskNotice(page)).toBeHidden();
          // Painted in the theme's warning colour, not transparent.
          const [badge, mark, warning] = await page.evaluate(() => {
            const probe = document.body.appendChild(Object.assign(document.createElement("i"), { style: "background: hsl(var(--warning))" }));
            const of = (e: Element) => getComputedStyle(e).backgroundColor;
            const all = [of(document.querySelector('[data-testid="claude-ext-badge"]')!), of(document.querySelector('[data-testid="task-panel-waiting-dot"]')!), of(probe)];
            probe.remove();
            return all;
          });
          expect(warning).not.toBe("rgba(0, 0, 0, 0)");
          expect([badge, mark]).toEqual([warning, warning]);
        }
        await managerButton(page).hover();
        await expect(page.getByTestId("tooltip")).toHaveText(waits ? "MCP servers, plugins and skills: 1 thing needs you" : "MCP servers, plugins and skills: 4 servers are not connected");
      });
    }
  });
}

/* ── A slash command that is looked up ──────────────────────────────────── */

test("a file attached while a slash command is looked up keeps the command in the box, and the box says that it waits", async ({ page, request, backend }) => {
  await openIdleTask(page, request, backend, { overview: OVERVIEW });
  const { port } = new URL(backend.apiBase);
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route((url) => url.port === port && url.pathname === "/agent-discovery", async (route) => {
    await held;
    await route.continue();
  });
  await page.route((url) => url.port === port && url.pathname === "/refs/pick", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await route.fulfill({ json: { refs: [{ path: "/tmp/agetor-e2e-shot.png", isDirectory: false }] }, headers: { "access-control-allow-origin": route.request().headers().origin ?? "*", "access-control-allow-credentials": "true" } });
  });
  const panel = runPanel(page);
  const box = page.getByTestId("send-textarea");
  const waiting = panel.getByText("Looking up this command…");
  await box.fill("/mcp ");
  await box.press("Enter");
  await expect(waiting).toBeVisible();
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeDisabled();

  await panel.getByTestId("refs-pick-files").click();
  await expect(panel.getByTestId("refs-chip")).toContainText("agetor-e2e-shot.png");
  answer();
  await expect(waiting).toHaveCount(0);
  await expect(panel.getByText("Nothing was sent or opened")).toBeVisible();
  await expect(managerWindow(page)).toHaveCount(0);
  await expect(box).toHaveValue("/mcp ");
  await expect(panel.getByTestId("refs-chip")).toHaveCount(1);

  // Without the file it is the manager's again.
  await panel.getByTestId("refs-remove").click();
  await box.press("Enter");
  await expect(managerWindow(page)).toBeVisible();
  await expect(box).toHaveValue("");
});

/* ── The keyboard in the window ─────────────────────────────────────────── */

/** What has the focus, in words, with a number that is the element's own. */
const focused = (page: Page): Promise<string> => page.evaluate(() => {
  const e = document.activeElement as HTMLElement;
  const seen = ((window as unknown as { __seen?: Element[] }).__seen ??= []);
  if (!seen.includes(e)) seen.push(e);
  return `${seen.indexOf(e)} ${e.tagName.toLowerCase()} ${e.getAttribute("aria-label") ?? e.getAttribute("data-testid") ?? (e.textContent ?? "").trim().slice(0, 40)}`;
});

test("Tab goes through the manager and comes round, both ways, and never to the page behind", async ({ page, request, backend, browserName }) => {
  await openIdleTask(page, request, backend, { overview: LIVE, servers: { ...SERVERS, servers: rows(4) } });
  const manager = await openManagerFromTask(page);
  await expect(manager.getByTestId("claude-ext-servers-row")).toHaveCount(4);
  const dialog = page.getByRole("dialog", { name: "Claude Code extensions" });

  /** The stops of one round, from the Close button back to it. */
  const round = async (key: "Tab" | "Shift+Tab"): Promise<string[]> => {
    await manager.getByTestId("claude-ext-close").focus();
    const start = await focused(page);
    const stops = [start];
    for (;;) {
      await page.keyboard.press(key);
      // WebKit's own step can leave for a moment, and the dialog takes the focus back after it.
      await expect.poll(() => focusIsIn(dialog)).toBe(true);
      const at = await focused(page);
      if (at === start) return stops;
      stops.push(at);
      expect(stops.length, `${key} never came round: ${stops.join(", ")}`).toBeLessThan(80);
    }
  };
  const there = await round("Tab");
  const back = await round("Shift+Tab");
  expect(new Set(there).size, "no stop twice in a round").toBe(there.length);
  const reverse = [there[0]!, ...there.slice(1).reverse()];
  // A WebKit on a Mac without "Keyboard navigation" steps back over buttons to the next thing that is none (the tab's own scrolling
  // block); what it does stop at is in the same order.
  expect(back).toEqual(browserName === "chromium" ? reverse : reverse.filter((s) => back.includes(s)));
  expect(back.length).toBeGreaterThan(2);
  // Every row's own button is on the way, and the tab in use alone of its list.
  for (const name of rows(4).map((r) => r.name)) expect(there.filter((s) => s.endsWith(`button Remove ${name}`)), name).toHaveLength(1);
  expect(there.filter((s) => s.includes("claude-ext-tab-"))).toEqual([expect.stringContaining("claude-ext-tab-servers")]);
});

/* ── Dialogs over each other ────────────────────────────────────────────── */

/** Whether the middle and the corners of a dialog's panel are its own: nothing is painted over it. */
const isInFront = (panel: Locator): Promise<boolean> => panel.evaluate((el) => {
  const { left, top, width, height } = el.getBoundingClientRect();
  return [[0.03, 0.03], [0.97, 0.03], [0.5, 0.5], [0.03, 0.97], [0.97, 0.97]].every(([x, y]) => el.contains(document.elementFromPoint(left + width * x!, top + height * y!)));
});

/** Scrolls the longest scrolled element of `within` down, and reads it again later. */
async function scrolled(within: Locator): Promise<() => Promise<number>> {
  await within.evaluate((el) => {
    const box = [el, ...el.querySelectorAll("*")].filter((e) => e.scrollHeight - e.clientHeight > 80 && /auto|scroll/.test(getComputedStyle(e).overflowY))
      .sort((a, b) => b.scrollHeight - a.scrollHeight)[0]!;
    box.setAttribute("data-e2e-scrolled", "");
    box.scrollTop = 60;
  });
  return () => within.evaluate((el) => (el.hasAttribute("data-e2e-scrolled") ? el : el.querySelector("[data-e2e-scrolled]")!).scrollTop);
}

/** Asks for the manager as a toast, a notice or a slash command does, which can come while a dialog covers the page. */
const askForManager = (page: Page): Promise<void> => managerButton(page).evaluate((button: HTMLElement) => button.click());

test("the manager asked for again under an open question stays beneath it, and keeps its scroll", async ({ page, request, backend }) => {
  await openIdleTask(page, request, backend, { overview: LIVE, servers: { ...SERVERS, servers: rows(40) } });
  const manager = await openManagerFromTask(page);
  await expect(manager.getByTestId("claude-ext-servers-row")).toHaveCount(40);
  const at = await scrolled(manager);

  await manager.getByTestId("claude-ext-servers-row").nth(3).getByRole("button", { name: /^Remove/ }).evaluate((b: HTMLElement) => b.focus({ preventScroll: true }));
  await page.keyboard.press("Enter");
  const question = page.getByRole("dialog").filter({ has: page.locator("#agetor-confirm-title") });
  await expect(question).toBeVisible();
  expect(await isInFront(question.locator("> div"))).toBe(true);
  const had = await focused(page);
  const before = await at();

  await askForManager(page);
  // The window took the new request, and the question still has the screen and the keyboard.
  await expect.poll(() => isInFront(question.locator("> div"))).toBe(true);
  expect(await focused(page)).toBe(had);
  expect(await focusIsIn(question)).toBe(true);
  expect(await at()).toBe(before);

  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  await expect(manager).toBeVisible();
  expect(await isInFront(managerWindow(page))).toBe(true);
  await expect.poll(() => focusIsIn(page.getByRole("dialog", { name: "Claude Code extensions" }))).toBe(true);
  expect(await at()).toBe(before);
});

test("the window and its Close button stay where they are while a tab is read and when another one is opened", async ({ page, request, backend }) => {
  // The list that arrives used to make the window taller, and centred it again: Close moved away under the pointer, and a
  // plugin's switch came in its place.
  await openIdleTask(page, request, backend, { overview: LIVE, servers: { ...SERVERS, servers: rows(40) } });
  const { port } = new URL(backend.apiBase);
  let answer = (): void => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  // Comes before the answers of `answerManagerRoutes`, which get the request once the test lets it go.
  await page.route((url) => url.port === port && url.pathname === "/claude-ext/servers", async (route) => {
    await held;
    await route.fallback();
  });
  const manager = await openManagerFromTask(page);
  const places = async () => ({
    window: await page.getByRole("dialog", { name: "Claude Code extensions" }).locator("> div").boundingBox(),
    close: await manager.getByTestId("claude-ext-close").boundingBox(),
  });
  // The window's opening animation has ended.
  await expect.poll(() => manager.evaluate((el) => document.getAnimations().filter((a) => (a.effect as KeyframeEffect).target?.contains(el)).length)).toBe(0);
  const reading = await places();
  expect(reading.close).not.toBeNull();
  await expect(manager.getByTestId("claude-ext-servers-row")).toHaveCount(0);

  answer();
  await expect(manager.getByTestId("claude-ext-servers-row")).toHaveCount(40);
  expect(await places()).toEqual(reading);
  // The other tabs are read from the core itself, as long or short as they come.
  await page.route((url) => url.port === port && /^\/claude-ext\/(?!servers|overview)/.test(url.pathname), (route) => route.continue());
  for (const tab of ["plugins", "skills", "permissions", "hooks", "account"] as const) {
    await openManagerTab(page, tab);
    expect(await places(), tab).toEqual(reading);
  }
});

test("Settings brought to the front keeps its scroll, and the last dialog to close gives the focus back to what opened the first", async ({ page, backend }) => {
  await page.setViewportSize({ width: 1100, height: 520 });
  await answerManagerRoutes(page, backend);
  await gotoApp(page, backend.bootBase);
  const gear = headerSettingsButton(page);
  await gear.focus();
  // WebKit gives a pressed button no focus, so the manager is opened with the keyboard below.
  const again = () => gear.evaluate((button: HTMLElement) => button.click());
  await page.keyboard.press("Enter");
  const settings = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Settings" }) });
  await expect(settings).toBeVisible();
  await settings.getByRole("button", { name: "Harnesses", exact: true }).click();
  const opener = settings.getByRole("button", { name: "Extensions of Claude Code", exact: true });
  await opener.evaluate((b: HTMLElement) => b.scrollIntoView({ block: "center" }));
  const at = await scrolled(settings);
  await opener.evaluate((b: HTMLElement) => b.focus({ preventScroll: true }));
  const before = await at();
  expect(before).toBeGreaterThan(0);
  await page.keyboard.press("Enter");
  await expect(managerWindow(page)).toBeVisible();
  await expect.poll(() => isInFront(managerWindow(page))).toBe(true);
  const managerDialog = page.getByRole("dialog", { name: "Claude Code extensions" });
  await managerWindow(page).getByTestId("claude-ext-close").focus();

  await again();
  await expect.poll(() => isInFront(settings.locator("> div"))).toBe(true);
  await expect.poll(() => focusIsIn(settings)).toBe(true);
  expect(await at()).toBe(before);
  // Back at the button the manager was opened with, where the user left it.
  await expect(opener).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(managerDialog).toBeVisible();
  await expect.poll(() => focusIsIn(managerDialog)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(managerWindow(page)).toHaveCount(0);
  await expect(gear).toBeFocused();
});
