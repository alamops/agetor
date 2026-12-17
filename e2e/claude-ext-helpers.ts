import type { ManagerTab, ServerRowStatus, ServerSource } from "../src/shared/claude-ext.ts";
import { expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { openSettingsHarnesses } from "./helpers";
import { openTask, runPanel } from "./host-e2e-util";

/**
 * Helpers shared by the specs of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §5 TE1 to TE4):
 * `claude-ext-{task,account,slash,layout}.spec.ts`. Every one of them runs its backend on `EXT_BACKEND_ENV`: a real agent
 * host on the `claude` stub, whose account and servers a spec seeds through `backend.claude`.
 */

export const EXT_BACKEND_ENV = { AGETOR_E2E_AGENT_HOST: "1", AGETOR_E2E_HARNESS_SEAMS: "1" };

/** The first answer of a session, or of an `ext-session` child that has to start for it. */
export const EXT_TIMEOUT = 60_000;

/* ── The window ─────────────────────────────────────────────────────────── */

/** What is inside the manager. `managerDialog` is the dialog around it, which has the accessible name. */
export const managerWindow = (page: Page): Locator => page.getByTestId("claude-ext-dialog");
export const managerDialog = (page: Page): Locator => page.getByRole("dialog", { name: "Claude Code extensions" });

/** The button in the header of a Claude task's panel. */
export const managerButton = (page: Page): Locator => runPanel(page).getByTestId("claude-ext-button");
export const managerBadge = (page: Page): Locator => runPanel(page).getByTestId("claude-ext-badge");

/** Opens another task's panel. An open panel covers the board, so it is closed first. */
export async function switchToTask(page: Page, id: string): Promise<Locator> {
  await runPanel(page).getByRole("button", { name: "Close task details" }).click();
  await expect(page.getByRole("button", { name: "Close task panel" })).toHaveCount(0);
  return openTask(page, id);
}

/** Opens the manager of the open task from its panel's header. */
export async function openManagerFromTask(page: Page): Promise<Locator> {
  await managerButton(page).click();
  const manager = managerWindow(page);
  await expect(manager).toBeVisible();
  return manager;
}

/** Opens Settings → Harnesses and the manager of the account named `label` there. */
export async function openManagerFromSettings(page: Page, label = "Claude Code"): Promise<Locator> {
  const settings = await openSettingsHarnesses(page);
  await settings.getByRole("button", { name: `Extensions of ${label}`, exact: true }).click();
  const manager = managerWindow(page);
  await expect(manager).toBeVisible();
  return manager;
}

export async function closeManager(page: Page): Promise<void> {
  await managerWindow(page).getByTestId("claude-ext-close").click();
  await expect(managerWindow(page)).toHaveCount(0);
}

/* ── Tabs ───────────────────────────────────────────────────────────────── */

export const managerTab = (page: Page, tab: ManagerTab): Locator => managerWindow(page).getByTestId(`claude-ext-tab-${tab}`);

export async function expectManagerTab(page: Page, tab: ManagerTab): Promise<void> {
  await expect(managerTab(page, tab)).toHaveAttribute("aria-selected", "true");
}

/** Selects a tab and returns its content once it was read (`claude-ext-servers`, `claude-ext-plugins`, …). */
export async function openManagerTab(page: Page, tab: ManagerTab): Promise<Locator> {
  await managerTab(page, tab).click();
  await expectManagerTab(page, tab);
  const content = managerWindow(page).getByTestId(`claude-ext-${tab}`);
  await expect(content).toBeVisible({ timeout: EXT_TIMEOUT });
  return content;
}

/* ── Servers ────────────────────────────────────────────────────────────── */

/** The row of a server in the Servers tab. Two rows can have one name (a user's and the repository's): then give the source. */
export const serverRow = (page: Page, name: string, source?: ServerSource): Locator =>
  managerWindow(page).locator(`[data-testid="claude-ext-servers-row"][data-name=${JSON.stringify(name)}]${source ? `[data-source="${source}"]` : ""}`);

/** Waits until a server's row has this state, and returns the row. */
export async function expectServerStatus(page: Page, name: string, status: ServerRowStatus, source?: ServerSource): Promise<Locator> {
  const row = serverRow(page, name, source);
  await expect(row).toHaveAttribute("data-status", status, { timeout: EXT_TIMEOUT });
  return row;
}

/* ── Around the window ──────────────────────────────────────────────────── */

/** The app's one confirmation dialog, which has no test ids. */
export const confirmDialog = (page: Page): Locator => page.getByRole("dialog").filter({ has: page.locator("#agetor-confirm-title") });

/** Presses a button of the confirmation that is open, by its exact name, and waits until it has closed. */
export async function answerConfirm(page: Page, button: string): Promise<void> {
  const dialog = confirmDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: button, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** A toast with this text. */
export const toastWith = (page: Page, text: string | RegExp): Locator => page.locator("[data-sonner-toast]").filter({ hasText: text });

/** The notice of the open task, under its run's notes. */
export const taskNotice = (page: Page): Locator => runPanel(page).getByTestId("claude-ext-notice");

/** Whether the element with the focus is inside `within` (or is it). */
export const focusIsIn = (within: Locator): Promise<boolean> => within.evaluate((el) => el.contains(document.activeElement));

/** Answers `POST /open-external` as a desktop that opened the browser (a headless core has none), and keeps the addresses. */
export async function answerOpenExternal(page: Page, backend: E2EBackend): Promise<string[]> {
  const opened: string[] = [];
  const { port } = new URL(backend.apiBase);
  await page.route((url) => url.port === port && url.pathname === "/open-external", async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    const { url } = request.postDataJSON() as { url: string };
    opened.push(url);
    await route.fulfill({ json: { opened: true, url }, headers: { "access-control-allow-origin": request.headers().origin ?? "*", "access-control-allow-credentials": "true" } });
  });
  return opened;
}

/**
 * Keeps what the page writes to the clipboard, in both engines (WebKit has no clipboard permission to grant). Call it before
 * the page loads.
 */
export async function captureClipboard(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __copied: string[] }).__copied = copied;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (text: string) => { copied.push(text); return Promise.resolve(); } },
    });
  });
  return () => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
}
