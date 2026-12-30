import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { createStackAccount, createStackViaApi, gotoApp, withBackendDb } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";

/** The project's header (docs/architecture/crews.md#the-header): one line, whatever the chat has to say in it. */

const ASK = "__agetor_fake_claude_ask__";
const HANG = "__agetor_fake_helper_hang__";
/** What the panels on both sides take of the window. */
const SIDES = 592;

async function crew(backend: E2EBackend, body: Partial<Crew>): Promise<Crew> {
  const res = await fetch(`${backend.apiBase}/crews`, {
    method: "POST",
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ folders: [], ...body }),
  });
  if (!res.ok) throw new Error(`POST /crews -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as Crew;
}

/** One line, on which nothing lies over anything else and the model and the effort still say something. */
async function oneLine(page: Page, effort = 40): Promise<void> {
  for (const width of [1400, 1056, 1030, 1000, 964, 900, 848, 834, 768, 760, 688, 672]) {
    await middle(page, width);
    expect(await height(page), `${width} px`).toBe(44);
    await fits(page, `${width} px`);
    expect((await header(page).getByTestId("lead-model").boundingBox())!.width, `the model at ${width} px`).toBeGreaterThan(56);
    expect((await header(page).getByTestId("lead-effort").boundingBox())!.width, `the effort at ${width} px`).toBeGreaterThan(effort);
  }
}

const header = (page: Page): Locator => page.getByTestId("project-header");
const height = async (page: Page): Promise<number> => (await header(page).boundingBox())!.height;

async function middle(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width: width + SIDES, height: 760 });
  await expect.poll(async () => Math.round((await header(page).boundingBox())!.width)).toBe(width);
}

/** Everything in the header is inside it, and nothing in it lies over something else. */
async function fits(page: Page, where: string): Promise<void> {
  const wrong = await header(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    // Not what is there for a screen reader alone.
    const parts = [...el.querySelectorAll('h1, [role="tab"], button:not([role="tab"]), select, [data-testid="task-panel-status"], [data-testid="lead-starts"]')]
      .filter((part) => part.getBoundingClientRect().width > 1 && part.parentElement!.getBoundingClientRect().width > 1)
      .map((part) => ({ name: part.getAttribute("data-testid") ?? part.getAttribute("aria-label") ?? part.textContent ?? "", rect: part.getBoundingClientRect() }));
    const found: string[] = [];
    parts.forEach(({ name, rect }, i) => {
      if (rect.left < box.left || rect.right > box.right || rect.top < box.top || rect.bottom > box.bottom) found.push(`${name} is outside`);
      for (const other of parts.slice(i + 1)) {
        const across = Math.min(rect.right, other.rect.right) - Math.max(rect.left, other.rect.left);
        const down = Math.min(rect.bottom, other.rect.bottom) - Math.max(rect.top, other.rect.top);
        if (across > 0.5 && down > 0.5) found.push(`${name} is over ${other.name}`);
      }
    });
    return found;
  });
  expect(wrong, where).toEqual([]);
}

test.describe("The header of a project", () => {
  test("is one line with the name, the tabs and the chat's controls", async ({ page, freshBackend }) => {
    await crew(freshBackend, { leadOff: false, name: "Storefront with a name that is much too long for the room it has here" });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("project-chat").getByTestId("send-textarea").fill(ASK);
    await page.getByTestId("project-chat").getByTestId("send-textarea").press("Enter");
    // The longest thing the status says.
    await expect(header(page).getByTestId("task-panel-status")).toHaveText("Waiting for you");
    await oneLine(page, 33);
  });

  test("on a harness stack it is one line too, down to where that can't fit", async ({ page, freshBackend }) => {
    const { id } = await crew(freshBackend, { leadOff: false, name: "Storefront with a name that is much too long for the room it has here" });
    for (const account of ["claude-code-at-work", "claude-code-at-home"]) await createStackAccount(freshBackend, account);
    await createStackViaApi(freshBackend, "Accounts", "claude-code", ["claude-code-at-work", "claude-code-at-home"]);
    await fetch(`${freshBackend.apiBase}/crews/${id}/lead`, {
      method: "POST",
      headers: { authorization: `Bearer ${freshBackend.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ agent: "claude-code-at-work" }),
    });
    await gotoApp(page, freshBackend.bootBase);
    const chat = page.getByTestId("project-chat");
    await chat.getByTestId("send-textarea").fill(ASK);
    await chat.getByTestId("send-textarea").press("Enter");
    await expect(header(page).getByTestId("task-panel-status")).toHaveText("Waiting for you");

    await expect(header(page).getByTestId("switch-account-button")).toBeVisible();
    await expect(header(page).getByTestId("stack-position-chip")).toHaveText("1/2");
    await oneLine(page);
    await expect(header(page).getByRole("heading", { name: /^Storefront/ })).toBeAttached();
    for (const width of [660, 440, 408]) {
      await middle(page, width);
      expect(await height(page), `${width} px`).toBeLessThan(80);
      await fits(page, `${width} px`);
    }

    // What lost its words keeps its name.
    await expect(header(page).getByTestId("lead-harness-trigger")).toHaveAccessibleName(/claude-code-at-work/);
    await header(page).getByRole("button", { name: "Stop" }).click();
    await expect(header(page).getByTestId("lead-stop")).toHaveCount(0);
    await oneLine(page);

    await chat.getByTestId("send-textarea").fill(HANG);
    await chat.getByTestId("send-textarea").press("Enter");
    await expect(header(page).getByTestId("lead-stop")).toBeVisible();
    // It has worked for a while, and started tasks.
    withBackendDb(freshBackend, (db) => {
      db.run("UPDATE crews SET lead_starts = 3 WHERE id = ?", [id]);
      db.run("UPDATE runs SET started_at = started_at - 754000");
    });
    await page.reload();
    await middle(page, 1400);
    await expect(header(page).getByTestId("lead-starts")).toContainText("3");
    await expect(header(page).getByTestId("task-panel-status")).toContainText("12m");
    await oneLine(page);
  });

  test("stays as high on every tab, and the chat's controls are there only with the chat", async ({ page, freshBackend }) => {
    await crew(freshBackend, { leadOff: false, name: "Storefront" });
    await crew(freshBackend, { leadOff: true, name: "Warehouse" });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("project-row").filter({ hasText: "Storefront" }).click();
    const tabs = page.getByRole("tablist", { name: "Project" });
    const bar = header(page).getByTestId("project-chat-bar");
    await expect(bar).toBeVisible();
    expect(await height(page)).toBe(44);
    // The arrow keys go on from a tab to the next while the controls come and go.
    await tabs.getByRole("tab", { name: "Conversation" }).focus();
    for (const name of ["Setup", "Settings"]) {
      await page.keyboard.press("ArrowRight");
      await expect(tabs.getByRole("tab", { name })).toBeFocused();
      await expect(bar).toHaveCount(0);
      expect(await height(page)).toBe(44);
    }
    await page.keyboard.press("ArrowRight");
    await expect(bar).toBeVisible();

    await page.getByTestId("project-row").filter({ hasText: "Warehouse" }).click();
    await expect(tabs.getByRole("tab", { name: "Board" })).toBeVisible();
    await expect(bar).toHaveCount(0);
    expect(await height(page)).toBe(44);
  });
});
