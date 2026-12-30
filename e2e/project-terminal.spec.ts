import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, putPreference, waitForTerminalReady } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";

/** The terminal of a project (docs/architecture/crews.md#the-terminal), with real shells. */

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

async function project(backend: E2EBackend, name: string, folders: string[], leadOff = false): Promise<Crew> {
  const paths: { path: string }[] = [];
  for (const folder of folders) {
    const dir = path.join(backend.dataDir, "e2e-folders", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "where.txt"), `in-${folder}\n`);
    await call(backend, "POST", "/projects", { path: dir, name: folder });
    paths.push({ path: dir });
  }
  return call<Crew>(backend, "POST", "/crews", { name, folders: paths, leadOff });
}

const toggle = (page: Page): Locator => page.getByTestId("project-terminal-toggle");
const panel = (page: Page): Locator => page.getByTestId("project-terminal");
const tabs = (page: Page): Locator => panel(page).getByTestId("terminal-tab");
const row = (page: Page, name: string): Locator => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
/** The text in the shell on the screen. */
const screen = (page: Page): Locator => panel(page).locator('[data-testid="terminal-pane"].z-10 .xterm-rows');

/** What the shell of each system says a file with. */
const SAY_WHERE = `${process.platform === "win32" ? "type" : "cat"} where.txt`;

/** Types into the shell on the screen, once it has the keyboard: a new one gets it a moment after its tab. */
async function run(page: Page, line: string): Promise<void> {
  const shown = panel(page).locator('[data-testid="terminal-pane"][data-ready="true"].z-10');
  await expect(shown.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
}

test.describe("The terminal of a project", () => {
  test.describe.configure({ timeout: 90_000 });

  test("one press opens a shell in the project's folder, below the chat, and hiding it leaves it running", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront", ["storefront"]);
    await project(freshBackend, "Backoffice", ["backoffice"], true);
    await gotoApp(page, freshBackend.bootBase);
    await row(page, "Storefront").click();
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await expect(panel(page)).toHaveCount(0);

    await toggle(page).click();
    await waitForTerminalReady(panel(page));
    await expect(tabs(page)).toHaveCount(1);
    // It has the focus, and there is nothing to choose.
    await expect(panel(page).getByTestId("terminal-repo-select")).toHaveCount(0);
    await run(page, SAY_WHERE);
    await expect(screen(page)).toContainText("in-storefront");
    // The chat stands above it, and can be written to.
    const send = page.getByTestId("send-textarea");
    await expect(send).toBeInViewport({ ratio: 1 });
    const box = (await panel(page).boundingBox())!;
    expect((await send.boundingBox())!.y).toBeLessThan(box.y);

    // Cmd/Ctrl+F is the shell's.
    await page.keyboard.press("ControlOrMeta+f");
    await expect(panel(page).locator("textarea:focus")).toHaveCount(1);
    // On Windows it leaves a character on the line.
    await page.keyboard.press("Enter");

    // Higher with the keyboard and with the mouse, and as high after a reload.
    const handle = page.getByTestId("project-terminal-resize");
    await handle.press("ArrowUp");
    expect((await panel(page).boundingBox())!.height).toBe(box.height + 16);
    const grip = (await handle.boundingBox())!;
    await page.mouse.move(grip.x + 200, grip.y + 3);
    await page.mouse.down();
    await page.mouse.move(grip.x + 200, grip.y - 37, { steps: 4 });
    await page.mouse.up();
    const height = (await panel(page).boundingBox())!.height;
    expect(height).toBe(box.height + 56);

    // Another tab of the project, another project, and back: the same shell, and it takes no focus.
    await page.getByRole("tab", { name: "Setup" }).click();
    await expect(panel(page)).toBeVisible();
    await row(page, "Backoffice").click();
    await expect(page.getByTestId("project-board")).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    await row(page, "Storefront").click();
    await waitForTerminalReady(panel(page));
    await expect(screen(page)).toContainText("in-storefront");
    await expect(panel(page).locator("textarea:focus")).toHaveCount(0);

    await toggle(page).click();
    await expect(panel(page)).toHaveCount(0);
    await toggle(page).click();
    await waitForTerminalReady(panel(page));
    await expect(tabs(page)).toHaveCount(1);
    await expect(screen(page)).toContainText("in-storefront");
    expect((await panel(page).boundingBox())!.height).toBe(height);

    // The shell ends, and with the last one the panel goes.
    await expect(panel(page).locator("textarea:focus")).toHaveCount(1);
    await run(page, "exit");
    await expect(panel(page)).toHaveCount(0);
  });

  test("in a low window with large text the chat's box stays free", async ({ page, request, freshBackend }) => {
    const crew = await project(freshBackend, "Storefront", ["storefront"]);
    await putPreference(request, freshBackend, "fontSize", "150");
    await page.setViewportSize({ width: 1280, height: 700 });
    await gotoApp(page, freshBackend.bootBase);
    await toggle(page).click();
    await waitForTerminalReady(panel(page));
    const send = (await page.getByTestId("send-textarea").boundingBox())!;
    expect(send.y + send.height).toBeLessThanOrEqual((await panel(page).boundingBox())!.y);

    // Only that box takes room from the terminal: what scrolls above it, however long, takes none.
    await page.setViewportSize({ width: 1600, height: 1000 });
    const height = async () => (await panel(page).boundingBox())!.height;
    await expect.poll(height).toBe(280);
    for (const tab of ["Setup", "Settings", "Conversation"]) {
      await page.getByRole("tab", { name: tab }).click();
      expect(await height()).toBe(280);
    }
    await page.getByTestId("send-textarea").fill(Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByTestId("conversation-pane")).toContainText("line 79");
    await expect(page.getByTestId("send-textarea")).toHaveValue("");
    await expect.poll(height).toBe(280);

    // Many questions of its tasks scroll, and push neither the box nor the terminal out of the window.
    await page.setViewportSize({ width: 1600, height: 900 });
    for (const title of ["One", "Two", "Three", "Four"]) {
      const task = await call<{ id: string }>(freshBackend, "POST", "/tasks", { title, prompt: "__agetor_fake_claude_ask__", workdir: crew.folders[0]!.path, isolation: "none", crewId: crew.id });
      await call(freshBackend, "POST", `/tasks/${task.id}/start`);
    }
    const holds = page.getByTestId("lead-holds");
    await expect(holds.getByTestId("task-ask")).toHaveCount(4, { timeout: 20_000 });
    const edges = async (of: Locator) => {
      const { y, height: h } = (await of.boundingBox())!;
      return [y, y + h] as const;
    };
    await expect.poll(async () => (await edges(panel(page)))[1]).toBe(900);
    const [asksTop, asksEnd] = await edges(holds);
    const [boxTop, boxEnd] = await edges(page.getByTestId("send-textarea"));
    expect(asksEnd - asksTop).toBeGreaterThan(200);
    expect(asksEnd).toBeLessThanOrEqual(boxTop);
    expect(boxEnd).toBeLessThanOrEqual((await edges(panel(page)))[0]);
    // The handle starts from the height on the screen, not from the higher one that was chosen.
    const shown = Math.round(await height());
    expect(shown).toBeLessThan(280);
    await panel(page).getByTestId("project-terminal-resize").press("ArrowDown");
    await expect.poll(height).toBe(Math.max(140, shown - 16));
  });

  test("with several folders you choose where, on a board too, and archiving closes them", async ({ page, freshBackend }) => {
    const crew = await project(freshBackend, "Shop", ["web", "api"], true);
    await gotoApp(page, freshBackend.bootBase);
    await expect(page.getByTestId("project-board")).toBeVisible();
    await toggle(page).click();
    await expect(tabs(page)).toHaveCount(0);
    await panel(page).getByRole("button", { name: "api", exact: true }).click();
    await waitForTerminalReady(panel(page));
    await expect(tabs(page)).toHaveText(["Terminal 1api"]);
    await run(page, SAY_WHERE);
    await expect(screen(page)).toContainText("in-api");

    const where = panel(page).getByTestId("terminal-repo-select");
    await expect(where.locator("option")).toHaveText(["web", "api"]);
    await where.selectOption("web");
    await panel(page).getByTestId("terminal-open").click();
    await expect(tabs(page)).toHaveText(["Terminal 1api", "Terminal 2web"]);
    // A shell that ends by itself takes no focus from elsewhere: the words must not go to another shell.
    await run(page, process.platform === "win32" ? "ping -n 3 127.0.0.1 >nul & exit" : "sleep 2; exit");
    await page.getByRole("textbox", { name: "Search tasks" }).focus();
    await expect(tabs(page)).toHaveText(["Terminal 1api"]);
    await page.waitForTimeout(300);
    await expect(page.getByRole("textbox", { name: "Search tasks" })).toBeFocused();
    await where.selectOption("web");
    await panel(page).getByTestId("terminal-open").click();
    await expect(tabs(page)).toHaveText(["Terminal 1api", "Terminal 3web"]);
    // The first one stays as it was.
    await tabs(page).first().getByRole("button", { name: /Terminal 1/ }).click();
    await expect(screen(page)).toContainText("in-api");

    // Closing the last one while another is on its way leaves the panel for it.
    await tabs(page).last().getByTitle("Close terminal").click();
    await page.route("**/crews/*/terminals", async (route) => {
      await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    });
    await panel(page).getByTestId("terminal-open").click();
    await tabs(page).getByTitle("Close terminal").click();
    await expect(tabs(page)).toHaveText(["Terminal 1web"]);
    // While the list is on its way nothing can be opened that would be lost to it.
    await toggle(page).click();
    await toggle(page).click();
    await expect(panel(page).getByTestId("terminal-open").first()).toBeDisabled();
    await expect(tabs(page)).toHaveText(["Terminal 1web"]);

    await call(freshBackend, "PATCH", `/crews/${crew.id}`, { archived: true });
    await expect(panel(page)).toHaveCount(0);
    await expect(toggle(page)).toHaveCount(0);
    expect(await call(freshBackend, "GET", `/crews/${crew.id}/terminals`)).toEqual([]);
  });
});
