import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type E2EBackend } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { alive, auth, column, createAndStart, deleteTask, openTask, plant, runs, taskCard, untilAgentRunning, untilGone } from "./host-e2e-util";

/**
 * E2E for Stop (docs/plans/agent-host-claude-sdk.md 7.2 "Stop" and "Stop one tab", T63; docs/specs/session-survival.md): Stop on
 * the run panel ends the whole run, Stop on one tab ends that item alone and the main run goes on, and a background command has
 * its own Stop in the list under the header. Everything runs on a REAL agent host driving the T24 `claude` stub: `__stub_bg_<ms>__`
 * starts a background command the host lists (`task_started`, `local_bash`), `__stub_sleep_<ms>__` keeps a turn open, and
 * `__stub_hang__` never returns.
 *
 * The stub has no subagent tool, so the tab's row is planted in the backend's database the way the transcript reader records a
 * subagent (a `subagents` row); the core matches it to the item the host lists by description and type (the same match
 * `src/bun/subagent-stop-route.test.ts` pins), so the Stop button reaches the host's real `stop-task`.
 *
 * POSIX only, like the other host specs (the Windows rows are T86's).
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial" });
test.beforeEach(() => {
  test.setTimeout(150_000);
});
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

const COMMAND = "stub background command"; // the description the stub gives `__stub_bg_<ms>__`

interface Listed {
  id: string;
  type: string;
  description: string;
  ambient: boolean;
}

async function listed(request: APIRequestContext, backend: E2EBackend, id: string): Promise<Listed[]> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}/background-tasks`, { headers: auth(backend) });
  if (!res.ok()) return [];
  return ((await res.json()) as { tasks: Listed[] }).tasks.filter((t) => !t.ambient);
}

/** A task whose first turn ended with the stub's background command still running on its host, and then a second turn of `turnMs` running. */
async function taskWithCommandAndRunningTurn(request: APIRequestContext, backend: E2EBackend, title: string, turnMs: number): Promise<{ id: string; firstRun: string; secondRun: string }> {
  const { id } = await createAndStart(request, backend, title, "start a long job __stub_bg_600000__");
  await untilAgentRunning(backend);
  await expect.poll(async () => (await runs(request, backend, id))[0]?.status, { timeout: 60_000 }).toBe("succeeded");
  await expect.poll(async () => (await listed(request, backend, id)).length, { timeout: 30_000, message: "the host to list the command" }).toBe(1);
  const firstRun = (await runs(request, backend, id))[0]!.id;
  // A second turn while the command is still running: the main run the tab's Stop must not end.
  const input = await request.post(`${backend.apiBase}/runs/${firstRun}/input`, { headers: auth(backend), data: { line: `keep going __stub_sleep_${turnMs}__` } });
  expect(input.ok(), `POST /runs/${firstRun}/input -> ${input.status()}: ${await input.text()}`).toBeTruthy();
  await expect.poll(async () => (await runs(request, backend, id)).find((r) => r.status === "running")?.id, { timeout: 60_000 }).toBeTruthy();
  const secondRun = (await runs(request, backend, id)).find((r) => r.status === "running")!.id;
  return { id, firstRun, secondRun };
}

/** The row the transcript reader would have recorded for the stub's command as a subagent. */
function plantSubagent(backend: E2EBackend, taskId: string): string {
  const subId = randomUUID();
  plant(backend, (db) =>
    db.run(
      `INSERT INTO subagents (id, task_id, run_id, parent_kind, agent_type, description, spawn_depth, source_path, status, started_at, ended_at)
       VALUES (?, ?, NULL, 'subagent', NULL, ?, 1, '/tmp/e2e-agent.jsonl', 'running', ?, NULL)`,
      [subId, taskId, COMMAND, Date.now()],
    ),
  );
  return subId;
}

async function statusOf(request: APIRequestContext, backend: E2EBackend, id: string, runId: string): Promise<string | undefined> {
  return (await runs(request, backend, id)).find((r) => r.id === runId)?.status;
}

for (const theme of ["light", "dark"] as const) {
  test(`a tab is stopped alone: its item ends, the main run carries on and finishes — ${theme}`, async ({ page, request, freshBackend: backend }) => {
    const { id, secondRun } = await taskWithCommandAndRunningTurn(request, backend, `stop-tab ${randomUUID()}`, 25_000);
    const host = await untilAgentRunning(backend);
    const subId = plantSubagent(backend, id);
    await putPreference(request, backend, "theme", theme);
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const panel = await openTask(page, id);

    // The tab and its Stop: a sibling of the tab button, named after the tab.
    const tab = panel.locator(`[data-testid="subagent-tab"][data-subagent-id="${subId}"]`);
    await expect(tab).toBeVisible({ timeout: 30_000 });
    const stop = panel.locator(`[data-testid="subagent-stop"][data-subagent-id="${subId}"]`);
    await expect(stop).toBeVisible();
    await expect(stop).toHaveAccessibleName(`Stop agent: ${COMMAND}`);
    expect(await stop.evaluate((el, tabId) => !el.closest(`[data-testid="subagent-tab"]`) && el.parentElement === document.querySelector(`[data-subagent-id="${tabId}"][data-testid="subagent-tab"]`)!.parentElement, subId)).toBe(true);
    // The tab strip's buttons stay inside the panel in both themes.
    const strip = panel.getByRole("tablist", { name: "Agent streams" });
    const sb = await strip.boundingBox();
    const pb = await panel.boundingBox();
    expect(sb && pb && sb.x + sb.width <= pb.x + pb.width + 1).toBe(true);

    await stop.click();
    // The host ends the item: it is no longer listed ...
    await expect.poll(async () => (await listed(request, backend, id)).length, { timeout: 30_000 }).toBe(0);
    // ... and the main run was not touched: the second turn is still running (not cancelled), and the processes are alive.
    expect(await statusOf(request, backend, id, secondRun)).toBe("running");
    expect(alive(host.hostPid) && alive(host.agentPid)).toBe(true);
    // It then finishes by itself, with a real result, and the card moves to Review once nothing is left.
    await expect.poll(() => statusOf(request, backend, id, secondRun), { timeout: 90_000 }).toBe("succeeded");
    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    expect((await runs(request, backend, id)).map((r) => r.status)).not.toContain("cancelled");

    await deleteTask(request, backend, id);
    await untilGone(host);
  });
}

test("a background command has its own Stop in the list: it ends alone and the turn goes on", async ({ page, request, freshBackend: backend }) => {
  const { id, secondRun } = await taskWithCommandAndRunningTurn(request, backend, `stop-command ${randomUUID()}`, 25_000);
  const host = await untilAgentRunning(backend);
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  const list = panel.getByTestId("background-commands");
  await expect(list).toBeVisible({ timeout: 30_000 });
  const rows = list.getByTestId("background-command");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(COMMAND);
  await rows.first().getByTestId("background-command-stop").click();
  await expect(list).toBeHidden({ timeout: 30_000 }); // nothing left to list
  expect(await listed(request, backend, id)).toEqual([]);
  expect(await statusOf(request, backend, id, secondRun)).toBe("running");
  await expect.poll(() => statusOf(request, backend, id, secondRun), { timeout: 90_000 }).toBe("succeeded");
  await deleteTask(request, backend, id);
  await untilGone(host);
});

test("Stop on the panel ends the whole run: cancelled, the card is Ready, and the host and agent end", async ({ page, request, freshBackend: backend }) => {
  const { id } = await createAndStart(request, backend, `stop-run ${randomUUID()}`, "hold here __stub_hang__");
  const host = await untilAgentRunning(backend);
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  const runId = (await runs(request, backend, id))[0]!.id;
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => statusOf(request, backend, id, runId), { timeout: 60_000 }).toBe("cancelled");
  await expect.poll(() => column(request, backend, id), { timeout: 30_000 }).toBe("ready");
  await untilGone(host);
  await deleteTask(request, backend, id);
});

