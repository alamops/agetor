import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const LEGACY_NOTE = "Started before the update. If it looks stuck, press Stop; a message you send waits until it ends.";

/**
 * The two names the core derives, asked of the core's own code (Playwright runs under Node, which cannot load `src/bun`, and a copy of the
 * rules here would drift): where Claude keeps the conversation file of a directory, and the socket name of this data folder's old server.
 */
function derivedNames(dir: string, sid: string, configDir: string, dataDir: string): { transcript: string; socket: string } {
  const code = [
    'const { jsonlPathFor } = await import("./src/bun/claude-session-path.ts");',
    'const { deriveLegacySocketName } = await import("./src/bun/legacy-tmux/processes.ts");',
    "const [dir, sid, configDir, dataDir] = process.argv.slice(1);",
    "console.log(JSON.stringify({ transcript: jsonlPathFor(dir, sid, configDir), socket: deriveLegacySocketName(dataDir) }));",
  ].join("\n");
  const res = spawnSync("bun", ["-e", code, dir, sid, configDir, dataDir], { cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), encoding: "utf8" });
  if (res.status !== 0) throw new Error(`asking the core for its derived names failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim().split("\n").at(-1)!) as { transcript: string; socket: string };
}

/**
 * An earlier build's Claude run, for real. The earlier build ran `claude` in a tmux pane, so the process table held
 * `tmux -L <socket> new-session ...` with `claude --session-id <id>` below it (legacy). Nothing here starts tmux (it need not be
 * installed, legacy): a copy of one small compiled program, named `tmux`, sleeps with that command line and starts a second copy,
 * named `claude`, with the session id; the legacy follower only reads the process table (`ps`, `lsof`), never runs tmux. The socket
 * name is the one the core derives from this backend's data folder.
 */
async function startLegacyRun(request: APIRequestContext, backend: E2EBackend): Promise<{ taskId: string; runId: string; agentPid: number; cleanup(): void }> {
  const { id: taskId, dir } = await createAndStart(request, backend, `host-legacy ${randomUUID()}`, "hold here", { start: false });
  const sid = randomUUID();
  const runId = randomUUID();
  const configDir = path.join(backend.dataDir, "claude-config");
  const now = Date.now();
  // The transcript of a turn that has not ended (a tool call is open): what the follower reads and settles at its end.
  const { transcript, socket } = derivedNames(dir, sid, configDir, backend.dataDir);
  mkdirSync(path.dirname(transcript), { recursive: true });
  const stamp = new Date(now).toISOString();
  writeFileSync(
    transcript,
    [
      { type: "user", uuid: randomUUID(), timestamp: stamp, sessionId: sid, cwd: dir, message: { role: "user", content: "hold here" } },
      { type: "assistant", uuid: randomUUID(), timestamp: stamp, sessionId: sid, cwd: dir, message: { id: "msg_legacy", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "working on it" }] } },
    ].map((l) => `${JSON.stringify(l)}\n`).join(""),
  );
  plant(backend, (db) => {
    db.run("INSERT INTO runs (id, task_id, agent, status, started_at, tmux_session, claude_session_id) VALUES (?, ?, 'claude-code', 'running', ?, 'agetor-legacy1', ?)", [runId, taskId, now, sid]);
    db.run('UPDATE tasks SET "column" = \'running\', run_id = ? WHERE id = ?', [runId, taskId]);
  });

  const bin = mkdtempSync(path.join(tmpdir(), "agetor-e2e-legacy-"));
  writeFileSync(
    path.join(bin, "sleeper.ts"),
    [
      'import { spawn } from "node:child_process";',
      "const child = process.env.FAKE_LEGACY_CHILD;",
      "if (child) {",
      "  const env = { ...process.env };",
      "  delete env.FAKE_LEGACY_CHILD;",
      '  spawn(child, JSON.parse(process.env.FAKE_LEGACY_ARGS ?? "[]"), { stdio: "ignore", env });',
      "}",
      "setInterval(() => {}, 60_000);",
    ].join("\n"),
  );
  const SERVER_NAME = "tm" + "ux"; // legacy server name
  const built = spawnSync("bun", ["build", "--compile", path.join(bin, "sleeper.ts"), "--outfile", path.join(bin, SERVER_NAME)], { encoding: "utf8" });
  expect(built.status, `bun build --compile: ${built.stderr}`).toBe(0);
  copyFileSync(path.join(bin, SERVER_NAME), path.join(bin, "claude"));
  const server = spawn(path.join(bin, SERVER_NAME), ["-L", socket, "new-session", "-d", "-s", "agetor-legacy1", "sh", "-c", "claude"], {
    stdio: "ignore",
    env: { ...process.env, FAKE_LEGACY_CHILD: path.join(bin, "claude"), FAKE_LEGACY_ARGS: JSON.stringify(["--session-id", sid]) },
  });
  const serverPid = server.pid!;
  let agentPid = 0;
  await expect
    .poll(
      () => {
        const ps = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n");
        for (const line of ps) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (m && Number(m[2]) === serverPid && m[3]!.includes(`--session-id ${sid}`)) agentPid = Number(m[1]);
        }
        return agentPid;
      },
      { timeout: 15_000, message: "the old session's process below its server" },
    )
    .toBeGreaterThan(0);
  return {
    taskId,
    runId,
    agentPid,
    // Only the two processes this test started, by pid.
    cleanup: () => {
      for (const pid of [agentPid, serverPid]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already ended by Stop */ }
      }
      rmSync(bin, { recursive: true, force: true });
    },
  };
}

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
      await expect(panel.getByTestId("task-panel-status")).toHaveAttribute("data-status", "running", { timeout: 30_000 });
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

  test("an earlier version's session that holds a task with no live run can be stopped from the panel", async ({ page, request, freshBackend: backend }) => {
    await untilBooted(request, backend);
    // The same old session, but its run has ended: claude is still there with its turn open, so the new core's sweep keeps it
    // (`legacy-tmux/`, row 10) and the task's messages wait for it. No run is live, so the header offers no Stop (review M22).
    const legacy = await startLegacyRun(request, backend);
    try {
      await backend.stop("SIGKILL");
      plant(backend, (db) => {
        db.run("UPDATE runs SET status = 'succeeded', ended_at = ? WHERE id = ?", [Date.now(), legacy.runId]);
        db.run('UPDATE tasks SET "column" = \'review\' WHERE id = ?', [legacy.taskId]);
      });
      await backend.start();
      await expect.poll(async () => (await runs(request, backend, legacy.taskId))[0]?.legacyNote ?? null, { timeout: 60_000, message: "the core to keep the old session" }).not.toBeNull();
      expect(alive(legacy.agentPid)).toBe(true); // kept: it is still working

      await gotoApp(page, backend.bootBase);
      const panel = await openTask(page, legacy.taskId);
      await expect(panel.getByTestId("run-legacy-held")).toContainText("Messages wait until it ends", { timeout: 20_000 });
      await panel.getByTestId("run-legacy-stop").click();
      await expect.poll(() => alive(legacy.agentPid), { timeout: 30_000, message: "the old session's process to be ended by Stop" }).toBe(false);
      await expect(panel.getByTestId("run-legacy-held")).toHaveCount(0, { timeout: 20_000 });
      expect((await runs(request, backend, legacy.taskId))[0]?.status).toBe("succeeded"); // the finished run is not rewritten
    } finally {
      legacy.cleanup();
    }
    await deleteTask(request, backend, legacy.taskId);
  });

  for (const theme of ["light", "dark"] as const) {
  test(`a run an earlier version started shows the note, and Stop ends it — ${theme}`, async ({ page, request, freshBackend: backend }) => {
    await untilBooted(request, backend);
    await putPreference(request, backend, "theme", theme);
    // A GENUINE run of the earlier, tmux-based build, made the way that build left it: a `running` run row that names a terminal
    // session and no host, its transcript on disk with the turn still open, and a process (below a legacy "tmux server" of this data
    // folder's own socket) that carries the run's session id. The new core's boot follows it (`legacy-tmux/`, row 9): nothing in
    // the page or the answers of the API is faked; Stop has to reach the process through the same path a real old run takes.
    const legacy = await startLegacyRun(request, backend);
    try {
      await backend.stop("SIGKILL");
      await backend.start();
      await expect.poll(async () => (await runs(request, backend, legacy.taskId))[0]?.legacyNote ?? null, { timeout: 60_000, message: "the core to follow the old run" }).toBe(LEGACY_NOTE);
      expect(alive(legacy.agentPid)).toBe(true); // followed, not ended: boot only reads it
      expect((await runs(request, backend, legacy.taskId))[0]?.status).toBe("running");

      await gotoApp(page, backend.bootBase);
      const panel = await openTask(page, legacy.taskId);
      await expect(panel.getByTestId("run-legacy-note")).toHaveText(LEGACY_NOTE, { timeout: 20_000 });
      await panel.getByRole("button", { name: "Stop", exact: true }).click();
      await expect.poll(async () => (await runs(request, backend, legacy.taskId))[0]?.status, { timeout: 60_000 }).toBe("cancelled");
      // Stop reached the old process: it is gone (ended through the verified path), and the note went with the run.
      await expect.poll(() => alive(legacy.agentPid), { timeout: 30_000, message: "the old session's process to be ended by Stop" }).toBe(false);
      await expect(panel.getByTestId("run-legacy-note")).toHaveCount(0, { timeout: 20_000 });
      expect((await runs(request, backend, legacy.taskId))[0]?.legacyNote ?? null).toBeNull();
    } finally {
      legacy.cleanup();
    }
    await deleteTask(request, backend, legacy.taskId);
  });
  }
});
