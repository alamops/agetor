import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { QUIT_CLAUDE_EXT_MS } from "../src/bun/quit-budget.ts";
import { EXT_BACKEND_ENV, EXT_TIMEOUT, expectServerStatus, managerWindow, openManagerFromSettings } from "./claude-ext-helpers";
import { test, expect, type E2EBackend, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { alive, auth, claudeCommands, column, createAndStart, deleteTask, hostsOf, openTask, runs, taskCard, untilAgentRunning, untilBooted, untilGone } from "./host-e2e-util";

/**
 * E2E for the confirm-on-quit dialog and its two choices (docs/plans/agent-host-claude-sdk.md 7.2 "Quit, keep" and "Stop all and
 * quit", T62, T63; docs/specs/session-survival.md "Quit"; K11): with tasks running the dialog offers "Quit and keep tasks
 * running" (the default), "Stop all tasks and quit" and Cancel. Keep leaves the agent working in its host and a reopened core
 * finds it; Stop all ends it; Cancel changes nothing.
 *
 * What is real: the dialog and its wording (the real app), the `POST /app/force-quit` body it sends, the real agent host driving
 * the T24 `claude` stub, and the quit itself: the headless core ends through `POST /daemon/shutdown`, which applies the same
 * `applyQuitTasks` choice the desktop app's quit sequence does (`src/bun/quit-tasks.ts`), then a new core boots on the same data
 * folder. What stands in for the desktop shell, which a headless e2e backend has no way to run (`/app/force-quit` answers 501
 * there, and `quit_request` is broadcast by `index.ts`'s `before-quit` hook only): the page answers the first `GET /app/events`
 * with the `quit_request` event of the real shape, and answers `POST /app/force-quit` itself, forwarding its choice to the
 * backend's shutdown route. No production file carries a seam for it.
 *
 * The dialog's words are literal copies of `src/mainview/lib/quit-dialog.ts`, so a change of wording fails here.
 *
 * POSIX only, like the other host specs (the Windows rows are T86's).
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial" });
test.beforeEach(() => {
  test.setTimeout(120_000);
});
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

const KEEP = "Quit and keep tasks running";
const STOP = "Stop all tasks and quit";
const CANCEL = "Cancel";
const KEEP_DESCRIPTION = "Agent hosts keep working. On the next start, live turns reconnect and finished ones load their result.";
const STOP_DESCRIPTION =
  "Every agent host started by this copy of Agetor stops, background work included. Runs are marked cancelled, queued messages move to the backlog tray, and pipelines wait for a retry.";
const NO_CORE_NOTE = "Queued messages and next pipeline steps will wait until you reopen Agetor.";
const COMPLETELY_NOTE = "Quitting completely also stops the background core until your next login.";

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, OPTIONS" };

interface ForceQuit {
  body: unknown;
}

/**
 * Makes the app receive a `quit_request` (every `GET /app/events` of the page is answered with it until the test calls `disarm`
 * once the dialog is up, so a stream the page aborted while loading cannot use it up; the stream's reconnects then go to the real backend) and answers `POST /app/force-quit` the way the desktop shell would: it records the body, and
 * `shutdown` carries it out through the backend's shutdown route. Returns what was posted.
 *
 * `later`: the request comes only once the test calls `arm`. Until then every `GET /app/events` is answered with an empty stream
 * that ends at once, so the page opens it again about every second and the request reaches the page soon after `arm`.
 */
async function armQuitRequest(
  page: Page,
  backend: E2EBackend,
  ev: { titles: string[]; completely?: boolean; backgroundArmed?: boolean },
  opts: { shutdown: boolean; later?: boolean },
): Promise<{ posted: ForceQuit[]; disarm: () => void; arm: () => void }> {
  const posted: ForceQuit[] = [];
  let state: "waiting" | "armed" | "off" = opts.later ? "waiting" : "armed";
  await page.route("**/app/events", async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    if (state === "off") return route.fallback();
    if (state === "waiting") {
      return route.fulfill({ status: 200, headers: { ...CORS, "content-type": "text/event-stream", "cache-control": "no-cache" }, body: ": connected\n\n" });
    }
    const event = { type: "quit_request", runningRunCount: ev.titles.length, runningTaskTitles: ev.titles, backgroundArmed: ev.backgroundArmed ?? false, completely: ev.completely ?? false, ts: Date.now() };
    await route.fulfill({ status: 200, headers: { ...CORS, "content-type": "text/event-stream", "cache-control": "no-cache" }, body: `: connected\n\ndata: ${JSON.stringify(event)}\n\n` });
  });
  await page.route("**/app/force-quit", async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const body = route.request().postDataJSON() as { tasks?: string };
    posted.push({ body });
    await route.fulfill({ status: 200, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify({ ok: true }) });
    if (opts.shutdown) {
      const res = await page.request.post(`${backend.apiBase}/daemon/shutdown`, { headers: auth(backend), data: { mode: "stop", stopTasks: body.tasks === "stop" } });
      expect(res.ok(), `POST /daemon/shutdown -> ${res.status()}`).toBeTruthy();
    }
  });
  return { posted, disarm: () => void (state = "off"), arm: () => void (state = "armed") };
}

async function untilCoreGone(backend: E2EBackend): Promise<void> {
  await expect.poll(() => backend.corePid(), { timeout: 60_000, message: "the core to end" }).toBeUndefined();
}

for (const theme of ["light", "dark"] as const) {
  test(`the dialog names the running tasks and offers two choices and Cancel, with the spec's words — ${theme}`, async ({ page, request, backend }) => {
    await putPreference(request, backend, "theme", theme);
    await armQuitRequest(page, backend, { titles: ["Fix the login bug", "Write the report"] }, { shutdown: false });
    await gotoApp(page, backend.bootBase);
    const dialog = page.getByTestId("quit-dialog");
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole("heading", { name: "Quit Agetor?" })).toBeVisible();
    await expect(dialog).toContainText("2 tasks are still running.");
    await expect(dialog).toContainText("Fix the login bug, Write the report");
    await expect(page.getByTestId("quit-dialog-keep-description")).toHaveText(`${KEEP}. ${KEEP_DESCRIPTION}`);
    await expect(page.getByTestId("quit-dialog-stop-description")).toHaveText(`${STOP}. ${STOP_DESCRIPTION}`);
    // No background core will be left running (no login item takes over here), so the note says what waits.
    await expect(dialog.getByTestId("quit-dialog-note")).toHaveText([NO_CORE_NOTE]);
    // The two choices and Cancel, in this order; keep is the default and has the focus.
    const buttons = dialog.getByRole("button");
    await expect(buttons).toHaveText([KEEP, STOP, CANCEL]);
    await expect(page.getByTestId("quit-dialog-keep")).toBeFocused();
    // The dialog fits its buttons in both themes.
    const box = await dialog.boundingBox();
    for (const b of await buttons.all()) {
      const bb = await b.boundingBox();
      expect(box && bb && bb.x >= box.x - 1 && bb.x + bb.width <= box.x + box.width + 1).toBe(true);
    }
  });
}

test("one running task reads in the singular; Quit Agetor completely shows the same choices and its extra note", async ({ page, backend }) => {
  await armQuitRequest(page, backend, { titles: ["Only task"], completely: true, backgroundArmed: true }, { shutdown: false });
  await gotoApp(page, backend.bootBase);
  const dialog = page.getByTestId("quit-dialog");
  await expect(dialog.getByRole("heading", { name: "Quit Agetor completely?" })).toBeVisible({ timeout: 30_000 });
  await expect(dialog).toContainText("1 task is still running.");
  await expect(dialog.getByRole("button")).toHaveText([KEEP, STOP, CANCEL]);
  await expect(dialog.getByTestId("quit-dialog-note")).toHaveText([COMPLETELY_NOTE, NO_CORE_NOTE]);
});

test("Cancel does nothing: no quit is sent, the dialog closes, the core and the agent go on", async ({ page, request, freshBackend: backend }) => {
  const title = `quit-cancel ${randomUUID()}`;
  const { id } = await createAndStart(request, backend, title, "hold here __stub_hang__");
  const host = await untilAgentRunning(backend);
  const { posted, disarm } = await armQuitRequest(page, backend, { titles: [title] }, { shutdown: true });
  await gotoApp(page, backend.bootBase);
  const dialog = page.getByTestId("quit-dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  disarm();
  await dialog.getByRole("button", { name: CANCEL, exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(posted).toEqual([]);
  expect(backend.corePid()).toBeDefined();
  expect((await request.get(`${backend.apiBase}/health`)).ok()).toBe(true);
  expect(alive(host.hostPid) && alive(host.agentPid)).toBe(true);
  expect((await runs(request, backend, id))[0]!.status).toBe("running");
  await deleteTask(request, backend, id);
  await untilGone(host);
});

test("'Quit and keep tasks running' leaves the agent running, and the reopened core finds it", async ({ page, request, freshBackend: backend }) => {
  const title = `quit-keep ${randomUUID()}`;
  const { id } = await createAndStart(request, backend, title, "work on it __stub_sleep_40000__");
  const host = await untilAgentRunning(backend);
  const runId = (await runs(request, backend, id))[0]!.id;
  const { posted, disarm } = await armQuitRequest(page, backend, { titles: [title] }, { shutdown: true });
  await gotoApp(page, backend.bootBase);
  await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
  const dialog = page.getByTestId("quit-dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  disarm();
  await dialog.getByRole("button", { name: KEEP, exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]!.body).toEqual({ tasks: "keep" });
  await untilCoreGone(backend);
  await backend.stop(); // nothing to end: it waits for the port to be free

  // The app is gone and the agent is not: the host and its agent are the same processes, still working.
  expect(alive(host.hostPid)).toBe(true);
  expect(alive(host.agentPid)).toBe(true);
  expect(hostsOf(backend).map((h) => h.id)).toEqual([host.id]);

  // Reopen: a new core on the same data folder finds the host, the same run goes on and ends with its result.
  await backend.start();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
  expect((await runs(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]);
  expect(await column(request, backend, id)).toBe("running");
  expect(hostsOf(backend).map((h) => h.id)).toEqual([host.id]); // adopted, not replaced
  await expect.poll(() => column(request, backend, id), { timeout: 90_000 }).toBe("review");
  expect((await runs(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
  const panel = await openTask(page, id);
  await expect(panel.getByText(/stub reply: work on it/).first()).toBeVisible({ timeout: 20_000 });
  await deleteTask(request, backend, id);
  await untilGone(host);
});

test("'Stop all tasks and quit' ends the agent: its host is gone, the run is cancelled, and the reopened core shows the task Ready", async ({ page, request, freshBackend: backend }) => {
  const title = `quit-stop ${randomUUID()}`;
  const { id } = await createAndStart(request, backend, title, "hold here __stub_hang__");
  const host = await untilAgentRunning(backend);
  const runId = (await runs(request, backend, id))[0]!.id;
  const { posted, disarm } = await armQuitRequest(page, backend, { titles: [title] }, { shutdown: true });
  await gotoApp(page, backend.bootBase);
  const dialog = page.getByTestId("quit-dialog");
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  disarm();
  await dialog.getByRole("button", { name: STOP, exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0]!.body).toEqual({ tasks: "stop" });
  await untilCoreGone(backend);
  await backend.stop();
  // Nothing of the task is left: the host and the agent it held are gone.
  await untilGone(host);

  await backend.start();
  await untilBooted(request, backend);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
  expect((await runs(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "cancelled"]]);
  await expect.poll(() => column(request, backend, id), { timeout: 30_000 }).toBe("ready");
  expect(hostsOf(backend)).toEqual([]); // no new host: nothing was restarted
  await deleteTask(request, backend, id);
});

test.describe("with the Claude extensions window open", () => {
  test.use({ backendEnv: EXT_BACKEND_ENV });

  test("an edit of a server under way holds the quit back at most for the manager's wait", async ({ page, freshBackend: backend }) => {
    backend.claude.editClaudeJson((json) => { json.mcpServers = { files: { type: "stdio", command: "npx", args: ["files-mcp"] } }; });
    // Every `claude mcp` command takes far longer than the quit may wait.
    const COMMAND_MS = 30_000;
    const { posted, disarm, arm } = await armQuitRequest(page, backend, { titles: ["Only task"] }, { shutdown: true, later: true });
    await gotoApp(page, backend.bootBase);
    const manager = await openManagerFromSettings(page);
    const files = await expectServerStatus(page, "files", "connected");

    // The edit takes the old entry out first, and that command is still running when the quit comes.
    backend.claude.edit((seed) => { seed.knobs = { ...seed.knobs, cliDelayMs: COMMAND_MS }; });
    await files.getByTestId("claude-ext-servers-edit").click();
    await manager.getByTestId("claude-ext-servers-edit-args").fill("files-mcp@2");
    await manager.getByTestId("claude-ext-servers-edit-submit").click();
    await expect.poll(() => claudeCommands(backend).some((c) => c.argv[0] === "mcp" && c.argv[1] === "remove"), { timeout: EXT_TIMEOUT }).toBe(true);
    await expect(manager.getByTestId("claude-ext-servers-edit-form")).toBeVisible();

    arm();
    const dialog = page.getByTestId("quit-dialog");
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    disarm();
    await expect(managerWindow(page)).toBeVisible();
    const started = Date.now();
    await dialog.getByRole("button", { name: KEEP, exact: true }).click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]!.body).toEqual({ tasks: "keep" });
    await untilCoreGone(backend);
    const took = Date.now() - started;
    expect(took, `the quit took ${took} ms`).toBeLessThan(QUIT_CLAUDE_EXT_MS + 10_000);
    expect(took).toBeLessThan(COMMAND_MS);
    await backend.stop();

    // The edit was cut halfway: the old entry is kept for the next start to put back.
    const journal = path.join(backend.dataDir, "claude-ext-server-edits");
    expect(existsSync(journal) ? readdirSync(journal).filter((f) => f.endsWith(".json")) : []).toHaveLength(1);
  });
});
