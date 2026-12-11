import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { alive, auth, column, createAndStart, deleteTask, hostsOf, openTask, plant, runPanel as runPanelOf, runs, taskCard, untilAgentRunning, untilBooted, untilGone } from "./host-e2e-util";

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
 * The unknown host (docs/plans/agent-host-claude-sdk.md 3.2): a host whose process is alive but does not answer is stopped with
 * SIGSTOP (its pid, read from this backend's own `hosts/<id>.json`; SIGCONT in `finally`), so the new core cannot connect and
 * must show the run as reconnecting, never fail or orphan it.
 *
 * POSIX only: the host, the stub (a `#!/usr/bin/env bun` script) and the signals are not built for Windows here;
 * the Windows rows of these cases are T86's.
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial", timeout: 120_000 });
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

const startId = async (request: APIRequestContext, backend: E2EBackend, title: string, prompt: string, mode?: string): Promise<string> =>
  (await createAndStart(request, backend, title, prompt, mode ? { mode } : {})).id;

test.describe("agent host: the core is killed with SIGKILL", () => {
  test("backend.stop('SIGKILL') then start() reuses the folder, port and token; the host and agent keep running", async ({ page, request, freshBackend: backend }) => {
    const title = `host-kill ${randomUUID()}`;
    const id = await startId(request, backend, title, "work on it __stub_sleep_7000__");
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
    const id = await startId(request, backend, title, "ask me __stub_ask__", "ask");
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
    const id = await startId(request, backend, title, "short work __stub_sleep_1200__");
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
    const id = await startId(request, backend, title, "hang here __stub_hang__");
    const host = await untilAgentRunning(backend);
    expect(alive(host.hostPid)).toBe(true);
    expect(alive(host.agentPid)).toBe(true);

    // What the fixture's teardown does after a test: a host still running is a leak. It is reported (the teardown then
    // throws, which fails the run) and ended. Here the spec calls it itself to prove the check, and to end what it started.
    const found = await backend.endHosts();
    expect(found.lookupFailed).toBe(false);
    expect(found.leaked.map((l) => l.role).sort()).toEqual(["agent", "host"]);
    expect(found.leaked.map((l) => l.pid).sort()).toEqual([host.hostPid, host.agentPid].sort());
    // (A process still leaving when the sweep returned is waited for below; under load WebKit's runs showed one.)
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);

    await expect.poll(async () => (await backend.endHosts()).leaked, { timeout: 30_000 }).toEqual([]); // nothing left: the teardown now passes
    await deleteTask(request, backend, id).catch(() => undefined);
  });

  test("a task that is deleted leaves no host: the teardown check has nothing to report", async ({ request, freshBackend: backend }) => {
    const id = await startId(request, backend, `host-clean ${randomUUID()}`, "hang here __stub_hang__");
    const host = await untilAgentRunning(backend);
    await deleteTask(request, backend, id);
    await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
    expect((await backend.endHosts()).leaked).toEqual([]);
  });
});

/** SIGCONT even when a test failed halfway: a stopped host would never exit and would fail the leak check. */
function resume(pid: number): void {
  try {
    process.kill(pid, "SIGCONT");
  } catch {
    /* already gone */
  }
}

/** Kills the core, freezes the host (alive, answers nobody) and boots a new core: the host is unknown to it. */
async function bootWithUnknownHost(backend: E2EBackend, host: { hostPid: number }): Promise<void> {
  await backend.stop("SIGKILL");
  process.kill(host.hostPid, "SIGSTOP");
  await backend.start();
}

test.describe("agent host: a host that does not answer is unknown, never dead", () => {
  test("the run is kept, nothing is started twice, and the turn finishes when the host answers", async ({ page, request, freshBackend: backend }) => {
    const id = await startId(request, backend, `host-unknown ${randomUUID()}`, "work on it __stub_sleep_30000__");
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    const runId = (await runs(request, backend, id))[0]!.id;
    try {
      await bootWithUnknownHost(backend, host);
      await page.reload();
      await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
      const panel = await openTask(page, id);
      await expect(panel.getByText("running", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
      // Unknown is not dead: still running, still in Running, one run, both processes untouched.
      expect((await runs(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]);
      expect(await column(request, backend, id)).toBe("running");
      expect(alive(host.hostPid) && alive(host.agentPid)).toBe(true);
    } finally {
      resume(host.hostPid);
    }
    // The host answers again: the same run reattaches and ends with its real result.
    await expect.poll(() => column(request, backend, id), { timeout: 90_000 }).toBe("review");
    expect((await runs(request, backend, id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
    await expect(runPanelOf(page).getByText(/stub reply: work on it/).first()).toBeVisible({ timeout: 20_000 });
    await deleteTask(request, backend, id);
    await untilGone(host);
  });

  // An unknown host at boot (SIGSTOP'd, so its state file can't be read): the panel says so until the host answers (§3.3 row 5, §7.2).
  test("an unknown host shows the reconnecting note in the panel", async ({ page, request, freshBackend: backend }) => {
    const id = await startId(request, backend, `host-unknown-note ${randomUUID()}`, "hold here __stub_hang__");
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    try {
      await bootWithUnknownHost(backend, host);
      await page.reload();
      const panel = await openTask(page, id);
      await expect(panel.getByTestId("run-reconnecting")).toHaveText("Reconnecting to the agent host. The task keeps running and nothing is lost.", { timeout: 15_000 });
    } finally {
      resume(host.hostPid);
      await deleteTask(request, backend, id);
      await untilGone(host);
    }
  });

  test("Stop on an unknown host forces its end: the run is cancelled, the card is Ready, the host and agent are gone", async ({ page, request, freshBackend: backend }) => {
    const id = await startId(request, backend, `host-unknown-stop ${randomUUID()}`, "hold here __stub_hang__");
    await gotoApp(page, backend.bootBase);
    await expect(taskCard(page, id)).toBeVisible({ timeout: 30_000 });
    const host = await untilAgentRunning(backend);
    const runId = (await runs(request, backend, id))[0]!.id;
    await backend.stop("SIGKILL");
    process.kill(host.hostPid, "SIGSTOP");
    try {
      await backend.start();
      await page.reload();
      const panel = await openTask(page, id);
      await panel.getByRole("button", { name: "Stop", exact: true }).click();
      await expect.poll(async () => (await runs(request, backend, id)).find((r) => r.id === runId)?.status, { timeout: 60_000 }).toBe("cancelled");
      await expect.poll(() => column(request, backend, id), { timeout: 30_000 }).toBe("ready");
      await untilGone(host); // the forced end of §7.2: the verified host and its agent are killed
    } finally {
      resume(host.hostPid);
    }
    await deleteTask(request, backend, id);
  });
});

/** A finished Claude task on a host, and the page open on it. */
async function finishedTask(page: Page, request: APIRequestContext, backend: E2EBackend, title: string): Promise<{ id: string; runId: string; host: { hostPid: number; agentPid: number } }> {
  const id = await startId(request, backend, title, "note me");
  const host = await untilAgentRunning(backend);
  await expect.poll(() => column(request, backend, id), { timeout: 60_000 }).toBe("review");
  const runId = (await runs(request, backend, id))[0]!.id;
  await gotoApp(page, backend.bootBase);
  return { id, runId, host };
}

test.describe("agent host: what the run panel says about the run", () => {
  test("a message that may not have been delivered offers Send again and Dismiss; Send again delivers it", async ({ page, request, freshBackend: backend }) => {
    const { id, host } = await finishedTask(page, request, backend, `host-uncertain ${randomUUID()}`);
    const queued = (text: string, pos: number) => {
      const mid = randomUUID();
      plant(backend, (db) =>
        db.run(
          `INSERT INTO queued_inputs (id, task_id, harness_id, pos, state, source, raw, expanded, hidden, attempts, created_at)
           VALUES (?, ?, NULL, ?, 'uncertain', 'turn', ?, ?, 0, 1, ?)`,
          [mid, id, pos, text, text, Date.now()],
        ),
      );
      return mid;
    };
    const dismissed = queued("dismiss me please", 0);
    const resent = queued("again please", 1);
    const panel = await openTask(page, id);
    const rows = panel.getByTestId("queued-message");
    await expect(rows).toHaveCount(2, { timeout: 20_000 });
    const resentRow = panel.locator(`[data-queued-id="${resent}"]`);
    await expect(resentRow.getByTestId("queued-message-status")).toHaveText("May not have been delivered");
    await expect(resentRow).toHaveAttribute("data-state", "uncertain");
    await expect(resentRow.getByRole("button", { name: "Send again" })).toBeVisible();

    // Dismiss takes the one message away and leaves the other.
    await panel.locator(`[data-queued-id="${dismissed}"]`).getByRole("button", { name: "Dismiss message" }).click();
    await expect(panel.locator(`[data-queued-id="${dismissed}"]`)).toHaveCount(0);
    await expect(resentRow).toBeVisible();

    // Send again puts it in the queue and a turn delivers it: the stub answers it, and the row is gone.
    await resentRow.getByRole("button", { name: "Send again" }).click();
    await expect(panel.getByText(/stub reply: again please/).first()).toBeVisible({ timeout: 60_000 });
    await expect(panel.getByTestId("queued-message")).toHaveCount(0, { timeout: 30_000 });
    expect(plant(backend, (db) => db.query<{ state: string }, [string]>("SELECT state FROM queued_inputs WHERE id = ?").get(resent)?.state)).toBe("delivered");

    await deleteTask(request, backend, id);
    await untilGone(host);
  });

  test("a turn that failed because the account is signed out offers Sign in, which opens the harness's terminal", async ({ page, request, freshBackend: backend }) => {
    const { id, runId, host } = await finishedTask(page, request, backend, `host-signin ${randomUUID()}`);
    const message = "Not logged in. Please run /login";
    plant(backend, (db) =>
      db.run("INSERT INTO run_events (run_id, stream, data, ts) VALUES (?, 'status', ?, ?)", [runId, `claude-sign-in: ${JSON.stringify({ state: "required", message })}`, Date.now()]),
    );
    // `POST /harnesses/:id/open-terminal` would open a real terminal window on this machine: the page answers it, and the spec records it.
    const opened: string[] = [];
    await page.route("**/harnesses/*/open-terminal", async (route) => {
      opened.push(new URL(route.request().url()).pathname);
      await route.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify({ ok: true }) });
    });
    const panel = await openTask(page, id);
    const notice = panel.getByTestId("run-sign-in");
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText(message);
    await notice.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(() => opened, { timeout: 10_000 }).toEqual(["/harnesses/claude-code/open-terminal"]);

    await page.unroute("**/harnesses/*/open-terminal");
    await deleteTask(request, backend, id);
    await untilGone(host);
  });

  for (const theme of ["light", "dark"] as const) {
  test(`a run an earlier version started shows the note, and Stop ends it — ${theme}`, async ({ page, request, freshBackend: backend }) => {
    await untilBooted(request, backend);
    await putPreference(request, backend, "theme", theme);
    const id = await startId(request, backend, `host-legacy ${randomUUID()}`, "hold here __stub_hang__");
    const host = await untilAgentRunning(backend);
    // The core sends `legacyNote` only for a session an earlier build left in a terminal (its in-memory list); the page adds it
    // to the answer of the real `GET /tasks/:id/runs`, so the note is drawn from the field the core's wire shape carries.
    await page.route(`**/tasks/${id}/runs`, async (route) => {
      const res = await route.fetch();
      const list = (await res.json()) as Array<Record<string, unknown>>;
      if (list[0]) list[0].legacyNote = "Started before the update. If it looks stuck, press Stop; your next message continues it.";
      await route.fulfill({ response: res, json: list });
    });
    await gotoApp(page, backend.bootBase);
    const panel = await openTask(page, id);
    await expect(panel.getByTestId("run-legacy-note")).toHaveText("Started before the update. If it looks stuck, press Stop; your next message continues it.", { timeout: 20_000 });
    await panel.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(async () => (await runs(request, backend, id))[0]?.status, { timeout: 60_000 }).toBe("cancelled");
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await deleteTask(request, backend, id);
    await untilGone(host);
  });
  }
});
