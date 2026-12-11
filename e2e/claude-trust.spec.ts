import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext, type E2EBackend } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { auth, column, createAndStart, deleteTask, hostsOf, initRepo, openTask, pendingCards, runs, startTask, taskCard, trustedFolders, trustFolder, untilAgentRunning, untilBooted, untilGone } from "./host-e2e-util";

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
