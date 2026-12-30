import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { startGitHubStub } from "./github-stub";
import { gotoApp, waitForTerminalReady } from "./helpers";
import { boardCardById, createPipelineRest, createProfileRest, FAKE_CLAUDE_HANDOFF_PROMPT_MARKER, makeStep, startTaskRest, waitForPipelineRest } from "./scroll-memory-helpers";
import { canRunTests, plantTests, SHOP } from "../src/test-web-tests.ts";
import type { BrowserProfile } from "../src/shared/browser.ts";
import type { Crew } from "../src/shared/crew.ts";
import type { TaskWebTests } from "../src/shared/web-tests.ts";

/**
 * Agetor's own browser (docs/architecture/browser.md) on a real Chrome: beside
 * a task and beside a project, with a page this file serves.
 */

const PAGES: Record<string, string> = {
  "/shop/": SHOP["/"]!,
  "/shop/sale": SHOP["/sale"]!,
  "/": `<title>Checkout</title><meta name="viewport" content="width=device-width">
    <style>body{margin:0;font:15px system-ui;background:#fbfaf6}*{box-sizing:border-box}#a>*{position:absolute;left:24px;height:32px}</style>
    <div id="a"><h1 style="top:0;margin:16px 0;font-size:22px">Checkout</h1>
    <input id="name" aria-label="Name" style="top:80px;width:220px">
    <select id="size" style="top:130px;width:120px"><option>Small<option>Medium<option>Large</select>
    <button id="pay" style="top:180px;width:120px">Pay $54.00</button>
    <a href="/receipt" target="_blank" style="top:230px;width:120px">Receipt</a></div>
    <script>
      name_ = document.getElementById("name");
      name_.oninput = () => { document.title = "Hello " + name_.value };
      size.onchange = () => { document.title = "Size " + size.value };
      pay.onclick = () => { document.title = confirm("Pay now?") ? "Paid" : "Not paid" };
    </script>`,
  // It asks by itself, some time after it was opened.
  "/asks": `<title>Asks</title><h1>Asks</h1><script>onmousedown = () => setTimeout(() => { document.title = confirm("Still there?") ? "Yes" : "No" }, 1500)</script>`,
  // Marked as Cloudflare marks its own.
  "/check": "<title>Just a moment</title><h1>Verify you are human</h1>",
  "/receipt": "<title>Receipt</title><h1>Receipt</h1>",
  // `?as=` signs in.
  "/account": `<script>
      const as = new URLSearchParams(location.search).get("as");
      if (as) document.cookie = "who=" + as + ";max-age=9999";
      document.title = document.cookie.includes("who=") ? "Hi " + document.cookie.split("who=")[1] : "Signed out";
      document.write("<h1>" + document.title + "</h1>");
    </script>`,
};

let server: Server;
let site: string;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const at = (req.url ?? "/").split("?")[0]!;
    const body = PAGES[at];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html", ...(at === "/check" ? { "cf-mitigated": "challenge" } : {}) }).end(body ?? "nothing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  site = `localhost:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => void server.close());

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

const tabs = (page: Page | Locator) => page.getByTestId("browser-tab");
/** The browser over everything, and not the one beside a task or project. */
const inWindow = (page: Page) => page.getByRole("dialog", { name: "Browser", exact: true });
const address = (page: Page) => page.getByTestId("browser-address");
const picture = (page: Page) => page.getByTestId("browser-page");

/** The task panel's: the project behind it has a browser and a button of its own. */
const browserButton = (page: Page) => page.getByTestId("task-panel-header").getByTestId("browser-toggle");

async function openTask(page: Page, backend: E2EBackend, started = false, prompt = "p"): Promise<void> {
  const workdir = path.join(backend.dataDir, "e2e-folders", "shop");
  mkdirSync(workdir, { recursive: true });
  const { id } = await call<{ id: string }>(backend, "POST", "/tasks", { title: "Fix the checkout", prompt, workdir, isolation: "none" });
  if (started) await call(backend, "POST", `/tasks/${id}/start`);
  await gotoApp(page, backend.bootBase);
  await page.getByTestId("project-row").filter({ hasText: "Earlier tasks" }).click();
  // A card that moves on as its task starts can get away from under the click.
  await expect(async () => {
    await page.locator(`[data-task-id="${id}"]`).first().click({ timeout: 5000 });
    await expect(browserButton(page)).toBeVisible({ timeout: 5000 });
  }).toPass();
  await browserButton(page).click();
  // Unless the agent is there first, with a page of its own.
  if (!prompt.includes("browser_")) await expect(address(page)).toBeFocused();
}

test.describe("The browser in the app", () => {
  test("a page beside a task: clicks, keys, lists, questions and tabs", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    // Chrome's first start on this computer. Agetor waits 20 s for it (`START_MS` in chrome.ts), longer than a test does.
    await expect(tabs(page)).toHaveText(["Checkout"], { timeout: 30_000 });
    await expect(picture(page)).toBeVisible();
    await expect(page.getByTestId("browser-keys")).toBeFocused();

    await picture(page).click({ position: { x: 60, y: 96 } });
    await page.keyboard.type("Ada");
    await expect(tabs(page)).toHaveText(["Hello Ada"]);

    await picture(page).click({ position: { x: 60, y: 146 } });
    await expect(page.getByTestId("browser-choice")).toBeVisible();
    await page.getByTestId("browser-choice").getByRole("option", { name: "Large" }).click();
    await expect(tabs(page)).toHaveText(["Size Large"]);
    // The same with the keyboard, which is still on the page.
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("browser-choice")).toBeVisible();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Size Medium"]);

    await picture(page).click({ position: { x: 60, y: 196 } });
    const question = page.getByTestId("browser-dialog");
    await expect(question).toContainText("Pay now?");
    await question.getByRole("button", { name: "OK" }).click();
    await expect(tabs(page)).toHaveText(["Paid"]);

    // A link that opens a page of its own gets a tab beside this one.
    await picture(page).click({ position: { x: 40, y: 240 } });
    await expect(tabs(page)).toHaveText(["Paid", "Receipt"]);
    await expect(tabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(address(page)).toHaveValue(`${site}/receipt`);

    // Escape on the page is the page's. Off it, it closes the task as always.
    await picture(page).click({ position: { x: 100, y: 100 } });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("browser-panel")).toBeVisible();

    await page.getByRole("button", { name: "Close Receipt" }).click();
    await expect(tabs(page)).toHaveText(["Paid"]);
  });

  test("the tabs are still there when the app comes back, and nothing at an address is said in words", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const nobody = `localhost:${(closed.address() as AddressInfo).port}`;
    await new Promise((resolve) => closed.close(resolve));
    await page.keyboard.type(nobody);
    await page.keyboard.press("Enter");
    const problem = page.getByTestId("browser-problem");
    await expect(problem).toContainText(`Nothing answers at ${nobody}`);
    await address(page).fill(`${site}/receipt`);
    await address(page).press("Enter");
    await expect(tabs(page)).toHaveText(["Receipt"]);
    await expect(problem).toHaveCount(0);

    await page.waitForTimeout(700);
    await page.reload();
    await page.getByText("Fix the checkout").first().click();
    await browserButton(page).click();
    await expect(tabs(page)).toHaveText(["Receipt"]);
    await expect(picture(page)).toBeVisible();
  });

  test("a project has a browser of its own beside the conversation", async ({ page, freshBackend }) => {
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [] });
    await gotoApp(page, freshBackend.bootBase);
    // An address can be entered before the line to the browser stands.
    await page.route("**/browser/ticket", async (route) => {
      await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    });
    await page.getByTestId("project-row").filter({ hasText: crew.name }).click();
    await page.getByTestId("browser-toggle").click();
    await address(page).fill(site);
    await address(page).press("Enter");
    await expect(tabs(page)).toHaveText(["Checkout"]);
    await expect(picture(page)).toBeVisible();
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await page.getByTestId("browser-close").click();
    await expect(page.getByTestId("browser-panel")).toHaveCount(0);
    await page.getByTestId("browser-toggle").click();
    await expect(tabs(page)).toHaveText(["Checkout"]);
  });

  test("a right-click on a tab: another beside it, the others closed, and one brought back", async ({ page, context, freshBackend }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openTask(page, freshBackend);
    const menu = page.getByTestId("browser-tab-menu");
    const choose = async (at: Locator, name: string) => {
      await at.click({ button: "right" });
      await menu.getByRole("menuitem", { name, exact: true }).click();
      await expect(menu).toHaveCount(0);
    };
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Checkout"]);

    await tabs(page).first().click({ button: "right" });
    await expect(menu.getByRole("menuitem")).toHaveText(["New tab to the right", "Reload", "Duplicate", "Copy address", "Open in your browser", "Close", "Close other tabs", "Close tabs to the right", "Reopen closed tab"]);
    for (const name of ["Close other tabs", "Close tabs to the right", "Reopen closed tab"]) await expect(menu.getByRole("menuitem", { name })).toBeDisabled();
    // Escape is the menu's, not the task's.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(page.getByTestId("browser-panel")).toBeVisible();

    await choose(tabs(page).first(), "Duplicate");
    await expect(tabs(page)).toHaveText(["Checkout", "Checkout"]);
    await expect(tabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
    // The keyboard is in the address of the new one, which stands beside the first.
    await choose(tabs(page).first(), "New tab to the right");
    await expect(address(page)).toBeFocused();
    await page.keyboard.type(`${site}/receipt`);
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Checkout", "Receipt", "Checkout"]);
    // Also from the page of a new tab.
    await page.getByTestId("browser-new-tab").click();
    await choose(tabs(page).nth(1), "New tab to the right");
    await expect(address(page)).toBeFocused();
    await tabs(page).nth(1).click();

    await choose(tabs(page).nth(1), "Copy address");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`http://${site}/receipt`);
    const own = inOwnBrowser(page);
    await choose(tabs(page).nth(1), "Open in your browser");
    await own;

    await choose(tabs(page).first(), "Close tabs to the right");
    await expect(tabs(page)).toHaveText(["Checkout"]);
    await expect(tabs(page).first()).toHaveAttribute("aria-selected", "true");
    await expect(picture(page)).toBeVisible();
    // Beside the tabs, there also when none is left.
    await choose(tabs(page).first(), "Close");
    await expect(tabs(page)).toHaveCount(0);
    for (let i = 0; i < 3; i++) await choose(page.getByTestId("browser-tabs"), "Reopen closed tab");
    await expect(tabs(page)).toHaveText(["Checkout", "Receipt", "Checkout"]);
    await choose(tabs(page).nth(1), "Close other tabs");
    await expect(tabs(page)).toHaveText(["Receipt"]);
  });

  test("each tab has a profile with accounts of its own, and a project a default one", async ({ page, freshBackend }) => {
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [] });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("project-row").filter({ hasText: crew.name }).click();
    await page.getByTestId("browser-toggle").click();
    const profile = page.getByTestId("browser-profile");
    const pick = async (name: string | RegExp) => {
      await profile.click();
      await page.getByTestId("browser-profile-menu").getByText(name).click();
    };
    const open = async (url: string, title: string) => {
      await address(page).fill(site + url);
      await address(page).press("Enter");
      await expect(page.locator('[data-testid="browser-tab"][aria-selected="true"]')).toContainText(title);
    };
    await expect(profile).toHaveAccessibleName("Profile: Main");
    await open("/account?as=Ann", "Hi Ann");
    await open("/account", "Hi Ann");

    // A new profile for a new tab: another account on the same site, at the same time.
    await page.getByTestId("browser-new-tab").click();
    await pick("New profile…");
    await page.getByTestId("browser-profile-name").fill("Store owner");
    await page.keyboard.press("Enter");
    await expect(profile).toHaveAccessibleName("Profile: Store owner");
    await open("/account", "Signed out");
    await open("/account?as=Bob", "Hi Bob");
    await open("/account", "Hi Bob");
    await expect(tabs(page)).toHaveText(["MHi Ann", "SHi Bob"]);

    // The same page as somebody else, and as nobody.
    await tabs(page).first().click();
    await pick("Store owner");
    await expect(tabs(page).first()).toHaveText("SHi Bob");
    await pick("Incognito");
    await expect(tabs(page).first()).toHaveText("Signed out");
    await pick("Main");
    await expect(tabs(page).first()).toHaveText("MHi Ann");

    // New tabs start with the project's default, which its settings show too.
    await tabs(page).nth(1).click();
    await pick("Start this project's tabs with Store owner");
    await page.getByTestId("browser-new-tab").click();
    await expect(profile).toHaveAccessibleName("Profile: Store owner");
    await expect.poll(async () => (await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).browserProfile).not.toBeNull();

    await tabs(page).nth(1).click();
    await pick("Manage profiles…");
    const list = page.getByTestId("browser-profiles");
    await list.getByRole("button", { name: "Edit Store owner" }).click();
    await page.getByTestId("browser-profile-name").fill("Owner");
    await page.getByRole("radio", { name: "red" }).click();
    await list.getByRole("button", { name: "Save" }).click();
    await expect(profile).toHaveAccessibleName("Profile: Owner");
    await list.getByRole("button", { name: "Sign Owner out everywhere" }).click();
    await page.getByRole("button", { name: "Sign out everywhere", exact: true }).click();
    await expect(tabs(page).nth(1)).toHaveText("OSigned out");
    await list.getByRole("button", { name: "Delete Owner" }).click();
    await page.getByRole("button", { name: "Delete profile" }).click();
    await expect(tabs(page)).toHaveText(["Hi Ann", "Hi Ann"]);
    await expect(profile).toHaveAccessibleName("Profile: Main");
  });

  test("a check that somebody is human can be passed in a Chrome window, except in incognito", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    await page.keyboard.type(`${site}/check`);
    await page.keyboard.press("Enter");
    const bar = page.getByTestId("browser-check");
    const button = bar.getByRole("button", { name: "Open in a window" });
    await expect(button).toBeVisible();
    const menu = async () => {
      await page.getByTestId("browser-profile").click();
      return page.getByTestId("browser-profile-menu");
    };
    await expect((await menu()).getByText("Open in a Chrome window")).toBeVisible();
    await page.getByTestId("browser-profile-menu").getByText("Incognito").click();
    await expect(bar).toContainText("instead of Incognito");
    await expect(button).toBeHidden();
    await expect((await menu()).getByText("Open in a Chrome window")).toBeHidden();
    await page.getByTestId("browser-profile-menu").getByText("Main").click();
    await address(page).fill(`${site}/receipt`);
    await address(page).press("Enter");
    await expect(tabs(page)).toHaveText(["Receipt"]);
    await expect(bar).toBeHidden();
  });

  test("what is selected is copied, and cut", async ({ page, context, freshBackend }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openTask(page, freshBackend);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    await expect(picture(page)).toBeVisible();
    await picture(page).click({ position: { x: 60, y: 96 } });
    await page.keyboard.type("Ada");
    await expect(tabs(page)).toHaveText(["Hello Ada"]);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await page.evaluate(() => navigator.clipboard.writeText("before"));

    // Nothing is selected: the clipboard keeps what it has.
    await page.keyboard.press("ControlOrMeta+c");
    await page.waitForTimeout(300);
    expect(await clipboard()).toBe("before");
    await picture(page).click({ position: { x: 60, y: 96 }, clickCount: 3 });
    await expect.poll(async () => {
      await page.keyboard.press("ControlOrMeta+c");
      return clipboard();
    }).toBe("Ada");
    await page.evaluate(() => navigator.clipboard.writeText("before"));
    await page.keyboard.press("ControlOrMeta+x");
    await expect(tabs(page)).toHaveText(["Hello"]);
    expect(await clipboard()).toBe("Ada");
  });

  test("a question of the page takes no key that was meant for something else", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend, true);
    await page.keyboard.type(`${site}/asks`);
    await page.keyboard.press("Enter");
    await expect(picture(page)).toBeVisible();
    const question = page.getByTestId("browser-dialog");
    const message = page.getByPlaceholder(/message|follow/i).last();

    // While the user writes to the agent.
    await picture(page).click({ position: { x: 60, y: 96 } });
    await message.click();
    await expect(question).toBeVisible();
    await page.keyboard.type("one more thing");
    await expect(message).toHaveValue("one more thing");
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(tabs(page)).toHaveText(["No"]);

    // While they use the page: a space answers nothing, Enter does.
    await picture(page).click({ position: { x: 60, y: 96 } });
    await expect(question).toBeFocused();
    await page.keyboard.press("Space");
    await expect(question).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Yes"]);
  });

  test("a comment goes to the task it was written for, also when another is opened before its picture is saved", async ({ page, freshBackend }) => {
    const workdir = path.join(freshBackend.dataDir, "e2e-folders", "other");
    mkdirSync(workdir, { recursive: true });
    const other = await call<{ id: string }>(freshBackend, "POST", "/tasks", { title: "Another task", prompt: "other", workdir, isolation: "none" });
    await call(freshBackend, "POST", `/tasks/${other.id}/start`);
    await openTask(page, freshBackend, true);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    await expect(picture(page)).toBeVisible();
    let save = () => {};
    const held = new Promise<void>((resolve) => (save = resolve));
    await page.route(/\/attachments/, async (route) => {
      await held;
      await route.continue();
    });
    await page.getByTestId("page-comment-button").click();
    await page.getByTestId("page-comment").click({ position: { x: 60, y: 196 } });
    await page.getByTestId("reply-input").fill("Make it green");
    const upload = page.waitForRequest(/\/attachments/);
    await page.keyboard.press("Enter");
    await upload;
    // Its card is under the panel.
    await page.locator(`[data-task-id="${other.id}"]`).first().press("Enter");
    await expect(page.getByTestId("task-panel-header")).toContainText("Another task");
    const sent = page.waitForResponse((r) => /\/runs\/[^/]+\/input/.test(r.url()) && r.request().method() === "POST");
    save();
    expect((await sent).ok()).toBe(true);
    // Nothing of it is here, and this task takes messages.
    await expect(page.getByTestId("page-comment-block")).toHaveCount(0);
    const message = page.getByPlaceholder(/message|follow/i).last();
    await message.fill("hello other");
    await message.press("Enter");
    await expect(page.getByText(/fake response to:\s*hello other/)).toBeVisible();
    // The comment has that task work: its card changes the column twice, and loses the focus when it does.
    await expect(async () => {
      await page.locator("[data-task-id]").filter({ hasText: "Fix the checkout" }).first().press("Enter");
      await expect(page.getByTestId("task-panel-header")).toContainText("Fix the checkout", { timeout: 2_000 });
    }).toPass();
    await expect(page.getByTestId("page-comment-block")).toContainText('On button "Pay $54.00"');
  });

  test("a comment on a part of the page goes to the agent, or waits above the message box", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend, true);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Checkout"]);
    await expect(picture(page)).toBeVisible();
    const spot = page.getByTestId("page-comment-spot");
    const box = page.getByTestId("page-comment-box");
    const field = box.getByTestId("reply-input");
    const layer = page.getByTestId("page-comment");
    const messages = page.getByTestId("page-comment-block");

    // Pointed at and clicked, with the page none the wiser.
    await page.getByTestId("page-comment-button").click();
    await layer.hover({ position: { x: 60, y: 196 } });
    await expect(spot).toHaveText('button "Pay $54.00"');
    await layer.click({ position: { x: 60, y: 196 } });
    await expect(field).toBeFocused();
    await field.fill("Make it green");
    // Another element, and the words stay.
    await layer.click({ position: { x: 60, y: 96 } });
    await expect(spot).toHaveText('field "Name"');
    await layer.click({ position: { x: 60, y: 196 } });
    await expect(spot).toHaveText('button "Pay $54.00"');
    await page.keyboard.press("Enter");
    await expect(layer).toHaveCount(0);
    await expect(tabs(page)).toHaveText(["Checkout"]);
    await expect(messages).toHaveCount(1);
    await expect(messages).toContainText('On button "Pay $54.00"');
    await expect(page.getByText("Make it green").first()).toBeVisible();

    // Dropped from the toolbar, moved with the arrows, and collected.
    const from = (await page.getByTestId("page-comment-button").boundingBox())!;
    const to = (await picture(page).boundingBox())!;
    await page.mouse.move(from.x + 10, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(to.x + 60, to.y + 100, { steps: 5 });
    await page.mouse.move(to.x + 60, to.y + 96);
    await page.mouse.up();
    await expect(spot).toHaveText('field "Name"');
    await expect(field).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(spot).toHaveText("dropdown select#size");
    await field.fill("Start at Large");
    await page.keyboard.press("ControlOrMeta+Enter");
    const cards = page.getByTestId("reply-card");
    await expect(cards).toHaveCount(1);
    await expect(cards).toContainText("Start at Large");
    // Still commenting: a box around an area is the next one.
    await expect(layer).toBeVisible();
    await page.mouse.move(to.x + 10, to.y + 70);
    await page.mouse.down();
    await page.mouse.move(to.x + 300, to.y + 220, { steps: 4 });
    await page.mouse.up();
    await expect(spot).toHaveText("an area");
    await field.fill("More room here");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(cards).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(layer).toHaveCount(0);
    await expect(page.getByTestId("browser-panel")).toBeVisible();

    // Both go out as one message, with their pictures.
    await page.getByPlaceholder(/message|follow/i).last().press("Enter");
    await expect(cards).toHaveCount(0);
    await expect(messages).toHaveCount(3);
    await expect(page.getByText(/fake response to:[\s\S]*[\\/]page-comment-\w+\.png[\s\S]*[\\/]page-comment-\w+\.png/)).toBeVisible();
  });
});

const linkIn = (page: Page) => page.getByRole("link", { name: `http://${site}/receipt` }).last();
const inOwnBrowser = (page: Page) => page.waitForRequest((r) => new URL(r.url()).pathname === "/open-external" && r.method() === "POST");

/** `FAKE_CLAUDE_TOOL_PROMPT_MARKER`: the turn calls this tool of Agetor's own. */
const uses = (tool: string, args: unknown): string => `__agetor_fake_claude_tool__[browser_${tool}:${JSON.stringify(args)}]`;

test("an agent works in the browser of its task, in sight of the user, and shows its pictures", async ({ page, freshBackend }) => {
  await openTask(page, freshBackend, true, [
    uses("open", { url: `http://${site}/`, size: "phone" }),
    uses("act", { steps: [{ do: "type", on: "#name", text: "Ana" }, { do: "choose", on: "#size", option: "Large" }] }),
    uses("look", { sizes: ["phone", "desktop"], label: "The checkout" }),
  ].join("\n"));
  await expect(tabs(page)).toHaveCount(1);
  await expect(tabs(page).first()).toContainText("Size Large");
  await expect(tabs(page).getByLabel("Opened by an agent")).toBeVisible();

  // Its pictures first: a page that asks something can't be taken a picture of.
  const shots = page.getByTestId("browser-shots");
  await expect(shots).toHaveCount(1, { timeout: 30_000 });

  // The page has the size the agent gave it, and still takes clicks.
  await expect(page.getByTestId("browser-size")).toContainText("An agent keeps this page at 390 × 844");
  await expect(picture(page)).toBeVisible();
  const { x, y, width } = (await picture(page).boundingBox())!;
  const by = width / 390;
  await page.mouse.click(x + 60 * by, y + 195 * by);
  const question = page.getByTestId("browser-dialog");
  await expect(question).toContainText("Pay now?");
  await question.getByRole("button", { name: "OK" }).click();
  await expect(tabs(page).first()).toContainText("Paid");
  await page.getByRole("button", { name: "Fit to panel" }).click();
  await expect(page.getByTestId("browser-size")).toHaveCount(0);

  // Its pictures are in the conversation.
  await shots.scrollIntoViewIfNeeded();
  await expect(shots).toContainText("The checkout");
  await expect(shots.locator("img")).toHaveCount(2);
  await shots.getByRole("button", { name: "Show The checkout, Phone" }).click();
  const viewer = page.getByRole("dialog", { name: "The checkout, Phone" });
  await expect(viewer.getByText("1 of 2")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog", { name: "The checkout, Desktop" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an agent makes a video, and shows a later one beside it", async ({ page, freshBackend }) => {
  const film = (label: string, before?: string) =>
    [uses("record", { do: "start", label, before }), uses("act", { steps: [{ do: "type", on: "#name", text: label }] }), uses("record", { do: "stop" })].join("\n");
  await openTask(page, freshBackend, true, `${uses("open", { url: `http://${site}/` })}\n${film("The bug")}`);
  const videos = page.getByTestId("browser-shots");
  // What the tool answered says why, if there is none.
  await expect(page.getByTestId("transcript-log")).toContainText(/The video is \d+ s long/, { timeout: 30_000 });
  await expect(videos).toHaveCount(1);
  const [, first] = /in ((?:\/|[A-Z]:\\)\S+\.mp4)\. The user/.exec((await page.getByText(/The video is \d+ s long/).last().textContent())!)!;
  await page.getByPlaceholder(/message|follow/i).last().fill(film("The fix", first));
  await page.getByPlaceholder(/message|follow/i).last().press("Enter");
  await expect(videos).toHaveCount(2);
  await expect(videos.last()).toContainText("Before");
  await expect(videos.last().locator("img")).toHaveCount(2);
  await videos.last().getByRole("button", { name: "Play The fix" }).click();
  const viewer = page.getByRole("dialog", { name: "The fix" });
  await expect(viewer).toContainText("After");
  // Both play.
  const players = viewer.getByTestId("browser-video");
  await expect(players).toHaveCount(2);
  for (const player of await players.all()) await expect.poll(() => player.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await page.keyboard.press("Escape");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(".png", "-card.png") });
});

test("an agent gets a profile of the user only with their OK, given in the app", async ({ page, freshBackend }) => {
  await openTask(page, freshBackend, true, uses("open", { url: `http://${site}/account`, profile: "Main" }));
  const card = page.getByTestId("permission-card");
  await expect(card).toContainText("The agent asks for your accounts");
  await expect(card).toContainText("Use your browser profile “Main”");
  await expect(tabs(page)).toHaveCount(0);
  await card.getByRole("button", { name: "Allow for this task" }).click();
  await expect(card).toHaveCount(0);
  await expect(tabs(page).first()).toContainText("Signed out");
  await expect(tabs(page).first()).toHaveAttribute("title", /Profile: Main/);

  // From the next turn on, without a word when the profile says so.
  await page.getByRole("button", { name: /^Profile/ }).click();
  await page.getByRole("menuitem", { name: "Manage profiles" }).click();
  const dialog = page.getByRole("dialog", { name: "Profiles" });
  await dialog.getByRole("button", { name: "Edit Main" }).click();
  await dialog.getByTestId("browser-profile-agents").getByRole("radio", { name: "Never" }).click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await dialog.getByRole("button", { name: "Edit Main" }).click();
  await expect(dialog.getByRole("radio", { name: "Never" })).toBeChecked();
});

test("a web link opens beside the task, and with Cmd/Ctrl or the setting in the user's own browser", async ({ page, freshBackend }) => {
  await openTask(page, freshBackend, true, `See http://${site}/receipt [![Build](http://${site}/badge.png)](http://${site}/account)`);
  const panel = page.getByTestId("browser-panel");
  await browserButton(page).click();
  await expect(panel).toHaveCount(0);

  await linkIn(page).click();
  await expect(tabs(page)).toHaveText(["Receipt"]);
  await expect(address(page)).toHaveValue(`${site}/receipt`);
  await linkIn(page).click();
  await expect(tabs(page)).toHaveText(["Receipt", "Receipt"]);
  // A picture in a link is that link.
  await page.getByTestId("md-image-fallback").last().click();
  await expect(tabs(page)).toHaveText(["Receipt", "Receipt", "Signed out"]);
  await expect(address(page)).toHaveValue(`${site}/account`);

  // A terminal's too.
  await page.getByTestId("task-panel-tab-terminal").click();
  await page.getByTestId("terminal-open").first().click();
  await waitForTerminalReady(page.locator("body"));
  await page.locator(".xterm").click();
  await page.keyboard.type(process.platform === "win32" ? `cls & echo http://${site}/account` : `clear; echo http://${site}/account`);
  await page.keyboard.press("Enter");
  // xterm looks for a link where the pointer is, on a layer over the text.
  const written = page.locator(".xterm-rows").getByText(new RegExp(`^http://${site}/account`));
  await written.hover({ force: true });
  await expect(page.locator(".xterm-cursor-pointer")).toBeVisible();
  await written.click({ force: true });
  await expect(tabs(page)).toHaveText(["Receipt", "Receipt", "Signed out", "Signed out"]);
  await page.getByTestId("task-panel-tab-conversation").click();

  let own = inOwnBrowser(page);
  await linkIn(page).click({ modifiers: ["ControlOrMeta"] });
  await own;
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByTestId("links-open-in").getByRole("radio", { name: "My browser" }).click();
  await page.keyboard.press("Escape");
  own = inOwnBrowser(page);
  await linkIn(page).click();
  await own;
  await expect(tabs(page)).toHaveCount(4);
});

test("a right-click on a web link chooses the profile it opens with", async ({ page, context, freshBackend }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const owner = await call<BrowserProfile>(freshBackend, "POST", "/browser/profiles", { name: "Store owner" });
  await openTask(page, freshBackend, true, `See http://${site}/receipt`);
  const menu = page.getByTestId("link-menu");
  const shown = page.locator('[data-testid="browser-tab"][aria-selected="true"]');
  await browserButton(page).click();

  await linkIn(page).click({ button: "right" });
  await expect(menu.getByRole("menuitem")).toHaveText(["MOpen as MainDefault", "SOpen as Store owner", "Open in Incognito", "Open in your browser", "Copy link"]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId("task-panel-header")).toBeVisible();

  await linkIn(page).click({ button: "right" });
  await menu.getByTestId(`link-menu-${owner.id}`).click();
  await expect(shown).toHaveText("SReceipt");
  await expect(shown).toHaveAttribute("title", /Profile: Store owner/);
  await linkIn(page).click({ button: "right" });
  await menu.getByText("Open in Incognito").click();
  await expect(shown).toHaveAttribute("title", /Profile: Incognito/);
  // A plain click keeps to the default.
  await linkIn(page).click();
  await expect(tabs(page)).toHaveCount(3);
  await expect(shown).toHaveAttribute("title", /Profile: Main/);

  await linkIn(page).click({ button: "right" });
  await menu.getByText("Copy link").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`http://${site}/receipt`);
  const own = inOwnBrowser(page);
  await linkIn(page).click({ button: "right" });
  await menu.getByText("Open in your browser").click();
  await own;
  await expect(tabs(page)).toHaveCount(3);

  // A terminal's link too.
  await page.getByTestId("task-panel-tab-terminal").click();
  await page.getByTestId("terminal-open").first().click();
  await waitForTerminalReady(page.locator("body"));
  await page.locator(".xterm").click();
  await page.keyboard.type(process.platform === "win32" ? `cls & echo http://${site}/account` : `clear; echo http://${site}/account`);
  await page.keyboard.press("Enter");
  const written = page.locator(".xterm-rows").getByText(new RegExp(`^http://${site}/account`));
  await written.hover({ force: true });
  await expect(page.locator(".xterm-cursor-pointer")).toBeVisible();
  await written.click({ button: "right", force: true });
  await menu.getByTestId(`link-menu-${owner.id}`).click();
  await expect(shown).toHaveText("SSigned out");
  // Only there: xterm follows a link with every button.
  await expect(tabs(page)).toHaveCount(4);
});

test("a web link in the Git dialog closes it for the page, unless something is written there", async ({ page, freshBackend }) => {
  const shop = path.join(freshBackend.dataDir, "e2e-folders", "shop");
  mkdirSync(shop, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: shop });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/e2e-org/shop.git"], { cwd: shop });
  const issue = {
    number: 7, title: "Receipt is empty", state: "open", html_url: "https://github.com/e2e-org/shop/issues/7", user: { login: "ada" },
    assignees: [], labels: [], comments: 0, body: `See http://${site}/receipt`, created_at: "2026-12-20T09:00:00Z", updated_at: "2026-12-20T09:00:00Z",
  };
  const stub = await startGitHubStub(freshBackend.githubStubPort, [
    { method: "GET", path: "/user", body: { login: "ada", id: 1 } },
    { method: "GET", path: "/repos/e2e-org/shop", body: { permissions: { push: true }, default_branch: "main" } },
    { method: "GET", path: "/repos/e2e-org/shop/issues/7", body: issue },
    { method: "GET", path: "/repos/e2e-org/shop/issues", body: [issue] },
    { method: "GET", path: /./, body: [] },
    { method: "POST", path: "/graphql", body: { data: {} } },
  ]);
  try {
    await openTask(page, freshBackend, true);
    const git = page.getByRole("dialog");
    await page.getByRole("button", { name: "Git", exact: true }).press("Enter");
    await git.getByRole("tab", { name: "Issues" }).or(git.getByRole("button", { name: "Issues", exact: true })).first().click();
    await git.getByRole("button", { name: "#7 Receipt is empty" }).click();
    await linkIn(page).click();
    await expect(git).toHaveCount(0);
    await expect(tabs(page)).toHaveText(["Receipt"]);

    // It opens again where it was. With a comment that is being written it stays, and the page opens over it.
    await page.getByRole("button", { name: "Git", exact: true }).press("Enter");
    await git.getByPlaceholder(/comment/i).first().fill("I will look at it");
    await linkIn(page).click();
    await expect(tabs(inWindow(page))).toHaveText(["Receipt", "Receipt"]);
    await inWindow(page).getByTestId("browser-close").click();
    await expect(inWindow(page)).toHaveCount(0);
    await expect(git.getByPlaceholder(/comment/i).first()).toHaveValue("I will look at it");
    // With a profile that was chosen too.
    await linkIn(page).click({ button: "right" });
    await page.getByTestId("link-menu").getByText("Open in Incognito").click();
    await expect(tabs(inWindow(page))).toHaveCount(3);
    await expect(inWindow(page).locator('[data-testid="browser-tab"][aria-selected="true"]')).toHaveAttribute("title", /Profile: Incognito/);
    await inWindow(page).getByTestId("browser-close").click();
    await git.getByPlaceholder(/comment/i).first().fill("");
    await linkIn(page).click({ button: "right" });
    await page.getByTestId("link-menu").getByText("Open in Incognito").click();
    await expect(git).toHaveCount(0);
    await expect(tabs(page)).toHaveCount(4);
  } finally {
    await stub.close();
  }
});

test("a web link in the view of a pipeline, in a handoff there and in a dialog opens in a window", async ({ page, freshBackend }) => {
  test.slow();
  const workdir = path.join(freshBackend.dataDir, "e2e-folders", "shop");
  mkdirSync(workdir, { recursive: true });
  const agent = await createProfileRest(freshBackend, "Planner");
  const plan = makeStep({ id: "plan", name: "Plan", agentProfileId: agent, instructions: `Plan it. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:rich` });
  const pipelineId = await createPipelineRest(freshBackend, "Plan it", [plan], []);
  const { id } = await call<{ id: string }>(freshBackend, "POST", "/tasks", { title: "Fix the checkout", prompt: `See http://${site}/receipt`, workdir, isolation: "none", pipelineId });
  await startTaskRest(freshBackend, id);
  await waitForPipelineRest(freshBackend, id, (t) => t.pipelineRun?.status === "done", 45_000);
  await gotoApp(page, freshBackend.bootBase);
  await boardCardById(page, id).click();
  const view = page.getByTestId("pipeline-run-view");
  const shown = inWindow(page);

  // The goal, and what a step handed off.
  await view.getByTestId("pipeline-run-goal-toggle").click();
  await linkIn(page).click();
  await expect(tabs(shown)).toHaveText(["Receipt"]);
  await page.keyboard.press("Escape");
  await expect(shown).toHaveCount(0);
  await expect(view).toBeVisible();
  const chip = (within: Page | Locator) => within.locator('[data-artifact-kind="url"]');
  await view.getByTestId("pipeline-run-history-row").getByRole("button").first().click();
  await chip(view).click();
  await expect(tabs(shown)).toHaveCount(2);
  await expect(address(page)).toHaveValue("example.invalid/pr/1");
  await shown.getByTestId("browser-close").click();
  const own = inOwnBrowser(page);
  await chip(view).click({ modifiers: ["ControlOrMeta"] });
  await own;
  // The core of this test opens nothing outside.
  await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // In a dialog, which stays.
  const handoff = page.getByTestId("handoff-dialog");
  await view.getByTestId("handoff-card-questions").click();
  await chip(handoff).click();
  await expect(tabs(shown)).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(shown).toHaveCount(0);
  await expect(handoff).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(handoff).toHaveCount(0);

  // The step's own panel has room beside it, with the same tabs. A window over it takes the link alone.
  await page.locator('[data-testid="pipeline-step-node"][data-step-id="plan"]').click();
  const card = page.locator('[data-testid="handoff-card"][data-variant="transcript"]');
  await chip(card).click();
  await expect(shown).toHaveCount(0);
  await expect(tabs(page)).toHaveCount(4);
  await card.getByTestId("handoff-card-questions").click();
  await chip(handoff).click();
  await expect(tabs(shown)).toHaveCount(5);
  await shown.getByTestId("browser-close").click();
  await page.keyboard.press("Escape");
  await expect(tabs(page)).toHaveCount(5);

  // Where no task or project is on the screen, in a browser of its own.
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Pipelines", exact: true }).click();
  await expect(page.getByTestId("pipelines-page")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByRole("dialog").getByRole("button", { name: "Git Integration" }).click();
  await page.getByRole("button", { name: "Setup guide" }).click();
  await page.getByRole("button", { name: "GitHub's token documentation" }).click();
  await expect(tabs(shown)).toHaveCount(1);
  await expect(address(page)).toHaveValue(/^docs\.github\.com/);
});

/** A newer Ubuntu starts no Chrome that was only downloaded (`keepsDownloadsOut` in `browser/find.ts`). */
function downloadsStart(): boolean {
  try {
    return process.getuid?.() === 0 || readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() !== "1";
  } catch {
    return true;
  }
}

test.describe("Without a browser on the computer", () => {
  test.use({ backendEnv: { AGETOR_BROWSER_BIN: "/nowhere/chrome" } });
  test("a web link opens in the user's own", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend, true, `See http://${site}/receipt`);
    const own = inOwnBrowser(page);
    await linkIn(page).click();
    await own;
    await expect(tabs(page)).toHaveCount(0);
    await linkIn(page).click({ button: "right" });
    await expect(page.getByTestId("link-menu").getByRole("menuitem")).toHaveText(["Open in your browser", "Copy link"]);
  });
  test("a Chrome is offered where it would start, and nothing is fetched before the button", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    const problem = page.getByTestId("browser-problem");
    if (downloadsStart()) {
      await expect(problem).toContainText("There is no Chrome on this computer");
      await expect(problem.getByTestId("browser-download")).toBeEnabled();
    } else {
      await expect(problem).toContainText("Install one from its maker's site");
      await expect(problem.getByTestId("browser-download")).toHaveCount(0);
    }
    await expect(problem.getByTestId("browser-download-progress")).toHaveCount(0);
  });
});

test("what a review step pins on the page is seen there, can be taken away, and goes to the step that works on it", async ({ page, freshBackend }) => {
  const workdir = path.join(freshBackend.dataDir, "e2e-folders", "shop");
  mkdirSync(workdir, { recursive: true });
  const agent = await call<{ id: string }>(freshBackend, "POST", "/agent-profiles", { name: "Shop Agent", harness: "claude-code", model: "claude-opus-4-8", mode: "auto", instructions: "", skills: [] });
  const step = (id: string, x: number, name: string, instructions: string, type = "agent") => ({
    id, name, type, instructions, agentProfileId: type === "agent" ? agent.id : null, position: { x, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any",
  });
  const review = [
    uses("open", { url: `http://${site}/` }),
    uses("comment", { on: "#pay", text: "Say when it will be charged." }),
    uses("comment", { on: "#name", text: "Fill it in for them." }),
    // It hands off on the reminder.
    "__agetor_fake_claude_handoff__:done",
  ].join("\n");
  const pipeline = await call<{ id: string }>(freshBackend, "POST", "/pipelines", {
    name: "Checked", description: "", maxSteps: 9,
    graph: {
      steps: [step("review", 0, "Review", review), step("look", 300, "My look", "Look at it", "human"), step("build", 600, "Build", "__agetor_fake_helper_hang__")],
      edges: [{ id: "a", from: "review", to: "look", label: "" }, { id: "b", from: "look", to: "build", label: "" }],
      startStepId: "review",
    },
  });
  const { id } = await call<{ id: string }>(freshBackend, "POST", "/tasks", { title: "Fix the checkout", prompt: "Fix it", workdir, isolation: "none", pipelineId: pipeline.id });
  await call(freshBackend, "POST", `/tasks/${id}/start`);
  await gotoApp(page, freshBackend.bootBase);
  await page.getByTestId("project-row").filter({ hasText: "Earlier tasks" }).click();
  await page.locator(`[data-task-id="${id}"]`).first().click();
  await page.locator('[data-testid="pipeline-step-node"][data-step-id="review"]').click();

  // In the conversation of the step.
  const said = page.getByTestId("browser-shots");
  await expect(said).toHaveCount(2);
  await expect(said.first()).toContainText("Say when it will be charged.");
  await said.first().scrollIntoViewIfNeeded();
  await expect(said.first().locator("img")).toBeVisible();

  await browserButton(page).click();
  const pins = page.getByTestId("page-pin");
  await expect(pins).toHaveCount(2);
  const pay = pins.filter({ hasText: "1" });
  await expect(pay).toHaveAccessibleName('Comment 1 by Review, on button "Pay $54.00"');
  await pay.click();
  const card = page.getByTestId("page-pin-card");
  await expect(card).toContainText("Say when it will be charged.");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("browser-panel")).toBeVisible();
  await pins.filter({ hasText: "2" }).click();
  await card.getByRole("button", { name: "Remove" }).click();
  await expect(pins).toHaveCount(1);

  const { task } = await call<{ task: { pipelineRun: { humanSteps: { seq: number }[] } } }>(freshBackend, "GET", `/tasks/${id}/pipeline`);
  await call(freshBackend, "POST", `/tasks/${id}/pipeline/review`, { stepId: "look", seq: task.pipelineRun.humanSteps[0]!.seq, decision: "accept" });
  await pins.click();
  await expect(card).toContainText("Build is on it");
  await expect(card.getByRole("button", { name: "Remove" })).toHaveCount(0);
  const { steps } = await call<{ steps: { pipelineStepId: string; prompt: string }[] }>(freshBackend, "GET", `/tasks/${id}/pipeline`);
  const { prompt } = steps.find((s) => s.pipelineStepId === "build")!;
  expect(prompt).toContain('"Review" looked at the running app and pinned this comment on it.');
  expect(prompt).toContain("Say when it will be charged.");
  expect(prompt).not.toContain("Fill it in for them.");
});

test("the project's end-to-end tests run beside the task, and a comment on the picture of a failure goes to the agent", async ({ page, freshBackend: b }) => {
  test.skip(!canRunTests(), "Node is too old to put the hook in front of the command");
  // It runs the project's tests twice.
  test.setTimeout(120_000);
  const workdir = path.join(b.dataDir, "e2e-folders", "shop");
  mkdirSync(workdir, { recursive: true });
  plantTests(workdir, `http://${site}/shop`);
  const { id } = await call<{ id: string }>(b, "POST", "/tasks", { title: "Fix the cart", prompt: "p", workdir, isolation: "none" });
  await call(b, "POST", `/tasks/${id}/start`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await gotoApp(page, b.bootBase);
  await page.getByTestId("project-row").filter({ hasText: "Earlier tasks" }).click();
  await page.locator(`[data-task-id="${id}"]`).first().click();
  await page.getByTestId("task-panel-tab-tests").click();
  const pane = page.getByTestId("task-tests");
  const row = (title: string) => pane.getByTestId("task-test").filter({ hasText: title });
  await expect(pane.getByTestId("task-tests-summary")).toHaveText("2 tests, not run here yet");

  // While they run the user can watch, and stop them.
  writeFileSync(path.join(workdir, "__SLOW__"), "");
  await pane.getByTestId("task-tests-run").click();
  await pane.getByRole("button", { name: "Watch" }).click();
  await expect(tabs(page)).toHaveText("Cart");
  await expect(page.getByTestId("browser-tested")).toHaveText("A test runs here, at 800 × 600. You can watch it.");
  await expect(address(page)).toHaveJSProperty("readOnly", true);
  await expect(page.getByTestId("page-comment-button")).toHaveAttribute("aria-disabled", "true");
  await pane.getByTestId("task-tests-stop").click();
  await expect(pane).toContainText("The last run was stopped.");
  await expect(tabs(page)).toHaveCount(0);
  await browserButton(page).click();

  rmSync(path.join(workdir, "__SLOW__"));
  await pane.getByTestId("task-tests-run").click();
  await expect(pane.getByTestId("task-tests-summary")).toHaveText("1 passed1 failed", { timeout: 30_000 });
  await expect(row("adds an item")).toHaveAttribute("data-status", "passed");
  await expect(row("adds an item").getByTestId("task-test-result")).toHaveCount(0);
  const failed = row("shows the discount");
  await expect(failed.getByRole("list", { name: "Steps" }).getByRole("listitem").last()).toContainText("expect getByText('Discount') to be visible");
  await expect(failed).toContainText("tests/cart.e2e.mjs:7");
  await expect(failed.getByRole("button", { name: /Video/ })).toBeVisible();

  const shot = failed.getByTestId("task-test-picture");
  await shot.scrollIntoViewIfNeeded();
  const box = (await shot.boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 60, { steps: 4 });
  await page.mouse.up();
  await failed.getByRole("textbox").fill("The banner is missing here");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(".png", "-failed.png") });
  await failed.getByTestId("reply-menu-button").click();
  await page.getByTestId("reply-menu-send").click();
  await page.getByTestId("task-panel-tab-conversation").click();
  await expect(page.locator("#task-panel-tabpanel-conversation")).toContainText("The banner is missing here");
  await expect(page.locator("#task-panel-tabpanel-conversation")).toContainText("the test “cart > shows the discount”, which failed");

  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  // One of them alone, and what failed again.
  await page.getByTestId("task-panel-tab-tests").click();
  const { last } = await call<TaskWebTests>(b, "GET", `/tasks/${id}/tests`);
  await pane.getByTestId("task-tests-run-failed").click();
  await expect.poll(async () => { const now = await call<TaskWebTests>(b, "GET", `/tasks/${id}/tests`); return now.running === null && now.last!.at > last!.at; }, { timeout: 60_000 }).toBe(true);
  await expect(pane.getByTestId("task-tests-summary")).toHaveText("1 passed1 failed");
});
