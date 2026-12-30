import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WebSocketRoute } from "@playwright/test";
import { test, expect } from "./fixtures";
import { gotoApp, waitForTerminalReady } from "./helpers";

/**
 * A terminal that a phone shows, at the computer (docs/architecture/phone-terminal.md#at-the-computer): the pane takes the size of the phone,
 * says whose it is, and can take it back. The core's part is in terminals.test.ts and terminal.it.test.ts, so its frame comes from here.
 */
test.use({ backendEnv: { SHELL: "/bin/sh" } });

test("a pane follows the size of the phone that uses its terminal, and takes it back", async ({ page, request, freshBackend: backend }) => {
  const auth = { authorization: `Bearer ${backend.apiToken}` };
  const workdir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-terminal-phone-"));
  const made = await request.post(`${backend.apiBase}/tasks`, { headers: auth, data: { title: "Shop on the phone", prompt: "x", isolation: "none", workdir } });
  expect(made.ok()).toBeTruthy();
  const { id } = (await made.json()) as { id: string };
  expect((await request.post(`${backend.apiBase}/tasks/${id}/start`, { headers: auth })).ok()).toBeTruthy();

  let socket: WebSocketRoute | null = null;
  const said: { t: string; cols?: number; rows?: number }[] = [];
  await page.routeWebSocket(/\/terminals\//, (ws) => {
    const server = ws.connectToServer();
    socket = ws;
    ws.onMessage((message) => {
      if (typeof message === "string") said.push(JSON.parse(message) as (typeof said)[number]);
      server.send(message);
    });
  });
  const core = (phone: string | null, cols: number, rows: number) => socket!.send(JSON.stringify({ t: "size", cols, rows, phone }));

  await gotoApp(page, backend.bootBase);
  await page.getByText("Shop on the phone", { exact: true }).first().click();
  const panel = page.locator("aside").last();
  await panel.getByTestId("task-panel-tab-terminal").click();
  await panel.getByTestId("terminal-open").first().click();
  const pane = await waitForTerminalReady(panel);
  const rows = pane.locator(".xterm-rows > div");
  const notice = pane.getByTestId("terminal-on-phone");
  await expect(notice).toHaveCount(0);
  const own = await rows.count();
  expect(own).toBeGreaterThan(13);

  core("Ana's iPhone", 44, 13);
  await expect(notice).toContainText("Ana's iPhone");
  await expect(rows).toHaveCount(13);
  if (process.env.AGETOR_E2E_SHOTS) await panel.screenshot({ path: path.join(process.env.AGETOR_E2E_SHOTS, "terminal-on-phone.png") });
  // The window changes: the terminal stays as the phone has it, and the core hears what fits here.
  said.length = 0;
  await page.setViewportSize({ width: 1200, height: 640 });
  await expect.poll(() => said.at(-1)?.rows ?? 0).toBeGreaterThan(13);
  await expect(rows).toHaveCount(13);
  await page.setViewportSize({ width: 1280, height: 720 });

  await notice.getByRole("button", { name: "Take it back" }).click();
  await expect.poll(() => said.some((m) => m.t === "take")).toBe(true);
  core(null, 80, 24);
  await expect(notice).toHaveCount(0);
  await expect(rows).toHaveCount(own);
  expect(said.at(-1)).toMatchObject({ t: "resize", rows: own });

  // A phone opens another one, and ends the first.
  const tabs = panel.getByTestId("terminal-tab");
  const terminals = `${backend.apiBase}/tasks/${id}/terminals`;
  expect((await request.post(terminals, { headers: auth, data: {} })).ok()).toBeTruthy();
  await expect(tabs).toHaveText(["Terminal 1", "Terminal 2"]);
  const [first] = (await (await request.get(terminals, { headers: auth })).json()) as { id: string }[];
  expect((await request.delete(`${backend.apiBase}/terminals/${first!.id}`, { headers: auth })).ok()).toBeTruthy();
  await expect(tabs).toHaveText(["Terminal 2"]);
});
