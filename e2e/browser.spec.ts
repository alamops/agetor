import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";

/**
 * Agetor's own browser (docs/architecture/browser.md) on a real Chrome: beside
 * a task and beside a project, with a page this file serves.
 */

const PAGES: Record<string, string> = {
  "/": `<title>Checkout</title>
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
  "/receipt": "<title>Receipt</title><h1>Receipt</h1>",
};

let server: Server;
let site: string;
test.beforeAll(async () => {
  server = createServer((req, res) => {
    const body = PAGES[req.url ?? "/"];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(body ?? "nothing");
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

const tabs = (page: Page) => page.getByTestId("browser-tab");
const address = (page: Page) => page.getByTestId("browser-address");
const picture = (page: Page) => page.getByTestId("browser-page");

async function openTask(page: Page, backend: E2EBackend): Promise<void> {
  const workdir = path.join(backend.dataDir, "e2e-folders", "shop");
  mkdirSync(workdir, { recursive: true });
  const { id } = await call<{ id: string }>(backend, "POST", "/tasks", { title: "Fix the checkout", prompt: "p", workdir, isolation: "none" });
  await gotoApp(page, backend.bootBase);
  await page.getByTestId("project-row").filter({ hasText: "Earlier tasks" }).click();
  await page.locator(`[data-task-id="${id}"]`).first().click();
  await page.getByTestId("browser-toggle").click();
  await expect(address(page)).toBeFocused();
}

test.describe("The browser in the app", () => {
  test("a page beside a task: clicks, keys, lists, questions and tabs", async ({ page, freshBackend }) => {
    await openTask(page, freshBackend);
    await page.keyboard.type(site);
    await page.keyboard.press("Enter");
    await expect(tabs(page)).toHaveText(["Checkout"]);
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
    await page.getByTestId("browser-toggle").click();
    await expect(tabs(page)).toHaveText(["Receipt"]);
    await expect(picture(page)).toBeVisible();
  });

  test("a project has a browser of its own beside the conversation", async ({ page, freshBackend }) => {
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { name: "Storefront", folders: [] });
    await gotoApp(page, freshBackend.bootBase);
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
});
