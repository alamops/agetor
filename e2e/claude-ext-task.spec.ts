import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type E2EBackend, type Page } from "./fixtures";
import {
  answerConfirm,
  answerOpenExternal,
  captureClipboard,
  closeManager,
  confirmDialog,
  EXT_BACKEND_ENV,
  EXT_TIMEOUT,
  expectManagerTab,
  expectServerStatus,
  focusIsIn,
  managerBadge,
  managerButton,
  managerWindow,
  openManagerFromTask,
  openManagerTab,
  serverRow,
  switchToTask,
  taskNotice,
  toastWith,
} from "./claude-ext-helpers";
import { gotoApp } from "./helpers";
import { alive, auth, claudeEvents, column, createAndStart, deleteTask, initRepo, mcpJson, openTask, runPanel, runs, serversStarted, untilAgentRunning } from "./host-e2e-util";

/**
 * The Claude extensions manager of a running task (docs/plans/claude-mcp-plugins-parity.md §5 TE1, ledger rows E1.1 to E1.7): the
 * header's button, the notice, a project server's approval, a sign-in, a server that stops working, "Restart session" and the
 * requests of MCP servers. Every task is a real run on a real agent host with the Claude stub, and every answer comes from the
 * real routes; `e2e/run-panel-header.spec.ts` has the entry points alone, with the routes answered by the test.
 *
 * Sentences are literal copies of `src/mainview/lib/claude-ext-view.ts`, so a change of wording fails here.
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path; the stub is POSIX");
test.beforeEach(() => {
  test.setTimeout(180_000);
});
test.use({ backendEnv: EXT_BACKEND_ENV, actionTimeout: 30_000 });

const RESTART_SENTENCE = "This ends the running Claude process and its background commands. The conversation continues with your next message.";
const COST_SENTENCE = "This changes the tools of a conversation that has already started, so its next message reads the whole conversation again at full price.";

const remote = (host: string) => ({ type: "http", url: `https://${host}.example.invalid/mcp` });
const isGone = (pid: number) => () => !alive(pid);

/** A Claude task in `dir` whose first turn is over; its session waits for the next message. */
async function idleTask(request: APIRequestContext, backend: E2EBackend, name: string, dir: string, prompt = "say hello"): Promise<{ id: string; title: string }> {
  const title = `${name} ${randomUUID()}`;
  const { id } = await createAndStart(request, backend, title, prompt, { dir });
  await expect.poll(() => column(request, backend, id), { timeout: EXT_TIMEOUT, message: `the first turn of "${name}" to end` }).toBe("review");
  return { id, title };
}

async function createOnly(request: APIRequestContext, backend: E2EBackend, agent: string, dir: string): Promise<string> {
  const res = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title: `ext-${agent} ${randomUUID()}`, prompt: "never started", agent, isolation: "none", workdir: dir },
  });
  expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/** Sends a message to a task's session past the window, as another client would. */
async function sendPast(request: APIRequestContext, backend: E2EBackend, id: string, line: string): Promise<void> {
  const run = (await runs(request, backend, id))[0]!.id;
  const res = await request.post(`${backend.apiBase}/runs/${run}/input`, { headers: auth(backend), data: { line } });
  expect(res.ok(), `POST /runs/${run}/input -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

async function sendFromPanel(page: Page, text: string): Promise<void> {
  const box = page.getByTestId("send-textarea");
  await box.fill(text);
  await box.press("Enter");
  await expect(box).toHaveValue("");
}

test("E1.1 the manager's button is in the header of a Claude task only, with the count of what waits", async ({ page, request, freshBackend: backend }) => {
  const repo = initRepo("ext-button", { ".mcp.json": mcpJson({ "shop-db": { command: "shop-db-server" }, "shop-search": { command: "shop-search-server" } }) });
  const waiting = await idleTask(request, backend, "ext-button", repo);
  const calm = await createOnly(request, backend, "claude-code", initRepo("ext-button-calm"));
  const codex = await createOnly(request, backend, "codex", repo);
  await gotoApp(page, backend.bootBase);
  const header = runPanel(page).locator("header").first();

  await openTask(page, waiting.id);
  await expect(header.getByTestId("claude-ext-button")).toHaveAccessibleName("Manage extensions");
  await expect(header.getByTestId("claude-ext-badge")).toHaveText("2", { timeout: EXT_TIMEOUT });
  await expect(header.getByTestId("claude-ext-badge")).toHaveAttribute("data-tone", "warning");
  await openManagerFromTask(page);
  await expectManagerTab(page, "servers");
  await expect(page.getByTestId("claude-ext-scope-task")).toHaveText(waiting.title);
  await closeManager(page);

  // Nothing waits: the button alone. The diff button is the sign that the other task's header is there.
  await switchToTask(page, calm);
  await expect(header.getByRole("button", { name: "View diff" })).toBeVisible();
  await expect(managerButton(page)).toBeVisible();
  await openManagerFromTask(page);
  await openManagerTab(page, "servers");
  await closeManager(page);
  await expect(managerBadge(page)).toHaveCount(0);

  await switchToTask(page, codex);
  await expect(managerButton(page)).toHaveCount(0);
  await expect(header.getByRole("button", { name: "View diff" })).toBeVisible();
  await expect(taskNotice(page)).toHaveCount(0);

  await deleteTask(request, backend, waiting.id);
});

test("E1.2 a pending project server shows the notice; Approve in the manager connects it and the notice goes", async ({ page, request, freshBackend: backend }) => {
  const repo = initRepo("ext-approve", { ".mcp.json": mcpJson({ "shop-db": { command: "shop-db-server", args: ["--port", "4100"] } }) });
  const task = await idleTask(request, backend, "ext-approve", repo);
  await gotoApp(page, backend.bootBase);
  await openTask(page, task.id);

  const pending = taskNotice(page).getByTestId("claude-ext-notice-pending");
  await expect(pending).toContainText("This repository adds an MCP server that needs your approval: “shop-db”.", { timeout: EXT_TIMEOUT });
  await expect(managerBadge(page)).toHaveText("1");

  await pending.getByTestId("claude-ext-notice-review").click();
  await expect(managerWindow(page)).toBeVisible();
  await expectManagerTab(page, "servers");
  const row = await expectServerStatus(page, "shop-db", "held-new", "project");
  await expect(row.getByTestId("claude-ext-servers-status")).toHaveText("Needs approval");
  // What would run is in view before the decision, and nothing has run.
  await expect(row.getByTestId("claude-ext-servers-decision-entry")).toContainText("shop-db-server");
  await expect(row.getByTestId("claude-ext-servers-decision-entry")).toContainText("4100");
  expect(serversStarted(backend).map((s) => s.name)).not.toContain("shop-db");

  await row.getByTestId("claude-ext-servers-approve").click();
  // The conversation has begun, so its cost is said before the tools change.
  await expect(confirmDialog(page)).toContainText("Approve “shop-db”?");
  await expect(confirmDialog(page)).toContainText(COST_SENTENCE);
  await answerConfirm(page, "Approve");
  await expectServerStatus(page, "shop-db", "connected");
  await expect(toastWith(page, "“shop-db” is approved and connected")).toBeVisible();
  await expect(row.getByTestId("claude-ext-servers-decision")).toHaveCount(0);
  expect(serversStarted(backend).filter((s) => s.name === "shop-db")).toHaveLength(1);

  await closeManager(page);
  await expect(taskNotice(page)).toHaveCount(0);
  await expect(managerBadge(page)).toHaveCount(0);

  await deleteTask(request, backend, task.id);
});

test("E1.2 with the keyboard, the focus stays in the manager when Approve and Remove take their buttons away", async ({ page, request, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => { json.mcpServers = { notes: { command: "notes-server" }, wiki: { command: "wiki-server" } }; });
  const repo = initRepo("ext-focus", { ".mcp.json": mcpJson({ "shop-db": { command: "shop-db-server" } }) });
  const task = await idleTask(request, backend, "ext-focus", repo);
  await gotoApp(page, backend.bootBase);
  await openTask(page, task.id);
  await openManagerFromTask(page);

  const project = await expectServerStatus(page, "shop-db", "held-new");
  await project.getByTestId("claude-ext-servers-approve").focus();
  await page.keyboard.press("Enter");
  await expect(confirmDialog(page)).toBeVisible();
  await page.keyboard.press("Enter"); // Approve has the focus there
  await expect(confirmDialog(page)).toHaveCount(0);
  await expectServerStatus(page, "shop-db", "connected");
  await expect(project.getByTestId("claude-ext-servers-approve")).toHaveCount(0);
  await expect(project).toBeFocused();

  const notes = await expectServerStatus(page, "notes", "connected");
  await notes.getByTestId("claude-ext-servers-remove").focus();
  await page.keyboard.press("Enter");
  await expect(confirmDialog(page)).toContainText("Remove “notes”?");
  const removeIt = confirmDialog(page).getByRole("button", { name: "Remove", exact: true });
  await removeIt.focus();
  await expect(removeIt).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(notes).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expectServerStatus(page, "wiki", "connected");
  await expect.poll(() => focusIsIn(managerWindow(page)), { message: "the focus to be inside the manager" }).toBe(true);

  await deleteTask(request, backend, task.id);
});

test("E1.3 a server that needs a sign-in: the link, Copy link and the account's email, then the row is connected", async ({ page, request, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => {
    json.mcpServers = { mail: remote("needs-auth.mail") };
    json.oauthAccount = { emailAddress: "robin@example.invalid" };
  });
  const copied = await captureClipboard(page);
  const task = await idleTask(request, backend, "ext-sign-in", initRepo("ext-sign-in"));
  await gotoApp(page, backend.bootBase);
  await openTask(page, task.id);
  await openManagerFromTask(page);
  const row = await expectServerStatus(page, "mail", "needs-auth");
  await expect(row.getByTestId("claude-ext-servers-status")).toHaveText("Needs sign-in");

  await row.getByTestId("claude-ext-servers-sign-in").click();
  const flow = row.getByTestId("claude-ext-servers-sign-in-flow");
  await expect(flow.getByTestId("claude-ext-servers-sign-in-flow-account")).toHaveText("For the account Claude Code (robin@example.invalid).", { timeout: EXT_TIMEOUT });
  const link = flow.getByTestId("claude-ext-servers-sign-in-flow-link");
  await expect(link).toHaveText(/^https:\/\/auth\.stub\.invalid\/authorize\?/);
  const url = (await link.textContent())!;
  const copy = flow.getByTestId("claude-ext-servers-sign-in-flow-copy");
  await expect(copy).toHaveText("Copy link");
  await copy.click();
  await expect(copy).toHaveText("Copied");
  expect(await copied()).toEqual([url]);
  // This core has no desktop to open a browser on: the window says so, and the link stays.
  await flow.getByTestId("claude-ext-servers-sign-in-flow-open").click();
  await expect(flow.getByTestId("claude-ext-servers-sign-in-flow-not-opened")).toContainText("The browser did not open");
  await expect(link).toHaveText(url);
  await expect(row).toHaveAttribute("data-status", "needs-auth");

  // The user finishes in the browser, which ends on a page that does not load: its address signs the server in.
  const ended = flow.getByTestId("claude-ext-servers-sign-in-flow-paste");
  await expect(ended).toHaveText("The browser ended on a page that does not load");
  await ended.click();
  const back = new URL(new URL(url).searchParams.get("redirect_uri")!);
  back.searchParams.set("code", "stub-code");
  back.searchParams.set("state", new URL(url).searchParams.get("state")!);
  await flow.getByTestId("claude-ext-servers-sign-in-flow-address").fill(back.href);
  await flow.getByTestId("claude-ext-servers-sign-in-flow-submit-address").click();
  await expectServerStatus(page, "mail", "connected");
  await expect(flow).toHaveCount(0);

  // Signed out and in again, this time Claude's own callback ends it: nothing is pressed after "Sign in".
  await row.getByTestId("claude-ext-servers-sign-out").click();
  await answerConfirm(page, "Sign out");
  await expectServerStatus(page, "mail", "needs-auth");
  backend.claude.edit((seed) => { seed.knobs = { ...seed.knobs, authDoneMs: 5_000 }; });
  await row.getByTestId("claude-ext-servers-sign-in").click();
  await expect(link).toBeVisible();
  await expectServerStatus(page, "mail", "connected");
  await expect(flow).toHaveCount(0);

  await deleteTask(request, backend, task.id);
});

test("E1.4 a server that connected before fails: the task says so; fixed, the notice goes", async ({ page, request, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => { json.mcpServers = { notes: remote("notes"), never: remote("failed.never") }; });
  const task = await idleTask(request, backend, "ext-attention", initRepo("ext-attention"));
  await gotoApp(page, backend.bootBase);
  await openTask(page, task.id);

  // The one that never connected is a muted count, and no notice.
  await expect(managerBadge(page)).toHaveText("1", { timeout: EXT_TIMEOUT });
  await expect(managerBadge(page)).toHaveAttribute("data-tone", "muted");
  await expect(taskNotice(page)).toHaveCount(0);

  await openManagerFromTask(page);
  await expectServerStatus(page, "never", "failed");
  const row = await expectServerStatus(page, "notes", "connected");
  backend.claude.edit((seed) => { seed.servers = { notes: { status: "failed", error: "down for now" } }; });
  await row.getByTestId("claude-ext-servers-reconnect").click();
  await expectServerStatus(page, "notes", "failed");
  await expect(row.getByTestId("claude-ext-servers-row-error")).toContainText("down for now");
  await closeManager(page);

  const attention = taskNotice(page).getByTestId("claude-ext-notice-attention");
  await expect(attention).toHaveCount(1);
  await expect(attention).toContainText("The MCP server “notes” stopped working.");
  await expect(managerBadge(page)).toHaveAttribute("data-tone", "warning");
  await expect(managerBadge(page)).toHaveText("1");

  backend.claude.edit((seed) => { delete seed.servers; });
  await attention.getByTestId("claude-ext-notice-reconnect").click();
  await expect(toastWith(page, "“notes” is connected")).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect(taskNotice(page)).toHaveCount(0);
  await expect(managerBadge(page)).toHaveAttribute("data-tone", "muted");

  await deleteTask(request, backend, task.id);
});

test("E1.5 “Restart session” says what it ends; the next message continues the conversation", async ({ page, request, freshBackend: backend }) => {
  // A definition with a variable cannot join a running session, so its approval offers the restart.
  const repo = initRepo("ext-restart", { ".mcp.json": mcpJson({ stock: { command: "stock-server", args: ["${STOCK_REGION:-north}"] } }) });
  const task = await idleTask(request, backend, "ext-restart", repo, "first message");
  const before = await untilAgentRunning(backend);
  await gotoApp(page, backend.bootBase);
  await openTask(page, task.id);
  await openManagerFromTask(page);
  const row = await expectServerStatus(page, "stock", "held-new");
  await row.getByTestId("claude-ext-servers-approve").click();
  await expectServerStatus(page, "stock", "approved-waiting");
  expect(serversStarted(backend)).toEqual([]);

  const restart = managerWindow(page).getByTestId("claude-ext-servers-restart-notice");
  await expect(restart).toHaveAttribute("data-reason", "load-approved");
  await expect(restart).toContainText(RESTART_SENTENCE);
  await closeManager(page);
  await expect(taskNotice(page).getByTestId("claude-ext-notice-restart")).toContainText(RESTART_SENTENCE);

  await taskNotice(page).getByTestId("claude-ext-notice-restart-button").click();
  await expect(confirmDialog(page)).toContainText(RESTART_SENTENCE);
  expect(alive(before.agentPid)).toBe(true); // asking ends nothing
  await answerConfirm(page, "Restart session");
  await expect(toastWith(page, "The session has ended")).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect.poll(isGone(before.agentPid), { timeout: EXT_TIMEOUT, message: "the old Claude process to end" }).toBe(true);
  await expect(taskNotice(page)).toHaveCount(0);

  await sendFromPanel(page, "second message");
  const prompts = () => claudeEvents(backend).filter((e) => e.event === "prompt" && e.cwd === repo);
  await expect.poll(() => prompts().map((e) => e.text), { timeout: EXT_TIMEOUT }).toEqual(["first message", "second message"]);
  // Another process, the same conversation.
  const [first, second] = prompts();
  expect(second!.sessionId).toBe(first!.sessionId);
  expect(second!.pid).not.toBe(first!.pid);
  const panel = runPanel(page);
  // Visible ones only: what a tab that is not shown holds does not count.
  for (const text of ["first message", "second message"]) await expect(panel.getByText(text, { exact: true }).filter({ visible: true })).toHaveCount(1);

  // What the restart was for: the server runs now, and nothing is left to say.
  await expect.poll(() => column(request, backend, task.id), { timeout: EXT_TIMEOUT }).toBe("review");
  await openManagerFromTask(page);
  await expectServerStatus(page, "stock", "connected");
  await expect(managerWindow(page).getByTestId("claude-ext-servers-restart-notice")).toHaveCount(0);
  expect(serversStarted(backend).map((s) => s.name)).toEqual(["stock"]);
  await closeManager(page);

  await deleteTask(request, backend, task.id);
});

test("E1.6 the card of an MCP server's link has Open and Copy, during a turn and after it", async ({ page, request, freshBackend: backend }) => {
  const copied = await captureClipboard(page);
  const task = await idleTask(request, backend, "ext-link", initRepo("ext-link"));
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, task.id);
  const actions = panel.getByTestId("claude-link-actions");
  const answers = () => claudeEvents(backend).filter((e) => e.event === "elicitation-answer");

  /** Presses both, first on a core with no desktop, then on one that opens the browser. */
  const usesBoth = async (url: string): Promise<void> => {
    await expect(actions).toHaveCount(1, { timeout: EXT_TIMEOUT });
    await expect(actions.getByTestId("claude-link-open")).toHaveText("Open link");
    await actions.getByTestId("claude-link-open").click();
    await expect(actions.getByRole("alert")).toContainText("The browser did not open");
    await expect(panel.getByText(url)).toBeVisible();
    const opened = await answerOpenExternal(page, backend);
    await actions.getByTestId("claude-link-open").click();
    await expect.poll(() => opened).toEqual([url]);
    await expect(actions.getByRole("alert")).toHaveCount(0);
    await expect(actions.getByTestId("claude-link-copy")).toHaveText("Copy link");
    await actions.getByTestId("claude-link-copy").click();
    await expect(actions.getByTestId("claude-link-copy")).toHaveText("Copied");
    expect((await copied()).at(-1)).toBe(url);
    await page.unrouteAll({ behavior: "wait" });
  };

  // No turn is open: the request is in the task's notice.
  const parked = "https://tracker.example.invalid/in?step=1";
  backend.claude.ask({ mcp_server_name: "tracker", message: "Sign in to go on", mode: "url", url: parked });
  const ask = taskNotice(page).getByTestId("claude-ext-notice-ask");
  await expect(ask).toContainText("The MCP server “tracker” asks you to open a link.", { timeout: EXT_TIMEOUT });
  // Someone who is reading another tab is told too, and led to it.
  await panel.getByTestId("task-panel-tab-changes").click();
  await expect(ask).toBeHidden();
  await expect(panel.getByTestId("task-panel-waiting")).toContainText("The MCP server “tracker” is waiting on your answer");
  await panel.getByTestId("task-panel-waiting-jump").click();
  await expect(panel.getByTestId("task-panel-tab-conversation")).toHaveAttribute("aria-selected", "true");
  await expect(ask).toBeInViewport();
  await usesBoth(parked);
  expect(answers()).toEqual([]); // opening it answers nothing
  await ask.getByRole("button", { name: "I opened the link", exact: true }).click();
  await expect.poll(() => answers().length, { timeout: EXT_TIMEOUT }).toBe(1);
  await expect(ask).toHaveCount(0);
  await expect(panel.getByTestId("task-panel-waiting")).toHaveCount(0);

  // During a turn it is a card of the run.
  await sendPast(request, backend, task.id, "go on __stub_hang__");
  await expect.poll(() => column(request, backend, task.id), { timeout: EXT_TIMEOUT }).toBe("running");
  await expect.poll(() => claudeEvents(backend).filter((e) => e.event === "prompt").length, { timeout: EXT_TIMEOUT }).toBe(2);
  const during = "https://tracker.example.invalid/in?step=2";
  backend.claude.ask({ mcp_server_name: "tracker", message: "Sign in once more", mode: "url", url: during });
  await expect(panel.getByText("Sign in once more")).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect(ask).toHaveCount(0);
  await usesBoth(during);
  await panel.getByRole("button", { name: "1. I opened the link", exact: true }).click();
  await expect.poll(() => answers().length, { timeout: EXT_TIMEOUT }).toBe(2);
  await expect(actions).toHaveCount(0);
  expect(answers()).toMatchObject([{ server: "tracker", answer: { action: "accept" } }, { server: "tracker", answer: { action: "accept" } }]);

  await deleteTask(request, backend, task.id);
});

test("E1.7 switching tasks with the notice and the manager in use shows the other task's state", async ({ page, request, freshBackend: backend }) => {
  const first = await idleTask(request, backend, "ext-first", initRepo("ext-first", { ".mcp.json": mcpJson({ "alpha-db": { command: "alpha-db-server" } }) }));
  const second = await idleTask(request, backend, "ext-second", initRepo("ext-second", { ".mcp.json": mcpJson({ "beta-db": { command: "beta-db-server" }, "beta-mail": { command: "beta-mail-server" } }) }));
  await gotoApp(page, backend.bootBase);
  const pending = taskNotice(page).getByTestId("claude-ext-notice-pending");
  const scopeTask = page.getByTestId("claude-ext-scope-task");

  await openTask(page, first.id);
  await expect(pending).toContainText("“alpha-db”", { timeout: EXT_TIMEOUT });
  await expect(managerBadge(page)).toHaveText("1");
  await pending.getByTestId("claude-ext-notice-review").click();
  await expect(scopeTask).toHaveText(first.title);
  const alpha = await expectServerStatus(page, "alpha-db", "held-new");

  // The approval is on its way when the user leaves: its answer is held back.
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const port = new URL(backend.apiBase).port;
  await page.route((url) => url.port === port && url.pathname.endsWith("/project-servers/alpha-db/approve"), async (route) => {
    await held;
    await route.continue();
  });
  try {
    await alpha.getByTestId("claude-ext-servers-approve").click();
    const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/project-servers/alpha-db/approve"));
    await answerConfirm(page, "Approve");
    await sent;

    // The other task asks something, and its toast opens it under the manager, which stays with the first task.
    await sendPast(request, backend, second.id, "ask me __stub_ask__");
    const toast = toastWith(page, second.title);
    await expect(toast).toBeVisible({ timeout: EXT_TIMEOUT });
    await toast.getByRole("button", { name: "Open", exact: true }).click();
    await expect(pending).toContainText("“beta-db”", { timeout: EXT_TIMEOUT });
    await expect(pending).toContainText("“beta-mail”");
    await expect(pending).not.toContainText("alpha-db");
    await expect(managerBadge(page)).toHaveText("2");
    await expect(scopeTask).toHaveText(first.title);
    await expect(alpha).toBeVisible();
    await expect(serverRow(page, "beta-db")).toHaveCount(0);
    await closeManager(page);

    // Opened from the panel, it is the other task's.
    await openManagerFromTask(page);
    await expect(scopeTask).toHaveText(second.title);
    await expectServerStatus(page, "beta-db", "held-new");
    await expectServerStatus(page, "beta-mail", "held-new");
    await expect(alpha).toHaveCount(0);
  } finally {
    answer();
  }
  // The first task's answer comes in now, and changes nothing here.
  await expect(toastWith(page, "“alpha-db” is approved and connected")).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect(serverRow(page, "beta-db")).toHaveAttribute("data-status", "held-new");
  await expect(alpha).toHaveCount(0);
  await closeManager(page);
  await expect(pending).toContainText("“beta-db”");
  await expect(managerBadge(page)).toHaveText("2");

  // Back on the first one: its server is connected, and the second one's notice did not come along.
  await switchToTask(page, first.id);
  await expect(taskNotice(page)).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(managerBadge(page)).toHaveCount(0);
  await openManagerFromTask(page);
  await expect(scopeTask).toHaveText(first.title);
  await expectServerStatus(page, "alpha-db", "connected");
  await expect(serverRow(page, "beta-db")).toHaveCount(0);
  await closeManager(page);

  await deleteTask(request, backend, first.id);
  await deleteTask(request, backend, second.id);
});
