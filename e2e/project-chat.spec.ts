import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { createStackAccount, createStackViaApi, gotoApp, openSettingsGeneral, seedLimitState } from "./helpers";
import { crewFileScopes } from "../src/shared/crew-lead.ts";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * The chat with a project's orchestrator (docs/architecture/crew-lead.md), on
 * a real core with the fake Claude driver. The fake answers with what it was
 * sent, or with what a tool of the project answered.
 */

const ASK = "__agetor_fake_claude_ask__";
const TOOL = "__agetor_fake_claude_tool__";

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

async function project(backend: E2EBackend, name: string, more: Partial<Crew> = {}): Promise<{ crew: Crew; dir: string }> {
  const dir = path.join(backend.dataDir, "e2e-folders", name.toLowerCase());
  mkdirSync(path.join(dir, "src"), { recursive: true });
  writeFileSync(path.join(dir, "src", "prices.ts"), "export const cents = 100;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  await call(backend, "POST", "/projects", { path: dir, name });
  return { crew: await call<Crew>(backend, "POST", "/crews", { leadOff: false, name, instructions: "Prices are in cents.", folders: [{ path: dir }], ...more }), dir };
}

const leadOf = async (backend: E2EBackend, crew: Crew): Promise<Task | undefined> =>
  (await call<Task[]>(backend, "GET", "/tasks")).find((t) => t.crewLeadOf === crew.id);

const chat = (page: Page): Locator => page.getByTestId("project-chat");
const box = (page: Page): Locator => chat(page).getByTestId("send-textarea");
const log = (page: Page): Locator => chat(page).getByTestId("transcript-log");
const harnessPicker = (page: Page): Locator => page.getByTestId("lead-harness-trigger");
const harnessOption = (page: Page, id: string): Locator => page.getByTestId("lead-harness-popover").locator(`[data-value="${id}"]`);
const pickHarness = async (page: Page, id: string): Promise<void> => {
  await harnessPicker(page).click();
  await harnessOption(page, id).click();
};
const row = (page: Page, name: string): Locator => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
const tab = (page: Page, name: string): Locator => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name });

test.describe("A project's chat", () => {
  test.describe.configure({ timeout: 90_000 });

  test("the first message makes the conversation, with the brief folded away", async ({ page, freshBackend }) => {
    const { crew } = await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);

    await expect(chat(page).getByTestId("project-chat-empty")).toContainText("Talk about Storefront");
    await page.getByTestId("lead-model").selectOption("sonnet-5");
    await expect.poll(async () => (await leadOf(freshBackend, crew))?.model).toBe("sonnet-5");

    // What is typed is kept when the tab changes.
    await box(page).fill(`${TOOL}[list_setup:{}]`);
    await tab(page, "Setup").click();
    await expect(chat(page)).toHaveCount(0);
    await tab(page, "Conversation").click();
    await expect(box(page)).toHaveValue(`${TOOL}[list_setup:{}]`);
    await box(page).press("Enter");

    // The answer came through the project's own tools.
    await expect(log(page)).toContainText("Prices are in cents.");
    await expect(box(page)).toHaveValue("");
    const brief = log(page).getByTestId("project-brief-block");
    await expect(brief).toHaveAttribute("data-state", "collapsed");
    await brief.getByRole("button").click();
    await expect(brief).toHaveAttribute("data-state", "expanded");

    // The second message goes on with the same conversation, without the brief.
    await box(page).fill("And the shipping?");
    await box(page).press("Enter");
    await expect(log(page)).toContainText("And the shipping?");
    await expect(log(page).getByTestId("project-brief-block")).toHaveCount(1);

    // It is no task of the project.
    await expect(page.getByTestId("tasks-panel").locator("[data-task-id]")).toHaveCount(0);
  });

  test("a question marks its project, and is answered in the chat", async ({ page, freshBackend }) => {
    await project(freshBackend, "Billing");
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    await row(page, "Storefront").click();
    await box(page).fill(`${ASK} which one?`);
    await box(page).press("Enter");
    await expect(chat(page).getByTestId("task-panel-waiting")).toBeVisible();

    await tab(page, "Setup").click();
    await expect(tab(page, "Conversation").getByRole("img", { name: "Waits for you" })).toBeVisible();
    await row(page, "Billing").click();
    await expect(row(page, "Storefront").getByRole("img", { name: "Waits for you" })).toBeVisible();

    await row(page, "Storefront").click();
    await expect(log(page).locator("[data-interaction-id]")).toBeVisible();
    await page.getByTestId("lead-stop").click();
    await expect(row(page, "Storefront").getByRole("img", { name: "Waits for you" })).toHaveCount(0);
  });

  test("a reply that came while another project was open is marked until it is read", async ({ page, freshBackend }) => {
    await project(freshBackend, "Billing");
    const { crew } = await project(freshBackend, "Storefront");
    // The fake answers at once: the page must hear the end of the turn, and know whose it was.
    await call(freshBackend, "POST", `/crews/${crew.id}/lead`, {});
    const connected = page.waitForResponse((r) => new URL(r.url()).pathname === "/events");
    await gotoApp(page, freshBackend.bootBase);
    await connected;
    await row(page, "Billing").click();
    await expect(row(page, "Billing")).toHaveAttribute("aria-current", "page");
    await call(freshBackend, "POST", `/crews/${crew.id}/messages`, { text: `How is it going? ${TOOL}[list_setup:{}]` });
    await expect(row(page, "Storefront").getByRole("img", { name: "New reply" })).toBeVisible();
    // The toast names the project, and leads to the chat rather than to a task panel.
    await page.locator("[data-sonner-toast]").filter({ hasText: "New reply" }).getByRole("button", { name: "Open" }).click();
    await expect(row(page, "Storefront")).toHaveAttribute("aria-current", "page");
    await expect(log(page)).toContainText("How is it going?");
    await expect(page.getByTestId("task-panel-title")).toHaveCount(0);
    await expect(row(page, "Storefront").getByRole("img", { name: "New reply" })).toHaveCount(0);
  });

  test("@ lists the project's files, and Cmd/Ctrl+F searches the side it is pressed on", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    const name = crewFileScopes(crew.folders)[0]!.name;
    await gotoApp(page, freshBackend.bootBase);
    await box(page).click();
    await box(page).pressSequentially("Look at @prices");
    await page.getByRole("option", { name: /prices\.ts/ }).click();
    await expect(box(page)).toHaveValue(new RegExp(`Look at @${name}/src/prices\\.ts`));
    await box(page).press("Enter");
    // Sent as the path the agent can open.
    await expect(log(page)).toContainText(path.join(dir, "src", "prices.ts"));

    await box(page).focus();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(chat(page).getByRole("textbox", { name: "Search messages" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(chat(page).getByRole("textbox", { name: "Search messages" })).toHaveCount(0);
    await page.getByTestId("tasks-new").focus();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(chat(page).getByRole("textbox", { name: "Search messages" })).toHaveCount(0);
    await expect(page.getByTestId("tasks-panel").getByRole("textbox", { name: /search/i })).toBeFocused();
  });

  test("it prepares a task that starts with Run, and is told when that has finished", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront", { autonomy: "propose" });
    await gotoApp(page, freshBackend.bootBase);
    const start = { key: "k1", title: "Fix the prices", brief: "They are in cents.", reason: "One clear bug.", repositories: [{ path: dir }] };
    await box(page).fill(`${TOOL}[start_task:${JSON.stringify(start)}]`);
    await box(page).press("Enter");
    const card = log(page).getByTestId("chat-task");
    await expect(card).toContainText("Fix the prices");
    await expect(card).toContainText("One clear bug.");
    const panel = page.getByTestId("task-group-backlog").locator("[data-task-id]");
    await expect(panel).toContainText("Fix the prices");
    await expect(page.getByTestId("lead-stop")).toHaveCount(0);

    await card.getByRole("button", { name: "Run" }).click();
    const news = log(page).getByTestId("project-news-block");
    await expect(news).toHaveText('Task "Fix the prices" has finished.', { timeout: 20_000 });
    // The card is the task as it is now, wherever it stands.
    await expect(card.getByRole("button", { name: "Done" })).toBeVisible();
    await news.getByRole("button").click();
    await expect(news).toContainText("the user did not write it");

    await card.getByRole("button", { name: "Open" }).click();
    await page.getByRole("tab", { name: "Details" }).click();
    await expect(page.getByTestId("task-details-reason")).toHaveText("One clear bug.");
    await page.keyboard.press("Escape");
    const [task] = (await call<Task[]>(freshBackend, "GET", "/tasks")).filter((t) => t.crewId === crew.id);
    await call(freshBackend, "DELETE", `/tasks/${task!.id}`);
    await expect(log(page).getByTestId("chat-task-gone")).toContainText("Fix the prices");
  });

  test("its question holds nothing up, and the answer reaches it as a message", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    const ask = { questions: [{ question: "Which currency?", options: [{ label: "Euro" }, { label: "Dollar" }] }] };
    await box(page).fill(`${TOOL}[ask_question:${JSON.stringify(ask)}]`);
    await box(page).press("Enter");
    const card = log(page).getByTestId("ask-questions-card");
    await expect(card).toContainText("The orchestrator is asking");
    await expect(chat(page).getByTestId("task-panel-waiting")).toContainText("The orchestrator asked you something");

    // It can be written to meanwhile, and the card stays.
    await box(page).fill("What do you think?");
    await box(page).press("Enter");
    await expect(log(page)).toContainText("fake response to: What do you think?");
    await page.reload();
    await card.getByText("Euro").click();
    await card.getByRole("button", { name: /Review answers/ }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    await expect(card).toHaveCount(0);
    const news = log(page).getByTestId("project-news-block");
    await expect(news).toHaveText("The user answered your question.", { timeout: 20_000 });
    await news.getByRole("button").click();
    await expect(news).toContainText("→ Euro");
  });

  test("its tool calls stay out of the chat and the search until Settings shows them", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill(`${TOOL}[list_setup:{}]`);
    await box(page).press("Enter");
    await expect(log(page)).toContainText("Prices are in cents.");
    // The name of the server is on the call's line alone.
    const calls = log(page).getByText("mcp · project_tools");
    await expect(calls).toHaveCount(0);
    // The same for the calls it writes into a reply, and their answers.
    await box(page).fill(`__agetor_fake_claude_reply__I look at the tasks.\n\n<project_tools>\n[{"tool": "list_tasks", "arguments": {}}]\n</project_tools>`);
    await box(page).press("Enter");
    await expect(log(page).locator(".agetor-md").filter({ hasText: /^I look at the tasks\.$/ })).toBeVisible();
    // It has its answers once it has replied to them.
    await expect(log(page)).toContainText("fake response to: <project_news", { timeout: 20_000 });
    await expect(log(page).getByTestId("tool-request-block")).toHaveCount(0);
    await expect(log(page).getByTestId("project-news-block")).toHaveCount(0);

    await box(page).focus();
    await page.keyboard.press("ControlOrMeta+f");
    const search = chat(page).getByRole("textbox", { name: "Search messages" });
    await search.fill("mcp__project_tools__");
    await expect(chat(page)).toContainText("0/0");
    // What is found is the message that says it, though calls before it are left out.
    await search.fill("I look at the tasks");
    await search.press("Enter");
    await expect(log(page).locator("[data-evid].ring-1")).toContainText("I look at the tasks");
    await search.press("Escape");

    await openSettingsGeneral(page);
    const shown = page.getByRole("switch", { name: "Tool calls in the orchestrator's chat" });
    await expect(shown).toHaveAttribute("aria-checked", "false");
    await shown.click();
    await expect(shown).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await expect(calls).toHaveCount(1);
    await expect(log(page).getByTestId("tool-request-block")).toHaveCount(1);
    await expect(log(page).getByTestId("project-news-block")).toHaveCount(1);
    await page.reload();
    await expect(calls).toHaveCount(1);
  });

  test("its to-do list shows though the calls that write it do not", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill("__agetor_fake_claude_todos__");
    await box(page).press("Enter");
    await expect(log(page)).toContainText("Starting Phase 1");
    await expect(chat(page).getByText("2 tasks", { exact: true })).toBeVisible();
    await expect(log(page)).not.toContainText("TaskCreate");
  });

  test("without its tools it asks for them in a reply, which shows as a line, and goes on with the answers", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront");
    await call(freshBackend, "PUT", "/preferences/orchestratorToolCalls", { value: "shown" });
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill(`__agetor_fake_claude_reply__I look at the tasks.\n\n<project_tools>\n[{"tool": "list_tasks", "arguments": {}}]\n</project_tools>`);
    await box(page).press("Enter");
    const asked = log(page).getByTestId("tool-request-block");
    await expect(asked).toHaveText("Asked for list_tasks");
    await expect(log(page).locator(".agetor-md").filter({ hasText: /^I look at the tasks\.$/ })).toBeVisible();
    await asked.getByRole("button").click();
    await expect(asked).toContainText('"arguments": {}');
    const news = log(page).getByTestId("project-news-block");
    await expect(news).toHaveText("Answered the orchestrator: list_tasks", { timeout: 20_000 });
    await news.getByRole("button").click();
    await expect(news).toContainText("This project has no tasks.");
  });

  test("Rovo CLI can lead too, and the chat says what its own settings can allow", async ({ page, freshBackend }) => {
    await call(freshBackend, "PATCH", "/harnesses/rovo", { enabled: true });
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    await expect(chat(page).getByTestId("lead-loose")).toHaveCount(0);
    await expect(harnessPicker(page)).toHaveAccessibleName(/^Harness of the orchestrator Claude Code\b/);
    // The picked harness and every one in the list show their icon.
    await expect(harnessPicker(page).locator("svg")).toHaveCount(2);
    await harnessPicker(page).click();
    const options = page.getByTestId("lead-harness-option");
    await expect(harnessOption(page, "rovo")).toBeVisible();
    for (const option of await options.all()) await expect(option.locator("svg").first()).toBeVisible();
    await harnessOption(page, "rovo").click();
    await expect(harnessPicker(page)).toHaveAttribute("data-value", "rovo");
    await expect(chat(page).getByTestId("lead-loose")).toContainText("if your own Rovo settings allow it");
  });

  test("with no harness on, the chat says so and leads to the settings", async ({ page, freshBackend }) => {
    const { harnesses } = await call<{ harnesses: { id: string; enabled: boolean }[] }>(freshBackend, "GET", "/harnesses");
    for (const { id } of harnesses.filter((h) => h.enabled)) await call(freshBackend, "PATCH", `/harnesses/${id}`, { enabled: false });
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    const error = page.getByTestId("project-chat-error");
    await expect(error).toContainText("turn on a harness in Settings");
    await call(freshBackend, "PATCH", "/harnesses/claude-code", { enabled: true });
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(chat(page).getByTestId("project-chat-empty")).toBeVisible();
  });

  test("another harness takes the conversation over, at once or when the turn has ended", async ({ page, freshBackend }) => {
    const { crew } = await project(freshBackend, "Storefront");
    const home = path.join(freshBackend.dataDir, "claude-work");
    mkdirSync(home);
    // An account that is signed in.
    writeFileSync(path.join(home, ".credentials.json"), "{}");
    const work = await call<{ id: string }>(freshBackend, "POST", "/harnesses", { id: "claude-work", kind: "claude-code", label: "Claude work", home });
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill("Prices are in cents.");
    await box(page).press("Enter");
    await expect(log(page).getByTestId("project-brief-block")).toHaveCount(1);
    await expect.poll(async () => (await leadOf(freshBackend, crew))?.column).not.toBe("running");

    await pickHarness(page, work.id);
    await expect(log(page)).toContainText("The conversation goes on with Claude work");
    await box(page).fill(ASK);
    await box(page).press("Enter");
    // The new one got the conversation with its brief, folded away.
    await expect(log(page).getByTestId("project-brief-block")).toHaveCount(2);
    await expect(page.getByTestId("lead-stop")).toBeVisible();

    await pickHarness(page, "claude-code");
    await expect(page.getByTestId("project-chat-bar")).toContainText("after this turn");
    expect((await leadOf(freshBackend, crew))?.agent).toBe(work.id);
    await page.getByTestId("lead-stop").click();
    await expect(page.getByTestId("project-chat-bar")).not.toContainText("after this turn");
    await expect(harnessPicker(page)).toHaveAttribute("data-value", "claude-code");
    await expect(log(page)).toContainText("The conversation goes on with Claude Code");
  });

  test("on a harness stack it shows its place, moves to the next account, and goes on when every account is out of quota", async ({ page, freshBackend }) => {
    const [a, b] = ["work", "personal"];
    for (const id of [a, b]) await createStackAccount(freshBackend, id);
    await createStackViaApi(freshBackend, "Claude accounts", "claude-code", [a, b]);
    const { crew } = await project(freshBackend, "Storefront");
    await call(freshBackend, "POST", `/crews/${crew.id}/lead`, { agent: a });
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill("Hello");
    await box(page).press("Enter");
    await expect(log(page)).toContainText("Hello");

    await expect(harnessPicker(page).getByTestId("stack-position-chip")).toHaveText("1/2");
    await harnessPicker(page).click();
    await expect(harnessOption(page, b).getByTestId("stack-position-chip")).toHaveText("2/2");
    // Any other harness can still take over.
    await expect(harnessOption(page, "claude-code")).toBeVisible();
    await expect(harnessOption(page, "claude-code").getByTestId("stack-position-chip")).toHaveCount(0);
    await page.keyboard.press("Escape");

    const next = page.getByTestId("project-chat-bar").getByTestId("switch-account-button");
    await expect(next).toHaveAccessibleName("Switch to next account");
    await expect(page.getByTestId("lead-stop")).toHaveCount(0);
    await next.click();
    await expect(harnessPicker(page)).toHaveAttribute("data-value", b);
    await expect(harnessPicker(page).getByTestId("stack-position-chip")).toHaveText("2/2");

    // During a turn it waits for the end of it, and can be taken back.
    await box(page).fill("__agetor_fake_helper_hang__");
    await box(page).press("Enter");
    await expect(page.getByTestId("lead-stop")).toBeVisible();
    await next.click();
    const strip = page.getByTestId("lead-stack");
    await expect(strip).toContainText("Switch scheduled for the end of this turn");
    await expect(next).toHaveAccessibleName("Switch scheduled for the end of this turn");
    await expect(next).toHaveAttribute("aria-disabled", "true");
    await expect(next).toBeFocused();
    await strip.getByRole("button", { name: "Cancel" }).click();
    await expect(strip).toBeHidden();
    await page.getByTestId("lead-stop").click();
    await expect(page.getByTestId("lead-stop")).toHaveCount(0);

    seedLimitState(freshBackend, { harnessId: a, untilMs: Date.now() + 2 * 3_600_000, message: "Weekly limit reached" });
    await box(page).fill("Plan the next release __agetor_fake_claude_limit__");
    await box(page).press("Enter");
    await expect(strip).toContainText("Every account in this stack is out of quota");
    await expect(strip.getByTestId("harness-stack-member-reasons").locator("li")).toHaveCount(2);
    const runs = async (): Promise<number> => (await call<unknown[]>(freshBackend, "GET", `/tasks/${(await leadOf(freshBackend, crew))!.id}/runs`)).length;
    const before = await runs();
    await strip.getByRole("button", { name: "Run now" }).dblclick();
    // It works until it is stopped: what it goes on with still has the text above in it.
    await expect(strip).toHaveText("Running on personal (attempt 1/3).");
    await page.getByTestId("lead-stop").click();
    await expect(strip).toBeHidden();
    expect(await runs()).toBe(before + 1);
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Couldn't" })).toHaveCount(0);
  });

  test("a note the orchestrator writes shows in Setup, where the person changes, adds and removes notes", async ({ page, freshBackend }) => {
    const { crew } = await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    await box(page).fill(`${TOOL}[write_note:{"text":"Prices are in cents."}]`);
    await box(page).press("Enter");
    await expect(log(page)).toContainText("New project note: Prices are in cents.");
    await tab(page, "Setup").click();
    const notes = page.getByTestId("project-notes");
    await expect(notes).toContainText("Prices are in cents.");
    await expect(notes).toContainText("By the orchestrator");

    await notes.getByRole("button", { name: "Change this note" }).click();
    await notes.getByTestId("project-note-text").fill("Prices are in euro cents.");
    await notes.getByRole("button", { name: "Save note" }).click();
    await expect(notes).toContainText("By you");
    await notes.getByRole("button", { name: "Add notes" }).click();
    await notes.getByTestId("project-note-text").fill("Never release on a Friday.");
    await notes.getByTestId("project-note-text").press("ControlOrMeta+Enter");
    await expect(notes.getByRole("listitem")).toHaveCount(2);
    // Two at once: saving one, or taking one away, leaves the other open as it is.
    await notes.getByRole("listitem").nth(1).getByRole("button", { name: "Change this note" }).click();
    await notes.getByTestId("project-note-text").fill("Never release on a Friday or Saturday.");
    await notes.getByRole("listitem").first().getByRole("button", { name: "Change this note" }).click();
    await notes.getByTestId("project-note-text").first().fill("Prices are in dollar cents.");
    await notes.getByRole("button", { name: "Save note" }).first().click();
    await expect(notes.getByTestId("project-note-text")).toHaveCount(1);
    await expect(notes).toContainText("Prices are in dollar cents.");
    await expect(notes.getByTestId("project-note-text")).toHaveValue("Never release on a Friday or Saturday.");
    await notes.getByRole("listitem").first().getByRole("button", { name: "Take this note away" }).click();
    await expect(notes.getByRole("listitem")).toHaveCount(1);
    await expect(notes.getByTestId("project-note-text")).toHaveValue("Never release on a Friday or Saturday.");
    await notes.getByRole("button", { name: "Save note" }).click();
    await expect(notes).toContainText("Never release on a Friday or Saturday.");

    // One that comes in while the tab is open shows without a press.
    await call(freshBackend, "POST", `/crews/${crew.id}/messages`, { text: `${TOOL}[write_note:{"text":"Use the staging shop."}]` });
    await expect(notes).toContainText("Use the staging shop.");

    // A long Setup scrolls in its own part, never the window.
    for (let i = 0; i < 8; i++) await call(freshBackend, "PUT", `/crews/${crew.id}/notes/more-${i}`, { text: "One more note." });
    await tab(page, "Conversation").click();
    await tab(page, "Setup").click();
    await expect(notes.getByRole("listitem")).toHaveCount(10);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - document.documentElement.clientHeight)).toBe(0);
  });

  test("a selected part of an answer can be replied to, now or as a card for the next message", async ({ page, freshBackend }) => {
    await project(freshBackend, "Storefront");
    await gotoApp(page, freshBackend.bootBase);
    const sent: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/crews\/[^/]+\/messages$|\/runs\/[^/]+\/input$/.test(new URL(r.url()).pathname)) sent.push(r.postDataJSON().text ?? r.postDataJSON().line);
    });
    await box(page).fill("__agetor_fake_claude_reply__The old button stays in place.");
    await box(page).press("Enter");
    const answer = log(page).locator("[data-evid] p").filter({ hasText: /^The old button stays in place\.$/ }).last();
    await expect(answer).toBeVisible();
    const field = page.getByTestId("reply-input");
    const select = async () => {
      await answer.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
      });
      await expect(field).toBeVisible();
    };

    await select();
    await field.fill("Hide it while a payment runs");
    await field.press("Enter");
    await expect(chat(page).getByTestId("reply-card")).toContainText("Hide it while a payment runs");
    await box(page).fill("And tell me when.");
    await box(page).press("Enter");
    await expect.poll(() => sent.at(-1)).toBe("> The old button stays in place.\n\nHide it while a payment runs\n\nAnd tell me when.");
    await expect(chat(page).getByTestId("reply-card")).toHaveCount(0);

    await select();
    await field.fill("Only this");
    await field.press("ControlOrMeta+Enter");
    await expect.poll(() => sent.at(-1)).toBe("> The old button stays in place.\n\nOnly this");
  });
});
