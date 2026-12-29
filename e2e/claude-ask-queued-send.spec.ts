import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures";
import { gotoApp } from "./helpers";
import { alive, auth, column, createAndStart, deleteTask, openTask, runs, untilAgentRunning } from "./host-e2e-util";

/**
 * E2E for a message typed while Claude's question card is open (docs/plans/agent-host-claude-sdk.md section 7.4 and owner
 * decision 9: "question open: held in the queue until answered; shown as queued"). Enter in the composer must send the
 * message to the queue, not stash it in the backlog tray; answering the card then lets it go out as the task's next turn.
 *
 * Runs on a REAL agent host driving the T24 `claude` stub (`__stub_ask__` is a question card, a plain message gets
 * `stub reply: <text>`), like `agent-host-restart.spec.ts`. POSIX only.
 */
test.skip(process.platform === "win32", "agent hosts run on the packaged-app Windows path (T86); the stub and signals here are POSIX");
test.describe.configure({ mode: "serial", timeout: 120_000 });
test.use({ backendEnv: { AGETOR_E2E_AGENT_HOST: "1" } });

test("a message typed while the question card is open waits in the queue, and is sent once the card is answered", async ({ page, request, freshBackend: backend }) => {
  const title = `ask-queued-send ${randomUUID()}`;
  const { id } = await createAndStart(request, backend, title, "ask me __stub_ask__", { mode: "ask" });
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  const card = panel.getByTestId("ask-questions-card").first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  const host = await untilAgentRunning(backend);

  // Send is open while the card is: Enter sends the message, it does not stash it.
  const followUp = `after the answer ${randomUUID().slice(0, 8)}`;
  const box = panel.getByTestId("send-textarea");
  await box.fill(followUp);
  await expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  await box.press("Enter");

  // It is shown as queued, the composer is empty, and nothing went to the backlog tray.
  // (The launch prompt is listed as well until its turn has read it: only this message is looked at.)
  const queued = panel.getByTestId("queued-message").filter({ hasText: followUp });
  await expect(queued).toHaveCount(1, { timeout: 20_000 });
  await expect(queued).toHaveAttribute("data-state", "queued");
  await expect(box).toHaveValue("");
  await expect(panel.getByTestId("backlog-tray")).toHaveCount(0);
  // The card is still open and the message was not delivered: one run, still waiting for the answer.
  await expect(card).toBeVisible();
  expect(await column(request, backend, id)).not.toBe("review");
  expect((await runs(request, backend, id)).length).toBe(1);

  // Answer the card: the turn ends, then the queued message goes out as the next turn and Claude replies to it.
  await card.getByRole("radio", { name: "Red" }).check();
  await card.getByRole("button", { name: "Review answers →" }).click();
  await card.getByRole("button", { name: "Submit answers" }).click();
  await expect(panel.getByText(new RegExp(`stub reply: ${followUp}`)).first()).toBeVisible({ timeout: 60_000 });
  await expect(queued).toHaveCount(0, { timeout: 20_000 });
  expect(await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) }).then((r) => r.json()).then((t: { backlog?: unknown[] }) => (t.backlog ?? []).length)).toBe(0);

  await deleteTask(request, backend, id);
  await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
});

test("a message about the question card says no to it, and is what Claude answers next", async ({ page, request, freshBackend: backend }) => {
  const { id } = await createAndStart(request, backend, `ask-chat-about ${randomUUID()}`, "ask me __stub_ask__", { mode: "ask" });
  await gotoApp(page, backend.bootBase);
  const panel = await openTask(page, id);
  const card = panel.getByTestId("ask-questions-card").first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  const host = await untilAgentRunning(backend);

  await card.getByTestId("chat-about").click();
  const box = panel.getByTestId("send-textarea");
  await expect(box).toBeFocused();
  await expect(panel.getByTestId("reply-card-quote")).toHaveCount(1);
  const question = `why do you ask ${randomUUID().slice(0, 8)}`;
  await page.keyboard.type(question);
  await page.keyboard.press("Enter");

  await expect(card).toHaveCount(0, { timeout: 20_000 });
  await expect(panel.getByText(new RegExp(`stub reply: [\\s\\S]*${question}`)).first()).toBeVisible({ timeout: 60_000 });
  await expect(panel.getByTestId("queued-message")).toHaveCount(0, { timeout: 20_000 });
  await expect(panel.getByTestId("ask-questions-card")).toHaveCount(0);

  await deleteTask(request, backend, id);
  await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 20_000 }).toBe(false);
});
