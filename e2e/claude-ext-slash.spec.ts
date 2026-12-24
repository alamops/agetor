import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ManagerTab } from "../src/shared/claude-ext.ts";
import { EXT_BACKEND_ENV, EXT_TIMEOUT, answerConfirm, closeManager, confirmDialog, expectManagerTab, expectServerStatus, managerWindow, toastWith } from "./claude-ext-helpers";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, selectProject } from "./helpers";
import { auth, claudeEvents, column, createAndStart, deleteTask, hostsOf, initRepo, mcpJson, openTask, realTempDir, runPanel, runs, serversStarted, startTask, untilBooted } from "./host-e2e-util";
import { openNewTask, } from "./launch-helpers";

/**
 * E2E for the slash commands that open the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §5 TE3, rows
 * E3.1 to E3.6): on a Claude task they open the manager and nothing reaches Claude, in the state a task is in before its first
 * run too; on a task of another agent they are a message. The core, its agent host and the `claude` stub are real.
 *
 * "Nothing was sent" is read twice: in what the page asked the core for, and, where Claude runs, in the prompts Claude got up to
 * and including a later one that was sent on purpose.
 */

test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path; the stub and signals here are POSIX");
test.describe.configure({ mode: "serial", timeout: 180_000 });
test.use({ backendEnv: { ...EXT_BACKEND_ENV, AGETOR_E2E_CODEX_STUB: "1" } });

const COMMANDS: ReadonlyArray<readonly [command: string, tab: ManagerTab]> = [
  ["/mcp", "servers"],
  ["/plugin", "plugins"],
  ["/skills", "skills"],
  ["/permissions", "permissions"],
  ["/hooks", "hooks"],
  ["/status", "account"],
  ["/login", "account"],
];
const FIRST = "say hello";
const NOTE = "a note kept for later";
const remote = (name: string) => ({ type: "http", url: `https://${name}.example.invalid/mcp` });

const box = (page: Page): Locator => page.getByTestId("send-textarea");
const slashList = (scope: Locator): Locator => scope.getByTestId("slash-autocomplete");
const slashRows = (scope: Locator): Locator => scope.getByTestId("slash-autocomplete-row");
const tray = (page: Page): Locator => page.getByTestId("backlog-tray");

/** The names in an open slash list, in order. A row's name is its first line. */
const slashNames = async (scope: Locator): Promise<string[]> => (await slashRows(scope).allInnerTexts()).map((text) => text.split("\n")[0]!.trim());

/** Types a command and presses Enter until it is the message: with the list open, the first Enter takes its row. */
async function enterCommand(page: Page, command: string): Promise<void> {
  await expect(box(page)).toHaveValue("");
  await box(page).pressSequentially(command);
  if (!command.includes(" ")) {
    await expect(slashRows(runPanel(page)).first()).toContainText(command);
    await box(page).press("Enter");
    await expect(box(page)).toHaveValue(`${command} `);
    await expect(slashList(runPanel(page))).toHaveCount(0);
    await expect(managerWindow(page)).toHaveCount(0);
  }
  await box(page).press("Enter");
}

/** Every change the page asks the core for from now on that would send a message, start a run or save one for later. */
function watchMessages(page: Page, backend: E2EBackend): string[] {
  return watchPosts(page, backend, (p) => /^\/runs\/[^/]+\/input$|^\/tasks\/[^/]+\/(start|backlog)/.test(p));
}

/** Every change the page asks the manager's own routes for from now on. */
function watchExtChanges(page: Page, backend: E2EBackend): string[] {
  return watchPosts(page, backend, (p) => p.startsWith("/claude-ext/"));
}

function watchPosts(page: Page, backend: E2EBackend, wanted: (pathname: string) => boolean): string[] {
  const { port } = new URL(backend.apiBase);
  const seen: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.port === port && !["GET", "OPTIONS"].includes(request.method()) && wanted(url.pathname)) seen.push(`${request.method()} ${url.pathname}`);
  });
  return seen;
}

/** The prompts Claude got, on any session of the account. */
const prompts = (backend: E2EBackend): unknown[] => claudeEvents(backend).filter((e) => e.event === "prompt").map((e) => e.text);

async function savedMessages(request: APIRequestContext, backend: E2EBackend, id: string): Promise<string[]> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  return ((await res.json()) as { backlog: Array<{ text: string }> }).backlog.map((m) => m.text);
}

async function saveMessage(request: APIRequestContext, backend: E2EBackend, id: string, text: string): Promise<void> {
  const res = await request.post(`${backend.apiBase}/tasks/${id}/backlog`, { headers: auth(backend), data: { text } });
  expect(res.ok(), `POST /tasks/${id}/backlog -> ${res.status()}`).toBeTruthy();
}

/** A Claude task in a repository of its own whose first turn is over: its session is live and idle. */
async function idleClaudeTask(request: APIRequestContext, backend: E2EBackend): Promise<{ id: string; dir: string }> {
  const task = await createAndStart(request, backend, `slash ${randomUUID()}`, FIRST, { dir: initRepo("slash") });
  await expect.poll(() => column(request, backend, task.id), { timeout: EXT_TIMEOUT }).toBe("review");
  return task;
}

/** A task of an agent that is not Claude (codex, on its in-process driver). */
async function codexTask(request: APIRequestContext, backend: E2EBackend): Promise<{ id: string }> {
  const enabled = await request.patch(`${backend.apiBase}/harnesses/codex`, { headers: auth(backend), data: { enabled: true } });
  expect(enabled.ok(), `PATCH /harnesses/codex -> ${enabled.status()}: ${await enabled.text()}`).toBeTruthy();
  const created = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title: `slash codex ${randomUUID()}`, prompt: FIRST, agent: "codex", isolation: "none", workdir: initRepo("slash-codex") },
  });
  expect(created.ok(), `POST /tasks -> ${created.status()}: ${await created.text()}`).toBeTruthy();
  return (await created.json()) as { id: string };
}

/** A change of the built-in account through its route, followed to its end when it became a job. */
async function arrange(request: APIRequestContext, backend: E2EBackend, route: string, data: Record<string, unknown>): Promise<void> {
  const headers = auth(backend);
  const res = await request.post(`${backend.apiBase}/claude-ext/${route}?harness=claude-code`, { headers, data, timeout: EXT_TIMEOUT });
  expect(res.ok(), `POST /claude-ext/${route} -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  const { jobId } = (await res.json()) as { jobId?: string };
  if (jobId === undefined) return;
  const state = async () => ((await (await request.get(`${backend.apiBase}/claude-ext/jobs/${jobId}`, { headers })).json()) as { state: string }).state;
  await expect.poll(state, { timeout: EXT_TIMEOUT }).not.toBe("running");
  expect(await state()).toBe("done");
}

/** The stub's marketplace, in a folder of its own: its plugin `tickets` has the MCP server `api`. */
const MARKET_FOLDER = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "src", "bun", "fixtures", "claude", "marketplace");
function marketplaceCopy(): string {
  const folder = path.join(realTempDir("agetor-e2e-market-"), "market");
  cpSync(MARKET_FOLDER, folder, { recursive: true });
  return folder;
}

/** Opens the manager with every command in turn, on the open task. `after` runs when the window is closed again. */
async function openEveryTab(page: Page, after: (command: string) => Promise<void>): Promise<void> {
  for (const [command, tab] of COMMANDS) {
    await test.step(command, async () => {
      await enterCommand(page, command);
      await expect(managerWindow(page)).toBeVisible();
      await expectManagerTab(page, tab);
      await expect(managerWindow(page).getByTestId(`claude-ext-${tab}`)).toBeVisible({ timeout: EXT_TIMEOUT });
      if (command === "/login") {
        // It asks before it opens a sign-in.
        await expect(confirmDialog(page)).toContainText("Sign in to Claude?", { timeout: EXT_TIMEOUT });
        await answerConfirm(page, "Cancel");
      }
      await closeManager(page);
      await expect(box(page)).toHaveValue("");
      await after(command);
    });
  }
}

/**
 * Opens `/mcp reconnect docs` twice: cancelled, then confirmed. `started` counts how often the account's server `docs` was
 * started, which a reconnect does once more.
 */
async function reconnectAsksFirst(page: Page, backend: E2EBackend, started: () => number): Promise<void> {
  const changes = watchExtChanges(page, backend);
  const ask = async (): Promise<void> => {
    await enterCommand(page, "/mcp reconnect docs");
    await expectManagerTab(page, "servers");
    await expect(confirmDialog(page)).toContainText("Reconnect “docs”?", { timeout: EXT_TIMEOUT });
    await expect(box(page)).toHaveValue("");
  };

  await ask();
  await expectServerStatus(page, "docs", "connected");
  const before = started();
  expect(before).toBeGreaterThan(0);
  expect(changes).toEqual([]);
  await answerConfirm(page, "Cancel");
  await closeManager(page);

  await ask();
  expect(changes).toEqual([]);
  expect(started()).toBe(before);
  await answerConfirm(page, "Reconnect");
  await expect(toastWith(page, "“docs” is connected")).toBeVisible({ timeout: EXT_TIMEOUT });
  // One of the two was confirmed, so there is one reconnect.
  expect(changes).toEqual(["POST /claude-ext/servers/docs/reconnect"]);
  expect(started()).toBe(before + 1);
  await closeManager(page);
}

test("E3.1 each command opens its tab, and the runs, the box and the saved drafts stay as they were", async ({ page, request, freshBackend: backend }) => {
  const { id } = await idleClaudeTask(request, backend);
  await saveMessage(request, backend, id, NOTE);
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  await expect(tray(page)).toContainText(NOTE);
  const messages = watchMessages(page, backend);

  const before = (await runs(request, backend, id)).map((r) => r.id);
  expect(before).toHaveLength(1);
  await openEveryTab(page, async (command) => {
    expect((await runs(request, backend, id)).map((r) => r.id), command).toEqual(before);
    expect(await savedMessages(request, backend, id), command).toEqual([NOTE]);
    await expect(tray(page)).toContainText(NOTE);
    await expect(tray(page)).not.toContainText(command);
  });
  expect(messages).toEqual([]);

  // Claude gets the next ordinary message, and it is the second one it ever got.
  await box(page).fill("and now an ordinary message");
  await box(page).press("Enter");
  await expect.poll(() => prompts(backend), { timeout: EXT_TIMEOUT }).toEqual([FIRST, "and now an ordinary message"]);
  expect(messages).toHaveLength(1);
  expect(await savedMessages(request, backend, id)).toEqual([NOTE]);
  await expect.poll(() => column(request, backend, id), { timeout: EXT_TIMEOUT }).toBe("review");
  await deleteTask(request, backend, id);
});

test("E3.2 /mcp reconnect x shows a confirmation and does nothing until it is confirmed", async ({ page, request, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => { json.mcpServers = { docs: remote("docs") }; });
  const { id, dir } = await idleClaudeTask(request, backend);
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  const messages = watchMessages(page, backend);

  await reconnectAsksFirst(page, backend, () => serversStarted(backend).filter((s) => s.name === "docs" && s.cwd === dir).length);
  expect(messages).toEqual([]);
  expect(prompts(backend)).toEqual([FIRST]);
  expect(await runs(request, backend, id)).toHaveLength(1);
  await deleteTask(request, backend, id);
});

test("E3.3 the same on a task that never ran: the tabs open, /mcp reconnect x asks first, and nothing is started or saved", async ({ page, request, freshBackend: backend }) => {
  await untilBooted(request, backend);
  backend.claude.editClaudeJson((json) => { json.mcpServers = { docs: remote("docs") }; });
  const { id, dir } = await createAndStart(request, backend, `slash ${randomUUID()}`, FIRST, { dir: initRepo("slash-new"), start: false });
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  const messages = watchMessages(page, backend);

  const untouched = async (): Promise<void> => {
    expect(await runs(request, backend, id)).toEqual([]);
    expect(await savedMessages(request, backend, id)).toEqual([]);
    await expect(tray(page)).toHaveCount(0);
  };
  await openEveryTab(page, untouched);
  // The answers come from a helper session (in the task's folder, which is trusted), so its starts are the only ones.
  await reconnectAsksFirst(page, backend, () => serversStarted(backend).filter((s) => s.name === "docs").length);
  await untouched();
  expect(messages).toEqual([]);
  expect(await column(request, backend, id)).toBe("backlog");
  expect(hostsOf(backend)).toEqual([]);
  // Every Claude process that ran in the folder is a helper session: no hook, no saved session, and no prompt (below).
  const inFolder = claudeEvents(backend).filter((e) => e.event === "session" && e.cwd === dir);
  expect(inFolder.map((e) => ({ persist: e.persist, hooksDisabled: e.hooksDisabled }))).toEqual(inFolder.map(() => ({ persist: false, hooksDisabled: true })));

  // Ordinary text is still saved there, so a command that had been taken for text would be in the tray with it.
  await box(page).fill("fix the build");
  await box(page).press("Enter");
  await expect(tray(page)).toContainText("fix the build");
  expect(await savedMessages(request, backend, id)).toEqual(["fix the build"]);
  expect(messages).toHaveLength(1);
  expect(prompts(backend)).toEqual([]);
  await deleteTask(request, backend, id);
});

test("E3.4 on a task of another agent /mcp is sent as text", async ({ page, request, freshBackend: backend }) => {
  const { id } = await codexTask(request, backend);
  await startTask(request, backend, id);
  await expect.poll(() => column(request, backend, id), { timeout: EXT_TIMEOUT }).toBe("review");
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  await expect(panel.getByText(`fake response to: ${FIRST}`)).toBeVisible();

  const sent = page.waitForRequest((r) => r.method() === "POST" && /\/runs\/[^/]+\/input$/.test(r.url()), { timeout: 30_000 });
  await box(page).pressSequentially("/mcp");
  await box(page).press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({ line: "/mcp" });
  await expect(panel.getByText("fake response to: /mcp", { exact: true })).toBeVisible({ timeout: EXT_TIMEOUT });
  expect(await runs(request, backend, id)).toHaveLength(2);
  await expect(box(page)).toHaveValue("");
  await expect(managerWindow(page)).toHaveCount(0);
  await expect(tray(page)).toHaveCount(0);
  await deleteTask(request, backend, id);
});

test("E3.5 the slash list has the manager's rows for a Claude task only", async ({ page, request, freshBackend: backend }) => {
  const own = [...COMMANDS.map(([command]) => command), "/reload-plugins"];
  // A command of each agent's own: a list that shows it is complete.
  const claudeCommands = path.join(backend.claude.configDir, "commands");
  const codexPrompts = path.join(backend.dataDir, "codex-home", "prompts");
  for (const [dir, name] of [[claudeCommands, "e2e-of-claude"], [codexPrompts, "e2e-of-codex"]] as const) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${name}.md`), "Say hello.\n");
  }
  const claude = await createAndStart(request, backend, `slash ${randomUUID()}`, FIRST, { dir: initRepo("slash-list"), start: false });
  const codex = await codexTask(request, backend);
  const project = `slash-${randomUUID().slice(0, 8)}`;
  const added = await request.post(`${backend.apiBase}/projects`, { headers: auth(backend), data: { path: initRepo("slash-project"), name: project } });
  expect(added.ok(), `POST /projects -> ${added.status()}: ${await added.text()}`).toBeTruthy();
  await gotoApp(page, backend.bootBase);

  const listOf = async (field: Locator, scope: Locator, last: string): Promise<string[]> => {
    await field.pressSequentially("/");
    await expect(slashRows(scope).filter({ hasText: last })).toHaveCount(1, { timeout: EXT_TIMEOUT });
    return slashNames(scope);
  };

  /** The open panel covers the board. */
  const closePanel = async (): Promise<void> => {
    const close = page.getByRole("button", { name: "Close task details" });
    await close.click();
    await expect(close).toHaveCount(0);
  };

  const claudePanel = await openTask(page, claude.id);
  const names = await listOf(box(page), claudePanel, "/e2e-of-claude");
  expect(names.filter((n) => own.includes(n)).sort()).toEqual([...own].sort()); // each of them, once
  await box(page).fill("");
  await closePanel();

  const codexPanel = await openTask(page, codex.id);
  const others = await listOf(box(page), codexPanel, "e2e-of-codex");
  expect(others.filter((n) => own.includes(n))).toEqual([]);
  await box(page).fill("");
  await closePanel();

  // New Task has no task to manage, also when Claude is its agent.
  const form = await openNewTask(page);
  await selectProject(page, form, project);
  const fresh = await listOf(form.getByTestId("prompt-textarea"), form, "/e2e-of-claude");
  expect(fresh.filter((n) => own.includes(n))).toEqual([]);

  await deleteTask(request, backend, claude.id);
  await deleteTask(request, backend, codex.id);
});

test("E3.6 /reload-plugins asks before it reloads and sends nothing, and the reload it runs is the guarded one", async ({ page, request, freshBackend: backend }) => {
  const { id, dir } = await idleClaudeTask(request, backend);
  // Both were added after the session started: one to the account, one to the repository, which nobody has approved.
  backend.claude.editClaudeJson((json) => { json.mcpServers = { added: remote("added") }; });
  writeFileSync(path.join(dir, ".mcp.json"), mcpJson({ unapproved: remote("unapproved") }));
  const started = () => serversStarted(backend).filter((s) => s.cwd === dir).map((s) => s.name);
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  const messages = watchMessages(page, backend);
  const changes = watchExtChanges(page, backend);
  const ask = async (): Promise<void> => {
    await enterCommand(page, "/reload-plugins");
    await expectManagerTab(page, "plugins");
    await expect(confirmDialog(page)).toContainText("Reload plugins, skills and MCP servers?", { timeout: EXT_TIMEOUT });
    await expect(box(page)).toHaveValue("");
  };

  await ask();
  expect(changes).toEqual([]);
  await answerConfirm(page, "Cancel");
  await closeManager(page);

  await ask();
  expect(changes).toEqual([]);
  expect(started()).toEqual([]);
  await answerConfirm(page, "Reload");
  await expect(toastWith(page, "Reloaded plugins, skills and MCP servers")).toBeVisible({ timeout: EXT_TIMEOUT });
  expect(changes).toEqual(["POST /claude-ext/reload"]);

  // Claude's own reload would have started both; the guarded one holds back what nobody approved.
  await page.getByTestId("claude-ext-tab-servers").click();
  await expectServerStatus(page, "added", "connected");
  await expectServerStatus(page, "unapproved", "held-new");
  expect(started()).toEqual(["added"]);

  expect(messages).toEqual([]);
  expect(prompts(backend)).toEqual([FIRST]);
  expect(await runs(request, backend, id)).toHaveLength(1);
  await closeManager(page);
  await deleteTask(request, backend, id);
});

test("E3.7 /mcp reconnect with a sentence after claude.ai is a message for Claude; a plugin's server or a known connector opens the manager", async ({ page, request, freshBackend: backend }) => {
  await untilBooted(request, backend);
  const DRIVE = "claude.ai Example Drive";
  backend.claude.edit((seed) => { seed.connectors = [{ name: DRIVE, url: "https://drive.example.invalid/mcp" }]; });
  await arrange(request, backend, "marketplaces", { source: marketplaceCopy(), scope: "user" });
  await arrange(request, backend, "plugins/install", { plugin: "tickets@fixture-market", scope: "user" });
  const { id } = await idleClaudeTask(request, backend);
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  const messages = watchMessages(page, backend);
  const changes = watchExtChanges(page, backend);

  // No connector has that name, so the words are the person's: Claude gets them, and the manager stays closed.
  const SENTENCE = "/mcp reconnect claude.ai keeps failing";
  await enterCommand(page, SENTENCE);
  // The person's bubble shows the command as a chip and the rest as text; Claude's reply repeats the whole line.
  await expect(runPanel(page).getByTestId("transcript-log").getByText("reconnect claude.ai keeps failing", { exact: true })).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect.poll(() => prompts(backend), { timeout: EXT_TIMEOUT }).toEqual([FIRST, SENTENCE]);
  expect(messages).toHaveLength(1);
  await expect(managerWindow(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("");
  await expect.poll(() => column(request, backend, id), { timeout: EXT_TIMEOUT }).toBe("review");

  // A plugin's server, and a connector the session has, are names: each opens the Servers tab and asks first.
  for (const name of ["plugin:tickets:api", DRIVE]) {
    await test.step(name, async () => {
      await enterCommand(page, `/mcp reconnect ${name}`);
      await expect(managerWindow(page)).toBeVisible();
      await expectManagerTab(page, "servers");
      await expect(confirmDialog(page)).toContainText(`Reconnect “${name}”?`, { timeout: EXT_TIMEOUT });
      await expect(box(page)).toHaveValue("");
      await answerConfirm(page, "Cancel");
      await closeManager(page);
    });
  }
  expect(messages).toHaveLength(1);
  expect(changes).toEqual([]);
  expect(prompts(backend)).toEqual([FIRST, SENTENCE]);
  await deleteTask(request, backend, id);
});
