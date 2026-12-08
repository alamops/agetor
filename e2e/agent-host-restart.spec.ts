import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * E2E for the agent host (docs/plans/agent-host-claude-sdk.md T31, T83; contract docs/specs/session-survival.md):
 * a Claude task runs on a REAL detached host driving the T24 `claude` stub, the core is killed with SIGKILL
 * (`backend.stop("SIGKILL")`), a new core boots on the same data folder, port and token (`backend.start()`), and the
 * board shows the task again with its state and output. Each test has its own backend (`freshBackend`) in host mode
 * (`AGETOR_E2E_AGENT_HOST=1`, see `writeAgentHostEnv` in fixtures.ts). A test stops every host it starts: the
 * fixture's teardown ends a leftover and FAILS the run.
 *
 * Stub markers (src/bun/fixtures/claude/claude-stub.ts): `__stub_sleep_<ms>__` a tool call of that length,
 * `__stub_ask__` a question card, `__stub_hang__` a tool call that never returns.
 *
 * POSIX only: the host, the stub (a `#!/usr/bin/env bun` script) and the signals are not built for Windows here;
 * the Windows rows of these cases are T86's.
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial", timeout: 120_000 });
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

const auth = (backend: E2EBackend) => ({ authorization: `Bearer ${backend.apiToken}` });

interface RunRow {
  id: string;
  status: string;
}

/** The workdir is a real path (macOS `/var` is a link to `/private/var`): Claude's transcript folder is named after the real one. */
async function createAndStart(request: APIRequestContext, backend: E2EBackend, title: string, prompt: string, mode = "bypass"): Promise<string> {
  const create = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt, agent: "claude-code", model: "haiku-4.5", effort: "low", mode, isolation: "none", workdir: realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-e2e-host-"))) },
  });
  expect(create.ok(), `POST /tasks -> ${create.status()}: ${await create.text()}`).toBeTruthy();
  const task = (await create.json()) as { id: string };
  const start = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, { headers: auth(backend) });
  expect(start.ok(), `POST /tasks/${task.id}/start -> ${start.status()}: ${await start.text()}`).toBeTruthy();
  return task.id;
}

async function column(request: APIRequestContext, backend: E2EBackend, id: string): Promise<string> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  return ((await res.json()) as { column: string }).column;
}

async function runs(request: APIRequestContext, backend: E2EBackend, id: string): Promise<RunRow[]> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}/runs`, { headers: auth(backend) });
  return (await res.json()) as RunRow[];
}

async function deleteTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<void> {
  const res = await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  expect([200, 204], `DELETE /tasks/${id} -> ${res.status()}`).toContain(res.status());
}

/** The host(s) of this backend's data folder, from `hosts/<id>.json`: pids of the host and of its agent. */
function hostsOf(backend: E2EBackend): Array<{ id: string; hostPid: number; agentPid: number | null }> {
  const dir = path.join(backend.dataDir, "hosts");
  if (!existsSync(dir)) return [];
  const out: Array<{ id: string; hostPid: number; agentPid: number | null }> = [];
  for (const name of readdirSync(dir).filter((n) => /^[0-9a-f]{12}\.json$/.test(n))) {
    try {
      const state = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { host: { pid: number }; agent: { pid: number } | null };
      out.push({ id: name.slice(0, 12), hostPid: state.host.pid, agentPid: state.agent?.pid ?? null });
    } catch {
      /* being written */
    }
  }
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function untilAgentRunning(backend: E2EBackend): Promise<{ id: string; hostPid: number; agentPid: number }> {
  let found: { id: string; hostPid: number; agentPid: number } | undefined;
  await expect
    .poll(
      () => {
        const h = hostsOf(backend).find((x) => x.agentPid !== null);
        found = h ? { id: h.id, hostPid: h.hostPid, agentPid: h.agentPid! } : undefined;
        return found !== undefined;
      },
      { timeout: 30_000, message: "the host's state file with its agent" },
    )
    .toBe(true);
  return found!;
}

function taskCard(page: Page, id: string): Locator {
  return page.locator(`[data-task-id="${id}"]`);
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

async function openTask(page: Page, id: string): Promise<Locator> {
  await taskCard(page, id).click();
  return runPanel(page);
}

test.describe("agent host: the core is killed with SIGKILL", () => {
  test("backend.stop('SIGKILL') then start() reuses the folder, port and token; the host and agent keep running", async ({ page, request, freshBackend: backend }) => {
    const title = `host-kill ${randomUUID()}`;
    const id = await createAndStart(request, backend, title, "work on it __stub_sleep_7000__");
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    const corePid = backend.corePid();
    expect(corePid).toBeDefined();

    await backend.stop("SIGKILL");
    expect(backend.corePid()).toBeUndefined();
    expect(alive(corePid!)).toBe(false); // the core is gone, killed outright
    // nothing answers on the port any more
    await expect(request.get(`${backend.apiBase}/health`, { timeout: 2_000 })).rejects.toThrow();
    // ... while the host and the agent it holds were never touched
    expect(alive(host.hostPid)).toBe(true);
    expect(alive(host.agentPid)).toBe(true);

    await backend.start();
    expect(backend.corePid()).toBeDefined();
    expect(backend.corePid()).not.toBe(corePid); // a new process
    // the SAME port and the SAME token: the old credentials open the new core; and it is the same data folder (the task is still there)
    const list = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
    expect(list.status()).toBe(200);
    expect(hostsOf(backend).map((h) => h.id)).toEqual([host.id]); // the same host, adopted, not replaced
    expect(alive(host.hostPid)).toBe(true);

    // The board comes back with the task and, once the turn ends, its output.
    await page.reload();
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    const panel = await openTask(page, id);
    await expect(panel.getByText(/stub reply: work on it/).first()).toBeVisible({ timeout: 20_000 });
    const all = await runs(request, backend, id);
    expect(all.length).toBe(1); // the same run reattached, not a second one
    expect(all[0]!.status).toBe("succeeded");

    await deleteTask(request, backend, id);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
  });

  test("an open question comes back as a card after the kill, and answering it in the UI continues the same turn", async ({ page, request, freshBackend: backend }) => {
    const title = `host-ask ${randomUUID()}`;
    const id = await createAndStart(request, backend, title, "ask me __stub_ask__", "ask");
    await gotoApp(page, backend.bootBase);
    let panel = await openTask(page, id);
    await expect(panel.getByTestId("ask-questions-card").first()).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    const runId = (await runs(request, backend, id))[0]!.id;

    await backend.stop("SIGKILL");
    expect(alive(host.hostPid)).toBe(true); // the host holds the question open with no timeout
    await backend.start();

    await page.reload();
    panel = await openTask(page, id);
    const card = panel.getByTestId("ask-questions-card").first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByTestId("ask-questions-card")).toHaveCount(1); // one card, not two
    await card.getByRole("radio", { name: "Red" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("use the blue one");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();

    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    await expect(panel.getByText(/use the blue one/).first()).toBeVisible({ timeout: 20_000 });
    const all = await runs(request, backend, id);
    expect(all.map((r) => r.id)).toEqual([runId]); // the same run: the answer went to the same turn

    await deleteTask(request, backend, id);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
  });

  test("a turn that finishes while the core is away shows its real result when the board comes back", async ({ page, request, freshBackend: backend }) => {
    const title = `host-away ${randomUUID()}`;
    const id = await createAndStart(request, backend, title, "short work __stub_sleep_1200__");
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    await backend.stop("SIGKILL");
    // the host logs the end of the turn with nobody connected
    await expect
      .poll(() => readFileSync(path.join(backend.dataDir, "hosts", `${host.id}.log`), "utf8").includes('"k":"turn"'), { timeout: 30_000 })
      .toBe(true);
    await backend.start();
    await page.reload();
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
    const panel = await openTask(page, id);
    await expect(panel.getByText(/stub reply: short work/).first()).toBeVisible({ timeout: 20_000 });
    expect((await runs(request, backend, id))[0]!.status).toBe("succeeded"); // not orphaned, not failed

    await deleteTask(request, backend, id);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
  });
});

test.describe("agent host: a leaked host fails the run", () => {
  test("endHosts finds the host and its agent a spec left running, ends them, and a second look finds nothing", async ({ request, freshBackend: backend }) => {
    const title = `host-leak ${randomUUID()}`;
    const id = await createAndStart(request, backend, title, "hang here __stub_hang__");
    const host = await untilAgentRunning(backend);
    expect(alive(host.hostPid)).toBe(true);
    expect(alive(host.agentPid)).toBe(true);

    // What the fixture's teardown does after a test: a host still running is a leak. It is reported (the teardown then
    // throws, which fails the run) and ended. Here the spec calls it itself to prove the check, and to end what it started.
    const found = await backend.endHosts();
    expect(found.lookupFailed).toBe(false);
    expect(found.leaked.map((l) => l.role).sort()).toEqual(["agent", "host"]);
    expect(found.leaked.map((l) => l.pid).sort()).toEqual([host.hostPid, host.agentPid].sort());
    expect(found.stillAlive).toEqual([]);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);

    const again = await backend.endHosts();
    expect(again.leaked).toEqual([]); // nothing left: the teardown now passes
    await deleteTask(request, backend, id).catch(() => undefined);
  });

  test("a task that is deleted leaves no host: the teardown check has nothing to report", async ({ request, freshBackend: backend }) => {
    const id = await createAndStart(request, backend, `host-clean ${randomUUID()}`, "hang here __stub_hang__");
    const host = await untilAgentRunning(backend);
    await deleteTask(request, backend, id);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
    expect((await backend.endHosts()).leaked).toEqual([]);
  });
});
