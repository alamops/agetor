import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Connection } from "../src/shared/connections.ts";
import type { Crew } from "../src/shared/crew.ts";
import { startTestService, type TestService } from "../src/test-mcp-service.ts";

/**
 * The MCP servers of a project (docs/architecture/connections.md): connecting one, signing in, what its agents may do there,
 * and the question before something is changed. On a real core with the fake Claude driver and a service on this computer.
 */

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function project(backend: E2EBackend, more: Record<string, unknown> = {}): Promise<Crew> {
  const dir = path.join(backend.dataDir, "e2e-folders", "shop");
  mkdirSync(dir, { recursive: true });
  await call(backend, "POST", "/projects", { path: dir, name: "shop" });
  return call<Crew>(backend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: dir }], ...more });
}

/** Where pictures of the screens go when somebody wants to look at them. */
const shot = async (page: Page | Locator, name: string) => {
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });
};
const tab = (page: Page, name: string) => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name }).click();
const chat = (page: Page): Locator => page.getByTestId("project-chat");
const say = async (page: Page, name: string, args: unknown) => {
  await chat(page).getByTestId("send-textarea").fill(`__agetor_fake_claude_tool__[${name}:${JSON.stringify(args)}]`);
  await chat(page).getByTestId("send-textarea").press("Enter");
};
const crewNow = (backend: E2EBackend, id: string) => call<Crew>(backend, "GET", `/crews/${id}`);

test.describe("The MCP servers of a project", () => {
  test.describe.configure({ timeout: 90_000 });
  let service: TestService;
  test.beforeEach(() => {
    service = startTestService();
  });
  test.afterEach(() => service.stop());

  test("a server is connected with a sign-in in the browser, and its tools get their levels", async ({ page, freshBackend }) => {
    const crew = await project(freshBackend);
    // There is no app window here that could open the user's browser, so the test is the user: they say yes on the page.
    let opens = false;
    await page.route("**/open-external", async (route) => {
      const { url } = route.request().postDataJSON() as { url: string };
      if (!opens) return route.fulfill({ json: { opened: false, url } });
      await route.fulfill({ json: { opened: true, url } });
      expect(await (await fetch(url)).text()).toContain("Signed in to Our chat");
    });
    await gotoApp(page, freshBackend.bootBase);
    await tab(page, "Setup");
    const section = page.getByTestId("project-connections");
    await expect(section).toContainText("None connected.");
    await section.getByRole("button", { name: "Connect MCP servers" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("connection-new-supabase")).toBeVisible();
    await shot(page, "1-choose");

    await dialog.getByTestId("connection-new-slack").click();
    await expect(dialog).toContainText("Copy the Client ID");
    await dialog.getByTestId("connection-save").click();
    await expect(dialog.getByRole("alert")).toHaveText("The Client ID of your app is missing.");
    await shot(page, "2-slack");
    await dialog.getByRole("button", { name: "Back" }).click();

    await dialog.getByTestId("connection-new-own").click();
    await dialog.getByLabel("Name", { exact: true }).fill("Our chat");
    await dialog.getByLabel("Address", { exact: true }).fill(service.url);
    await dialog.getByTestId("connection-save").click();
    // A sign-in that can't begin says so, and is one press away.
    await expect(dialog).toContainText("Your browser could not be opened.");
    await expect(dialog.getByTestId("connection-state")).toContainText("It waits for you to sign in");
    await shot(page, "2b-sign-in");
    opens = true;
    await dialog.getByTestId("connection-sign-in").click();
    await expect(dialog.getByTestId("connection-state")).toHaveText("Connected, and signed in", { timeout: 20_000 });
    await dialog.getByTestId("connection-tools").click();
    await expect(dialog.getByTestId("connection-tool")).toHaveCount(3);
    await dialog.getByTestId("connection-tool-delete_channel-off").click();
    await expect.poll(async () => (await crewNow(freshBackend, crew.id)).connections).toMatchObject([{ read: "allowed", change: "ask", tools: { delete_channel: "off" } }]);
    await shot(page, "3-levels");
    await dialog.getByTestId("connection-done").click();
    await expect(dialog).toHaveCount(0);
    await expect(section).toContainText("3 tools");
    await expect(section).toContainText("Reading: allowed, changing: ask me, 1 tool set apart");
    await shot(page, "4-setup");

    // The service ends the sign-in: the project says so, and signing in again is one press.
    service.expire(true);
    const [connection] = await call<Connection[]>(freshBackend, "GET", "/connections");
    await call(freshBackend, "POST", `/connections/${connection!.id}/check`);
    await expect(section).toContainText("Not signed in");
    await section.getByRole("button", { name: "What agents may do with Our chat" }).click();
    await dialog.getByTestId("connection-sign-in").click();
    await expect(dialog.getByTestId("connection-state")).toHaveText("Connected, and signed in", { timeout: 20_000 });

    await dialog.getByTestId("connection-remove").click();
    await page.getByRole("dialog", { name: "Remove Our chat from Agetor?" }).getByRole("button", { name: "Remove" }).click();
    await expect(section).toContainText("None connected.");
    expect((await crewNow(freshBackend, crew.id)).connections).toEqual([]);
    expect(await call<Connection[]>(freshBackend, "GET", "/connections")).toEqual([]);
  });

  test("the orchestrator reads by itself and asks before it changes something", async ({ page, freshBackend }) => {
    const { id } = await call<Connection>(freshBackend, "POST", "/connections", { name: "Team chat", url: service.keyUrl, auth: "key", secrets: { Authorization: `Bearer ${service.key}` } });
    const crew = await project(freshBackend, { connections: [{ connectionId: id }] });
    await gotoApp(page, freshBackend.bootBase);
    await say(page, "find_service_tools", { service: "Team chat" });
    await expect(chat(page)).toContainText("search_messages (reads, allowed)", { timeout: 20_000 });
    await say(page, "use_service_tool", { service: "Team chat", tool: "send_message", arguments: { channel: "general", text: "The cart is fixed." } });
    const card = page.getByTestId("permission-card");
    await expect(card).toContainText("The agent asks to use a service", { ignoreCase: true, timeout: 20_000 });
    await expect(card).toContainText("Team chat: send_message");
    await expect(card).toContainText("text: The cart is fixed.");
    expect(service.calls).toEqual([]);
    await shot(page, "5-question");
    await card.getByTestId("permission-option-always").click();
    await expect.poll(() => service.calls).toEqual([{ tool: "send_message", args: { channel: "general", text: "The cart is fixed." } }]);
    expect((await crewNow(freshBackend, crew.id)).connections[0]!.tools).toEqual({ send_message: "allowed" });

    // What the service says may hide instructions: what the user allowed for good is asked about again until they trust it.
    await say(page, "use_service_tool", { service: "Team chat", tool: "search_messages", arguments: { query: "cart" } });
    const outside = page.getByTestId("lead-outside");
    await expect(outside).toContainText("What Team chat says", { timeout: 20_000 });
    await say(page, "use_service_tool", { service: "Team chat", tool: "send_message", arguments: { channel: "general", text: "Again." } });
    await expect(card).toBeVisible();
    await expect(card.getByTestId("permission-option-always")).toHaveCount(0);
    await shot(page, "6-outside");
    await card.getByTestId("permission-option-reject").click();
    await expect(card).toHaveCount(0);
    await outside.getByTestId("lead-outside-trust").click();
    await expect(outside).toHaveCount(0);
    expect(service.calls.map((c) => c.tool)).toEqual(["send_message", "search_messages"]);
  });

  test("a new project uses what another one connected, and a server that can't be reached says why", async ({ page, freshBackend }) => {
    await call(freshBackend, "POST", "/connections", { name: "Team chat", url: service.keyUrl, auth: "key", secrets: { Authorization: "Bearer wrong" } });
    await project(freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    await page.getByRole("button", { name: "New project" }).first().click();
    const form = page.getByRole("dialog", { name: "New project" });
    await form.getByTestId("project-name").fill("Backend");
    await form.getByTestId("project-connections").getByRole("button", { name: "Connect MCP servers" }).click();
    const dialog = page.getByRole("dialog", { name: "Connect an MCP server" });
    await dialog.getByTestId("connection-use-Team chat").click();
    const one = page.getByRole("dialog", { name: "Team chat" });
    await expect(one.getByTestId("connection-state")).toContainText("It doesn't accept the key.");
    // A key that was typed wrong is typed again, and what is there is never shown.
    await one.getByTestId("connection-edit").click();
    await expect(one.getByTestId("connection-headers")).toHaveValue("");
    await expect(one).toContainText("Saved: Authorization.");
    // Another server never gets what this one had.
    await one.getByTestId("connection-url").fill("https://other.example/mcp");
    await expect(one).toContainText("This is another server.");
    await one.getByTestId("connection-save").click();
    await expect(one).toContainText("Give at least one header.");
    await one.getByTestId("connection-url").fill(service.keyUrl);
    await expect(one).toContainText("Saved: Authorization.");
    await one.getByTestId("connection-headers").fill(`Authorization: Bearer ${service.key}`);
    await one.getByTestId("connection-save").click();
    await expect(one.getByTestId("connection-state")).toHaveText("Connected", { timeout: 20_000 });
    // A group takes its tools along when it is lowered.
    await one.getByTestId("connection-tools").click();
    await one.getByTestId("connection-tool-send_message-allowed").click();
    await one.getByTestId("connection-tools").click();
    await expect(one).toContainText("1 set apart");
    await one.getByTestId("connection-change-off").click();
    await expect(one).toContainText("All as above");
    await one.getByTestId("connection-change-allowed").click();
    await one.press("Escape");
    await expect(one).toHaveCount(0);
    await form.getByTestId("create-project").click();
    await expect(form).toHaveCount(0);
    const backend = (await call<Crew[]>(freshBackend, "GET", "/crews")).find((c) => c.name === "Backend")!;
    expect(backend.connections).toMatchObject([{ read: "allowed", change: "allowed", tools: {}, trusted: false }]);
  });
});
