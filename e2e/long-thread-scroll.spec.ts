import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type E2EBackend, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * A long thread must stay fast and stay at its newest message
 * (docs/architecture/run-panel.md, "Following the newest message"):
 *
 *   1. Past the live window cap (`EVENTS_WINDOW_MAX`, 3000) in ONE turn, a new
 *      message must not remount the messages already on screen. It used to: the
 *      headerless section's React key was its first row, which each trim
 *      changed, so every message rebuilt the whole transcript.
 *   2. Content that grows between a pin to the bottom and the scroll event that
 *      pin queued must not end the auto-scroll. It used to, and history still
 *      loading then landed below the view, leaving it near the top.
 *
 * The page's `fetch` is replaced for the one task's event stream and runs, so
 * the test decides when each row arrives. Everything else is the real backend.
 */

interface StreamWindow extends Window {
  /** Send `count` more assistant rows on the open stream. */
  __push: (count: number) => void;
  /** When set, "Load earlier" answers wait for it. */
  __pageHold?: Promise<void>;
  __releasePage?: () => void;
}

async function createTask(backend: E2EBackend, title: string): Promise<string> {
  const res = await fetch(`${backend.apiBase}/tasks`, {
    method: "POST",
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ title, prompt: "x", isolation: "none", workdir: tmpdir() }),
  });
  expect(res.ok, `POST /tasks -> ${res.status}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

/** Open a task whose stream starts with one user message and `replay` replies. */
async function openLongTask(page: Page, backend: E2EBackend, replay: number) {
  const title = `long-thread-${randomUUID()}`;
  const taskId = await createTask(backend, title);
  await page.addInitScript(({ taskId, replay }) => {
    const w = window as unknown as StreamWindow;
    const realFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const startedAt = Date.now() - 3_600_000;
    let stream: ReadableStreamDefaultController<Uint8Array>;
    let id = 0;
    const row = (kind: string, data: string) => {
      id += 1;
      const event = { id, runId: "run-1", taskId, stream: kind, data, ts: startedAt + id, subagentId: null };
      return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
    };
    w.__push = (count) => {
      let out = "";
      for (let i = 0; i < count; i++) out += row("assistant", `reply ${id}`);
      stream.enqueue(encoder.encode(out));
    };
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const path = new URL(url, location.href).pathname;
      if (path === `/tasks/${taskId}/events`) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            id = 0;
            const meta = JSON.stringify({ earliestId: 1, hasMore: true });
            controller.enqueue(encoder.encode(`event: replay_meta\ndata: ${meta}\n\n${row("user", "the question")}`));
            w.__push(replay);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (path === `/tasks/${taskId}/runs`) {
        const run = { id: "run-1", taskId, agent: "claude-code", status: "running", startedAt, endedAt: null, exitCode: null };
        return new Response(JSON.stringify([run]), { headers: { "content-type": "application/json" } });
      }
      if (path === `/tasks/${taskId}/events/page`) {
        const beforeId = Number(new URL(url, location.href).searchParams.get("beforeId"));
        await w.__pageHold;
        const events = Array.from({ length: 100 }, (_, i) => beforeId - 100 + i).map((rowId) => (
          { id: rowId, runId: "run-1", taskId, stream: "assistant", data: `reply ${rowId - 1}`, ts: startedAt + rowId, subagentId: null }
        ));
        const answer = { events, earliestId: beforeId - 100, hasMore: true };
        return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  }, { taskId, replay });
  await gotoApp(page, backend.bootBase);
  await page.getByText(title, { exact: true }).first().click();
  const log = page.getByTestId("transcript-log");
  await expect(log.getByText(`reply ${replay}`, { exact: true })).toBeVisible({ timeout: 30_000 });
  return { taskId, log };
}

const push = (page: Page, count: number) =>
  page.evaluate((n) => (window as unknown as StreamWindow).__push(n), count);

test.describe("a long thread", () => {
  let taskId = "";
  test.afterEach(async ({ backend }) => {
    if (!taskId) return;
    await fetch(`${backend.apiBase}/tasks/${taskId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${backend.apiToken}` },
    }).catch(() => {});
    taskId = "";
  });

  test("past the window cap, new messages leave the ones on screen mounted", async ({ page, backend }) => {
    test.setTimeout(90_000);
    // The user message plus 2999 replies: exactly at the cap.
    const opened = await openLongTask(page, backend, 2999);
    taskId = opened.taskId;
    const { log } = opened;
    const kept = await log.getByText("reply 2990", { exact: true }).elementHandle();

    await push(page, 1);
    await expect(log.getByText("reply 3000", { exact: true })).toBeVisible();
    expect(await kept!.evaluate((el) => el.isConnected), "after one message past the cap").toBe(true);

    // Far enough past the cap for the front to be trimmed, the question
    // itself included.
    await push(page, 400);
    await expect(log.getByText("reply 3400", { exact: true })).toBeVisible();
    await expect(log.getByText("the question", { exact: true })).toHaveCount(0);
    expect(await kept!.evaluate((el) => el.isConnected), "after the front was trimmed").toBe(true);

    // "Load earlier" brings the trimmed rows back; it used to skip them as
    // already loaded.
    const front = Number((await log.getByText(/^reply \d+$/).first().textContent())!.slice("reply ".length));
    await expect(log.getByText(`reply ${front - 1}`, { exact: true })).toHaveCount(0);
    await log.getByRole("button", { name: "Load earlier messages" }).click();
    await expect(log.getByText(`reply ${front - 1}`, { exact: true })).toHaveCount(1);
    expect(await kept!.evaluate((el) => el.isConnected), "after loading earlier messages").toBe(true);
  });

  test("a Load earlier page in flight while the front is trimmed is dropped, leaving no gap", async ({ page, backend }) => {
    test.setTimeout(90_000);
    const opened = await openLongTask(page, backend, 2999);
    taskId = opened.taskId;
    const { log } = opened;
    await page.evaluate(() => {
      const w = window as unknown as StreamWindow;
      w.__pageHold = new Promise((resolve) => { w.__releasePage = resolve; });
    });
    // Dispatched, not clicked: a real click scrolls the log up to the button.
    await log.getByRole("button", { name: "Load earlier messages" }).dispatchEvent("click");
    await expect(log.getByRole("button", { name: "Loading…" })).toHaveCount(1);

    await push(page, 400);
    await expect(log.getByText("the question", { exact: true })).toHaveCount(0);
    await page.evaluate(() => (window as unknown as StreamWindow).__releasePage!());
    await page.waitForTimeout(300);
    // The page ended right before the first row ever loaded.
    await expect(log.getByText("reply -1", { exact: true })).toHaveCount(0);

    // The next page continues from the trimmed front.
    const front = Number((await log.getByText(/^reply \d+$/).first().textContent())!.slice("reply ".length));
    await log.getByRole("button", { name: "Load earlier messages" }).dispatchEvent("click");
    await expect(log.getByText(`reply ${front - 1}`, { exact: true })).toHaveCount(1);
  });

  test("content growing before the pin's scroll event does not stop the auto-scroll", async ({ page, backend }) => {
    const opened = await openLongTask(page, backend, 200);
    taskId = opened.taskId;
    const { log } = opened;

    // One task, no frame in between: a pin (which queues a scroll event), then
    // growth that no new event accounts for.
    await log.evaluate((el) => {
      el.scrollTop -= 5;
      el.scrollTop = el.scrollHeight;
      const block = document.createElement("div");
      block.style.height = "400px";
      el.firstElementChild!.append(block);
    });
    await page.waitForTimeout(200);
    await push(page, 50);
    await expect(log.getByText("reply 250", { exact: true })).toHaveCount(1);
    await expect
      .poll(() => log.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)))
      .toBeLessThan(5);
  });

  test("a reader who scrolls up one pixel at a time is not pulled back", async ({ page, backend }) => {
    const opened = await openLongTask(page, backend, 200);
    taskId = opened.taskId;
    const { log } = opened;

    // One pixel per scroll event, past the 80 px that count as the bottom.
    const before = await log.evaluate(async (el) => {
      for (let i = 0; i < 120; i++) {
        const scrolled = new Promise((resolve) => el.addEventListener("scroll", resolve, { once: true }));
        el.scrollTop -= 1;
        await scrolled;
      }
      return el.scrollTop;
    });
    await push(page, 50);
    await expect(log.getByText("reply 250", { exact: true })).toHaveCount(1);
    await page.waitForTimeout(300);
    expect(await log.evaluate((el) => el.scrollTop)).toBe(before);
  });

  test("a reader who scrolled up stays where they are", async ({ page, backend }) => {
    const opened = await openLongTask(page, backend, 200);
    taskId = opened.taskId;
    const { log } = opened;

    await log.hover();
    await page.mouse.wheel(0, -900);
    await expect(page.getByTestId("transcript-jump-latest")).toBeVisible();
    const before = await log.evaluate((el) => el.scrollTop);
    await push(page, 50);
    await expect(log.getByText("reply 250", { exact: true })).toHaveCount(1);
    await page.waitForTimeout(300);
    expect(await log.evaluate((el) => el.scrollTop)).toBe(before);

    await page.getByTestId("transcript-jump-latest").click();
    await expect(log.getByText("reply 250", { exact: true })).toBeInViewport();
  });
});
