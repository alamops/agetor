import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * Shared helpers for the scroll-position memory specs. Not a spec file (no
 * `.spec.` in the name), so Playwright never collects it.
 *
 *  - REST seeding (plain backlog tasks, agent profiles, pipelines, pipeline
 *    tasks, retry/restart). The request shapes mirror
 *    `e2e/pipelines-run.spec.ts`, whose own helpers are module-private.
 *  - Scroller primitives: read/write the offsets and wait until the app's
 *    React `onScroll` has had a chance to save them.
 */

/** Mirrors `FAKE_CLAUDE_HANDOFF_PROMPT_MARKER` in `src/bun/agents.ts`. */
export const FAKE_CLAUDE_HANDOFF_PROMPT_MARKER = "__agetor_fake_claude_handoff__";

/** Authorization + JSON content-type headers for direct REST calls. */
export function auth(backend: E2EBackend): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
}

/** The subset of the `/tasks` JSON shape these helpers (and specs) read. */
export interface TaskRow {
  id: string;
  title: string;
  column: string;
  pendingInteractionCount?: number;
  pipelineId: string | null;
  pipelineParentId?: string | null;
  pipelineRun: {
    status: string;
    startedAt: number | null;
    active: { stepId: string; taskId: string }[];
    blocked: { taskId: string | null; stepId: string | null; kind: string; message: string }[];
    history: { seq?: number; stepId: string; taskId: string; outcome: string | null; startedAt: number }[];
  } | null;
}

async function expectOk(res: Response, what: string): Promise<void> {
  if (!res.ok) throw new Error(`${what} -> ${res.status}: ${await res.text()}`);
}

/**
 * Creates `count` plain tasks titled `<titlePrefix> <n>` (1-based) over REST.
 * `isolation: "none"` in the OS temp dir, never started, so they land in
 * the backlog column.
 */
export async function createPlainTasksRest(
  backend: E2EBackend,
  count: number,
  titlePrefix: string,
): Promise<TaskRow[]> {
  const rows: TaskRow[] = [];
  for (let i = 1; i <= count; i++) {
    const res = await fetch(`${backend.apiBase}/tasks`, {
      method: "POST",
      headers: auth(backend),
      body: JSON.stringify({
        title: `${titlePrefix} ${i}`,
        prompt: `Plain task ${i}`,
        isolation: "none",
        workdir: tmpdir(),
      }),
    });
    await expectOk(res, "POST /tasks");
    rows.push((await res.json()) as TaskRow);
  }
  return rows;
}

/** Creates a claude-code agent profile over REST and returns its id. */
export async function createProfileRest(backend: E2EBackend, name: string): Promise<string> {
  const res = await fetch(`${backend.apiBase}/agent-profiles`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({ name, harness: "claude-code", model: "opus-5", instructions: "", skills: [] }),
  });
  await expectOk(res, "POST /agent-profiles");
  return ((await res.json()) as { id: string }).id;
}

/** Builds one pipeline step for `createPipelineRest` (choose/any defaults, no delegation).
 *  `type: "human"` builds a human gate: no agent, no subagents. */
export function makeStep(input: {
  id: string;
  name: string;
  agentProfileId: string | null;
  instructions?: string;
  type?: "agent" | "human";
}) {
  return {
    id: input.id,
    name: input.name,
    ...(input.type === "human" ? { type: "human" as const } : {}),
    instructions: input.instructions ?? "",
    agentProfileId: input.agentProfileId,
    position: { x: 0, y: 0 },
    subagents: { profileIds: [] as string[], cap: null as number | null },
    transition: "choose" as "choose" | "all",
    join: "any" as "any" | "all",
  };
}

/**
 * Creates a pipeline over REST and returns its id. Steps are spaced out
 * left-to-right (300px apart) — `makeStep` defaults every position to the
 * origin, which would stack REST-built nodes on top of each other.
 */
export async function createPipelineRest(
  backend: E2EBackend,
  name: string,
  steps: ReturnType<typeof makeStep>[],
  edges: { from: string; to: string }[],
  maxSteps = 25,
): Promise<string> {
  const positionedSteps = steps.map((s, i) => ({ ...s, position: { x: i * 300, y: 0 } }));
  const res = await fetch(`${backend.apiBase}/pipelines`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({
      name,
      description: "",
      graph: {
        steps: positionedSteps,
        edges: edges.map((e) => ({ id: randomUUID(), from: e.from, to: e.to, label: "" })),
        startStepId: steps[0]?.id ?? null,
      },
      maxSteps,
    }),
  });
  await expectOk(res, "POST /pipelines");
  return ((await res.json()) as { id: string }).id;
}

/** Creates (does not start) a pipeline parent task over REST. */
export async function createPipelineTaskRest(
  backend: E2EBackend,
  title: string,
  pipelineId: string,
  prompt: string,
): Promise<TaskRow> {
  const res = await fetch(`${backend.apiBase}/tasks`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({ title, prompt, isolation: "none", workdir: tmpdir(), pipelineId }),
  });
  await expectOk(res, "POST /tasks");
  return (await res.json()) as TaskRow;
}

/** `POST /tasks/:id/start`. */
export async function startTaskRest(backend: E2EBackend, id: string): Promise<void> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}/start`, { method: "POST", headers: auth(backend) });
  await expectOk(res, `POST /tasks/${id}/start`);
}

/** `GET /tasks/:id`. */
export async function getTaskRest(backend: E2EBackend, id: string): Promise<TaskRow> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  await expectOk(res, `GET /tasks/${id}`);
  return (await res.json()) as TaskRow;
}

/**
 * Polls `GET /tasks/:id` until `pred` holds and returns that row. Fails
 * (via `expect(...).toPass`) after `timeoutMs`.
 */
export async function waitForPipelineRest(
  backend: E2EBackend,
  id: string,
  pred: (t: TaskRow) => boolean,
  timeoutMs = 30_000,
): Promise<TaskRow> {
  let last: TaskRow | null = null;
  await expect(async () => {
    last = await getTaskRest(backend, id);
    expect(pred(last)).toBe(true);
  }).toPass({ timeout: timeoutMs });
  return last!;
}

/** `POST /tasks/:id/pipeline/retry` (no body: retries every stuck execution). */
export async function retryPipelineRest(backend: E2EBackend, id: string): Promise<void> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}/pipeline/retry`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({}),
  });
  await expectOk(res, `POST /tasks/${id}/pipeline/retry`);
}

/** `POST /tasks/:id/pipeline/review` (accept or return a pending human gate). */
export async function reviewPipelineRest(
  backend: E2EBackend,
  id: string,
  body: { stepId: string; seq: number; decision: "accept" | "return"; comment?: string; mode?: "fresh" | "resume" },
): Promise<void> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}/pipeline/review`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify(body),
  });
  await expectOk(res, `POST /tasks/${id}/pipeline/review`);
}

/** `POST /tasks/:id/pipeline/restart` (fresh run; clears history). */
export async function restartPipelineRest(backend: E2EBackend, id: string): Promise<void> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}/pipeline/restart`, {
    method: "POST",
    headers: auth(backend),
  });
  await expectOk(res, `POST /tasks/${id}/pipeline/restart`);
}

/**
 * Opens the app and waits until the app's single global-events
 * stream (`GET /events`) has been requested — toasts are live-only,
 * so a task started before the subscription exists never toasts. Waits on
 * the REQUEST, not a response (same as pipelines-run.spec.ts).
 */
export async function gotoAppSubscribed(page: Page, backend: E2EBackend): Promise<void> {
  const globalEventsRequested = page.waitForRequest((r) => new URL(r.url()).pathname === "/events");
  await gotoApp(page, backend.bootBase);
  await globalEventsRequested;
}

// ---------------------------------------------------------------------------
// Locators
// ---------------------------------------------------------------------------

/** The scrolling list of the Tasks panel. */
export function tasksList(page: Page): Locator {
  return page.getByTestId("tasks-list");
}

/** A task card by task id (`data-task-id` on the card root). */
export function boardCardById(page: Page, id: string): Locator {
  return page.locator(`[data-task-id="${id}"]`);
}

// ---------------------------------------------------------------------------
// Scroll primitives
// ---------------------------------------------------------------------------

export interface ScrollOffsets {
  left: number;
  top: number;
}

export interface ScrollRange {
  maxLeft: number;
  maxTop: number;
  clientWidth: number;
  clientHeight: number;
}

/** Current `scrollLeft`/`scrollTop` of the element. */
export async function readScroll(loc: Locator): Promise<ScrollOffsets> {
  return loc.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
}

/** Max scroll offsets (`scrollWidth - clientWidth`, …) and the client size. */
export async function scrollRange(loc: Locator): Promise<ScrollRange> {
  return loc.evaluate((el) => ({
    maxLeft: el.scrollWidth - el.clientWidth,
    maxTop: el.scrollHeight - el.clientHeight,
    clientWidth: el.clientWidth,
    clientHeight: el.clientHeight,
  }));
}

/**
 * Writes `scrollLeft`/`scrollTop` (an omitted axis is left alone). When
 * either value actually changed, waits for that element's next `scroll`
 * event and then two animation frames, so the app's React `onScroll` handler
 * has run and saved the offsets; resolves anyway if no scroll event arrives
 * within ~1s. Returns the actual (browser-clamped) offsets, and returns
 * immediately when nothing changed.
 */
export async function scrollToOffsets(
  loc: Locator,
  offsets: { left?: number; top?: number },
): Promise<ScrollOffsets> {
  return loc.evaluate(
    (el, { left, top }) =>
      new Promise<{ left: number; top: number }>((resolve) => {
        const beforeLeft = el.scrollLeft;
        const beforeTop = el.scrollTop;
        let done = false;
        let timer = 0;
        const finish = () => {
          if (done) return;
          done = true;
          el.removeEventListener("scroll", onScroll);
          window.clearTimeout(timer);
          requestAnimationFrame(() =>
            requestAnimationFrame(() => resolve({ left: el.scrollLeft, top: el.scrollTop })),
          );
        };
        const onScroll = () => finish();
        el.addEventListener("scroll", onScroll);
        if (left !== undefined) el.scrollLeft = left;
        if (top !== undefined) el.scrollTop = top;
        if (el.scrollLeft === beforeLeft && el.scrollTop === beforeTop) {
          done = true;
          el.removeEventListener("scroll", onScroll);
          resolve({ left: el.scrollLeft, top: el.scrollTop });
          return;
        }
        timer = window.setTimeout(finish, 1000);
      }),
    { left: offsets.left, top: offsets.top },
  );
}
