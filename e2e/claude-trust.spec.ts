import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type E2EBackend } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { alive, auth, claudeLaunches, column, createAndStart, deleteTask, hostsOf, initRepo, openTask, pendingCards, runs, startTask, taskCard, trustedFolders, trustFolder, untilAgentRunning, untilBooted, untilGone } from "./host-e2e-util";

/**
 * E2E for the folder-trust card (docs/plans/agent-host-claude-sdk.md 7.3, T63): before Claude starts in a repository Agetor has
 * not seen it work in, the run waits on one card that lists every such repository, with "Trust" and "Don't trust". The run is
 * a REAL run on a real agent host driving the T24 `claude` stub; nothing starts until the card is answered, "Trust" remembers
 * the folders (migration 102) and lets the run go on, "Don't trust" ends this run only and the next one asks again.
 *
 * The card's words are literal copies of `src/shared/tmux-choice-class.ts` and `src/mainview/lib/trust-card.ts` (specs cannot
 * import the webview's modules that pull in the app), so a change of wording fails here.
 *
 * POSIX only, like the other host specs (the Windows rows are T86's).
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial" });
test.beforeEach(() => {
  test.setTimeout(120_000);
});
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

const TITLE = "Trust these folders for Claude Code?";
const TRUST_TEXT =
  "Claude Code will run in these folders, and a project's hooks and MCP servers run without a further question. Trust only repositories you wrote or reviewed.";
const DONT_TRUST_TEXT = "Don't trust stops this run and leaves the task in Ready; the next run asks again.";
/** The status line a core that boots on a run waiting for the card writes (`relaunchSdkRunInClaim`, orchestrator.ts), and the one it must not. */
const ASKING_AGAIN = "Agetor restarted while asking whether to trust this folder — asking again";
const STARTED_AGAIN = "the agent host ended before it read the message";

/** A task over two or more new repositories (a workspace with one worktree each), created and started. */
async function startMultiRepoTask(request: APIRequestContext, backend: E2EBackend, title: string, repos: string[], prompt: string): Promise<string> {
  await untilBooted(request, backend);
  const create = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt, agent: "claude-code", model: "haiku-4.5", effort: "low", mode: "bypass", isolation: "worktree", repositories: repos.map((p) => ({ path: p })) },
  });
  expect(create.ok(), `POST /tasks -> ${create.status()}: ${await create.text()}`).toBeTruthy();
  const id = ((await create.json()) as { id: string }).id;
  await startTask(request, backend, id);
  return id;
}

for (const theme of ["light", "dark"] as const) {
  test(`one card lists every new repository; the run waits, and Trust lets it go on — ${theme}`, async ({ page, request, freshBackend: backend }) => {
    const repoA = initRepo("trust-alpha");
    const repoB = initRepo("trust-beta");
    const trusted = initRepo("trust-known");
    await untilBooted(request, backend);
    await putPreference(request, backend, "theme", theme);
    // A repository Claude already worked in is not asked about: the card holds the two new ones only.
    trustFolder(backend, trusted);
    const id = await startMultiRepoTask(request, backend, `trust-multi ${randomUUID()}`, [repoA, repoB, trusted], "work on it");
    await gotoApp(page, backend.bootBase);
    const panel = await openTask(page, id);
    const card = panel.getByTestId("trust-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toContainText(TITLE);
    await expect(card.getByTestId("trust-card-path")).toHaveText([repoA, repoB]);
    await expect(card).toContainText(TRUST_TEXT);
    await expect(card).toContainText(DONT_TRUST_TEXT);
    await expect(card.getByRole("button", { name: "Trust", exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: "Don't trust", exact: true })).toBeEnabled();
    // The card fits in the panel in both themes.
    const box = await card.boundingBox();
    const panelBox = await panel.boundingBox();
    expect(box && panelBox && box.x >= panelBox.x - 1 && box.x + box.width <= panelBox.x + panelBox.width + 1).toBe(true);
    // The run waits: it is running, nothing has started, nothing is trusted yet.
    expect((await pendingCards(request, backend, id)).filter((c) => c.kind === "tmux_prompt")).toHaveLength(1);
    expect((await runs(request, backend, id))[0]!.status).toBe("running");
    expect(hostsOf(backend)).toEqual([]);
    expect(await column(request, backend, id)).toBe("running");
    expect(trustedFolders(backend)).not.toContain(repoA);

    await card.getByRole("button", { name: "Trust", exact: true }).click();
    await expect(card).toBeHidden({ timeout: 20_000 });
    const host = await untilAgentRunning(backend);
    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    await expect(panel.getByText(/turn complete/i).first()).toBeVisible({ timeout: 20_000 });
    expect(trustedFolders(backend)).toEqual(expect.arrayContaining([repoA, repoB, trusted]));
    expect((await runs(request, backend, id)).map((r) => r.status)).toEqual(["succeeded"]); // the same run went on

    // Both are remembered: a task in either one starts with no card.
    await deleteTask(request, backend, id);
    await untilGone(host);
    const next = await createAndStart(request, backend, `trust-known ${randomUUID()}`, "second", { trust: false, dir: repoA });
    const nextHost = await untilAgentRunning(backend);
    expect(await pendingCards(request, backend, next.id)).toEqual([]);
    await expect.poll(() => column(request, backend, next.id), { timeout: 60_000 }).toBe("review");
    await deleteTask(request, backend, next.id);
    await untilGone(nextHost);
  });
}

test("Don't trust ends this run only: the card goes, the task is Ready, nothing started, and the next run asks again", async ({ page, request, freshBackend: backend }) => {
  const { id, dir } = await createAndStart(request, backend, `trust-deny ${randomUUID()}`, "work on it", { trust: false });
  await gotoApp(page, backend.bootBase);
  await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
  const panel = await openTask(page, id);
  const card = panel.getByTestId("trust-card");
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card.getByTestId("trust-card-path")).toHaveText([dir]);
  const firstRun = (await runs(request, backend, id))[0]!.id;

  await card.getByRole("button", { name: "Don't trust", exact: true }).click();
  await expect(card).toBeHidden({ timeout: 20_000 });
  await expect.poll(() => column(request, backend, id), { timeout: 30_000 }).toBe("ready");
  await expect.poll(async () => (await runs(request, backend, id)).find((r) => r.id === firstRun)?.status, { timeout: 30_000 }).toBe("cancelled");
  expect(hostsOf(backend)).toEqual([]); // Claude was never started in it
  expect(trustedFolders(backend)).not.toContain(dir); // and nothing was remembered

  // The next run asks again.
  await startTask(request, backend, id);
  const again = panel.getByTestId("trust-card");
  await expect(again).toBeVisible({ timeout: 60_000 });
  await expect(again.getByTestId("trust-card-path")).toHaveText([dir]);
  await again.getByRole("button", { name: "Trust", exact: true }).click();
  const host = await untilAgentRunning(backend);
  await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
  expect(trustedFolders(backend)).toContain(dir);
  await deleteTask(request, backend, id);
  await untilGone(host);
});

test("Stop while the card is open withdraws it and cancels the run: nothing starts", async ({ page, request, freshBackend: backend }) => {
  const { id } = await createAndStart(request, backend, `trust-stop ${randomUUID()}`, "work on it", { trust: false });
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  await expect(panel.getByTestId("trust-card")).toBeVisible({ timeout: 60_000 });
  const run = (await runs(request, backend, id))[0]!.id;
  await panel.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(panel.getByTestId("trust-card")).toBeHidden({ timeout: 30_000 });
  await expect.poll(async () => (await runs(request, backend, id)).find((r) => r.id === run)?.status, { timeout: 30_000 }).toBe("cancelled");
  expect(hostsOf(backend)).toEqual([]);
  expect((await pendingCards(request, backend, id)).filter((c) => c.kind === "tmux_prompt")).toEqual([]);
  await deleteTask(request, backend, id);
});

/**
 * Plan §3.3 row 2 and the 7.3 row "Core restarts while the card is open" over a REAL core kill (case ledger K3): the core is
 * ended with SIGKILL while the card waits (`backend.stop("SIGKILL")`) and a new core boots on the same data folder, port and
 * token (`backend.start()`). The run's `awaiting_trust` flag is all that is left of the card; the new core's boot must ask again
 * for the SAME run (same card id, same run id, one run), still with nothing started, and the answer must act on that run.
 */
test.describe("the folder-trust card across a real core kill", () => {
  type TrustRun = { id: string; status: string; awaitingTrust?: boolean };
  const trustRuns = async (request: APIRequestContext, backend: E2EBackend, id: string): Promise<TrustRun[]> => (await runs(request, backend, id)) as TrustRun[];
  const trustCardIds = async (request: APIRequestContext, backend: E2EBackend, id: string): Promise<string[]> =>
    (await pendingCards(request, backend, id)).filter((c) => c.kind === "tmux_prompt").map((c) => c.id);

  /** Kills the core outright and boots a new one on the same folder, port and token; the old pid is gone and the new one differs. */
  async function killCore(backend: E2EBackend): Promise<void> {
    const corePid = backend.corePid();
    expect(corePid).toBeDefined();
    await backend.stop("SIGKILL");
    expect(backend.corePid()).toBeUndefined();
    expect(alive(corePid!)).toBe(false); // killed outright, not asked to quit
    await backend.start();
    expect(backend.corePid()).toBeDefined();
    expect(backend.corePid()).not.toBe(corePid); // a new process
  }

  test("SIGKILL while the card is open: the same card comes back for the same run, nothing starts, and Trust continues that run", async ({ page, request, freshBackend: backend }) => {
    test.setTimeout(180_000);
    const repo = initRepo("trust-kill");
    const { id, dir } = await createAndStart(request, backend, `trust-kill ${randomUUID()}`, "work on it", { trust: false, dir: repo });
    await gotoApp(page, backend.bootBase);
    let panel = await openTask(page, id);
    let card = panel.getByTestId("trust-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toContainText(TITLE);
    await expect(card.getByTestId("trust-card-path")).toHaveText([dir]);
    // The run waits on the card: one run, running, flagged; nothing started, nothing trusted.
    const before = await trustRuns(request, backend, id);
    expect(before.map((r) => [r.status, r.awaitingTrust])).toEqual([["running", true]]);
    const runId = before[0]!.id;
    const cardIds = await trustCardIds(request, backend, id);
    expect(cardIds).toHaveLength(1);
    expect(await column(request, backend, id)).toBe("running");
    expect(hostsOf(backend)).toEqual([]);
    expect(claudeLaunches(backend, dir)).toBe(0);
    expect(trustedFolders(backend)).not.toContain(dir);

    await killCore(backend);
    expect((await trustRuns(request, backend, id)).map((r) => r.id)).toEqual([runId]); // the run survived the kill as it was

    // The board comes back with the SAME card for the SAME run, and the run still waits.
    await page.reload();
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    panel = await openTask(page, id);
    card = panel.getByTestId("trust-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toContainText(TITLE);
    await expect(card.getByTestId("trust-card-path")).toHaveText([dir]);
    await expect(card.getByRole("button", { name: "Trust", exact: true })).toBeEnabled();
    await expect(card.getByRole("button", { name: "Don't trust", exact: true })).toBeEnabled();
    await expect(panel.getByText(ASKING_AGAIN).first()).toBeVisible({ timeout: 20_000 });
    await expect(panel.getByText(STARTED_AGAIN)).toHaveCount(0); // asked again, not taken for a message the agent never read
    expect(await trustCardIds(request, backend, id)).toEqual(cardIds);
    expect((await trustRuns(request, backend, id)).map((r) => [r.id, r.status, r.awaitingTrust])).toEqual([[runId, "running", true]]);
    expect(await column(request, backend, id)).toBe("running");
    expect(hostsOf(backend)).toEqual([]);
    expect(claudeLaunches(backend, dir)).toBe(0);

    // "Trust": the same run goes on and finishes, once.
    await card.getByRole("button", { name: "Trust", exact: true }).click();
    await expect(card).toBeHidden({ timeout: 20_000 });
    const host = await untilAgentRunning(backend);
    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    await expect(panel.getByText(/stub reply: work on it/).first()).toBeVisible({ timeout: 20_000 });
    expect((await trustRuns(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
    expect(trustedFolders(backend)).toContain(dir);
    expect(claudeLaunches(backend, dir)).toBe(1);
    expect(hostsOf(backend).map((h) => h.id)).toEqual([host.id]);
    expect(await trustCardIds(request, backend, id)).toEqual([]);

    await deleteTask(request, backend, id);
    await untilGone(host);
  });

  test("SIGKILL while the card is open, then Don't trust on the card that came back: that run ends, the task is Ready, and Claude never started", async ({ page, request, freshBackend: backend }) => {
    test.setTimeout(180_000);
    const repo = initRepo("trust-kill-deny");
    const { id, dir } = await createAndStart(request, backend, `trust-kill-deny ${randomUUID()}`, "work on it", { trust: false, dir: repo });
    await gotoApp(page, backend.bootBase);
    let panel = await openTask(page, id);
    await expect(panel.getByTestId("trust-card")).toBeVisible({ timeout: 60_000 });
    const runId = (await trustRuns(request, backend, id))[0]!.id;
    expect(hostsOf(backend)).toEqual([]);

    await killCore(backend);

    await page.reload();
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    panel = await openTask(page, id);
    const card = panel.getByTestId("trust-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card.getByTestId("trust-card-path")).toHaveText([dir]);
    await card.getByRole("button", { name: "Don't trust", exact: true }).click();
    await expect(card).toBeHidden({ timeout: 20_000 });
    await expect.poll(() => column(request, backend, id), { timeout: 30_000 }).toBe("ready");
    await expect.poll(async () => (await trustRuns(request, backend, id)).map((r) => [r.id, r.status]), { timeout: 30_000 }).toEqual([[runId, "cancelled"]]);
    expect(await trustCardIds(request, backend, id)).toEqual([]);
    expect(hostsOf(backend)).toEqual([]); // Claude was never started in it, before or after the kill
    expect(claudeLaunches(backend, dir)).toBe(0);
    expect(trustedFolders(backend)).not.toContain(dir); // and nothing was remembered

    await deleteTask(request, backend, id);
  });
});
