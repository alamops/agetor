import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * Who answers a question stays where they are while the conversation goes on
 * (docs/architecture/run-panel.md, "Answering while messages come"): new
 * messages, another turn and the reload of a finished turn from its transcript
 * neither move the card nor make it anew, which took the focus and what was
 * typed.
 *
 * The page's `fetch` is replaced for the event stream and the runs of the one
 * conversation, so the test decides what comes when.
 */

interface StreamWindow extends Window {
  __push: (rows: { stream: string; data: string }[]) => void;
  __ask: (id: string) => void;
  __resolve: (id: string) => void;
  /** The run ended, and its transcript has every message so far, each with `mark` behind it. */
  __endRun: (mark: string) => void;
}

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function streamOf(page: Page, taskId: string): Promise<void> {
  await page.addInitScript((taskId) => {
    const w = window as unknown as StreamWindow;
    const realFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const startedAt = Date.now() - 3_600_000;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let id = 0;
    let runs = [{ id: "run-1", taskId, agent: "claude-code", status: "running", startedAt, endedAt: null as number | null, exitCode: null as number | null, claudeSessionId: "s-1" }];
    const said: { runId: string; stream: string; data: string; ts: number }[] = [];
    let transcript: unknown[] = [];
    const send = (row: object) => stream!.enqueue(encoder.encode(`data: ${JSON.stringify(row)}\n\n`));
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    w.__push = (rows) => {
      for (const { stream: kind, data } of rows) {
        id += 1;
        const row = { runId: runs[0]!.id, taskId, stream: kind, data, ts: startedAt + id * 10, subagentId: null };
        said.push(row);
        stream!.enqueue(encoder.encode(`id: ${id}\ndata: ${JSON.stringify({ id, ...row })}\n\n`));
      }
    };
    const live = (kind: string, data: unknown) => send({ runId: runs[0]!.id, taskId, stream: kind, data: JSON.stringify(data), ts: startedAt + id * 10 + 5 });
    w.__ask = (askId) => live("interaction", {
      kind: "ask_questions", id: askId, taskId, runId: runs[0]!.id, createdAt: startedAt + id * 10 + 5, source: "crew",
      questions: [{ question: "Which color?", options: [{ label: "Red" }, { label: "Green" }] }],
    });
    w.__resolve = (askId) => live("interaction_resolved", { id: askId });
    w.__endRun = (mark) => {
      transcript = said.map((row) => ({ ...row, data: `${row.data} ${mark}` }));
      runs = [{ ...runs[0]!, status: "succeeded", endedAt: Date.now(), exitCode: 0 }];
    };
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === `/tasks/${taskId}/events`) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            controller.enqueue(encoder.encode(`event: replay_meta\ndata: ${JSON.stringify({ earliestId: 1, hasMore: false })}\n\n`));
            w.__push([{ stream: "user", data: "the question" }, ...Array.from({ length: 60 }, (_, i) => ({ stream: "assistant", data: `first ${i + 1}` }))]);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === `/tasks/${taskId}/runs`) return json(runs);
      if (url.pathname === "/runs/run-1/rebuild-events") return json({ events: transcript, hasMore: false, throughEventId: id });
      return realFetch(input, init);
    }) as typeof fetch;
  }, taskId);
}

const push = (page: Page, rows: { stream: string; data: string }[]) =>
  page.evaluate((r) => (window as unknown as StreamWindow).__push(r), rows);
const replies = (word: string, count: number) => Array.from({ length: count }, (_, i) => ({ stream: "assistant", data: `${word} ${i + 1}` }));
const top = async (el: Locator): Promise<number> => (await el.boundingBox())!.y;
const fromBottom = (log: Locator) => log.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));

async function answersInPlace(page: Page, log: Locator): Promise<void> {
  const shows = (text: string) => expect(log.getByText(text, { exact: true })).toHaveCount(1);
  await shows("first 60");
  await page.evaluate(() => (window as unknown as StreamWindow).__ask("ask-1"));
  const card = log.getByTestId("ask-questions-card");
  const box = card.getByRole("textbox");
  await card.getByText("Green").click();
  await box.click();
  await page.keyboard.type("A dark");
  await box.evaluate((el) => { el.dataset.mounted = "once"; });
  const at = await top(box);
  const stays = async (when: string) => {
    await expect(box, when).toBeFocused();
    await expect(box, when).toHaveAttribute("data-mounted", "once");
    expect(Math.abs((await top(box)) - at), `${when}: moved`).toBeLessThan(2);
  };

  await push(page, replies("second", 30));
  await shows("second 30");
  await stays("after new messages");

  await push(page, [{ stream: "user", data: "and another" }, ...replies("third", 30)]);
  await shows("third 30");
  await stays("after another turn");

  await page.evaluate(() => (window as unknown as StreamWindow).__endRun("again"));
  await shows("third 30 again");
  await stays("after the turn was read from its transcript");

  await push(page, replies("fourth", 3));
  await shows("fourth 3");
  await shows("third 30");
  await stays("after a message that ended that");

  await page.keyboard.type(" one");
  await expect(box).toHaveValue("A dark one");
  await expect(card.getByRole("radio", { name: "Green" })).toBeChecked();
  await stays("after typing on");

  // The conversation goes on at its newest message once the card is gone.
  await expect.poll(() => fromBottom(log)).toBeGreaterThan(100);
  await page.evaluate(() => (window as unknown as StreamWindow).__resolve("ask-1"));
  await expect(card).toHaveCount(0);
  await expect.poll(() => fromBottom(log)).toBeLessThan(5);
  await push(page, replies("fifth", 30));
  await shows("fifth 30");
  await expect.poll(() => fromBottom(log)).toBeLessThan(5);
}

test.describe("Answering while messages come", () => {
  const folder = (backend: E2EBackend): string => {
    const dir = path.join(backend.dataDir, "e2e-folders", "storefront");
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const project = async (backend: E2EBackend): Promise<Crew> => {
    const dir = folder(backend);
    await call(backend, "POST", "/projects", { path: dir, name: "storefront" });
    return call<Crew>(backend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: dir }] });
  };

  test("in a project's chat", async ({ page, freshBackend }) => {
    const crew = await project(freshBackend);
    const lead = await call<Task>(freshBackend, "POST", `/crews/${crew.id}/lead`);
    await streamOf(page, lead.id);
    await gotoApp(page, freshBackend.bootBase);
    await answersInPlace(page, page.getByTestId("project-chat").getByTestId("transcript-log"));
  });

  test("who scrolls on to the newest message follows it again", async ({ page, freshBackend }) => {
    const crew = await project(freshBackend);
    const lead = await call<Task>(freshBackend, "POST", `/crews/${crew.id}/lead`);
    await streamOf(page, lead.id);
    await gotoApp(page, freshBackend.bootBase);
    const log = page.getByTestId("project-chat").getByTestId("transcript-log");
    await expect(log.getByText("first 60", { exact: true })).toHaveCount(1);
    await page.evaluate(() => (window as unknown as StreamWindow).__ask("ask-1"));
    const box = log.getByTestId("ask-questions-card").getByRole("textbox");
    await box.fill("A dark");
    await push(page, replies("second", 30));
    await expect(log.getByText("second 30", { exact: true })).toHaveCount(1);
    await expect(box).toBeInViewport();

    await log.hover({ position: { x: 5, y: 5 } });
    await page.mouse.wheel(0, 20_000);
    await expect.poll(() => fromBottom(log)).toBeLessThan(5);
    await push(page, replies("third", 30));
    await expect(log.getByText("third 30", { exact: true })).toBeInViewport();
    await expect(box).toHaveValue("A dark");
  });

  test("in a task, with the messages in a plain list", async ({ page, freshBackend }) => {
    const crew = await project(freshBackend);
    const made = await call<Task>(freshBackend, "POST", "/tasks", { title: "Fix the cart", prompt: "x", isolation: "none", workdir: folder(freshBackend), crewId: crew.id });
    await streamOf(page, made.id);
    await putPreference(page.request, freshBackend, "stickyUserMessages", "false");
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("tasks-panel").getByText("Fix the cart", { exact: true }).click();
    await answersInPlace(page, page.locator("aside[data-run-panel-open]").getByTestId("transcript-log"));
  });
});
