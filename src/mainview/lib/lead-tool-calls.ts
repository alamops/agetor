// What the chat with a project's orchestrator shows of its tools
// (docs/architecture/crew-lead.md#the-chat). It reads and acts with one call after
// another, and what comes of them has a line or a card of its own in the chat.

import type { TaskEventsPage } from "./api.ts";
import { isToolAnswers, projectNewsBody, PROJECT_NEWS_TAG, TOOLS_FOR_THE_USER, withoutToolBlocks } from "../../shared/crew-lead.ts";
import type { RunEvent } from "../../shared/types.ts";
import { normalizeDeliveredUserText } from "../../shared/user-message.ts";
import { storedChoice } from "./stored-choice.ts";

/** Settings → General: whether that chat shows the tool calls. */
export const leadToolCalls = storedChoice<"hidden" | "shown">("orchestratorToolCalls", ["hidden", "shown"], "hidden");

/** The id of a call that is for the user; null for any other. */
function idForTheUser(data: string): string | null {
  // Most calls name none of these, and their input can be long.
  if (!TOOLS_FOR_THE_USER.some((name) => data.includes(`"${name}"`))) return null;
  try {
    const call = JSON.parse(data) as { id?: unknown; name?: unknown };
    return typeof call.id === "string" && TOOLS_FOR_THE_USER.includes(call.name as string) ? call.id : null;
  } catch {
    return null;
  }
}

/** Its replies as they are shown. Each is the same object every time, so the block that draws it is not drawn again. */
const withoutBlock = new WeakMap<RunEvent, RunEvent | null>();

function said(e: RunEvent): RunEvent | null {
  let shown = withoutBlock.get(e);
  if (shown === undefined) {
    const text = withoutToolBlocks(e.data);
    shown = text === e.data ? e : text ? { ...e, data: text } : null;
    withoutBlock.set(e, shown);
  }
  return shown;
}

function isAnswerToBlock(data: string): boolean {
  if (!data.includes(PROJECT_NEWS_TAG)) return false;
  const news = projectNewsBody(normalizeDeliveredUserText(data));
  return news !== null && isToolAnswers(news);
}

/** Leaves out the orchestrator's tool calls and their results, also the ones it asks for in a reply when its harness did not load the tools. */
export function dropLeadToolCalls(events: readonly RunEvent[]): RunEvent[] {
  const kept = new Set<string>();
  const out: RunEvent[] = [];
  for (const e of events) {
    if (e.stream === "tool_use") {
      const id = idForTheUser(e.data);
      if (id === null) continue;
      kept.add(id);
    } else if (e.stream === "tool_result") {
      if (![...kept].some((id) => e.data.includes(JSON.stringify(id)))) continue;
    } else if (e.stream === "assistant") {
      const shown = said(e);
      if (shown) out.push(shown);
      continue;
    } else if (e.stream === "user" && isAnswerToBlock(e.data)) {
      continue;
    }
    out.push(e);
  }
  return out;
}

/** How many pages of nothing but tool calls one press of "Load earlier messages" goes through. */
const PAGES_AT_ONCE = 5;

/** The events before `beforeId`, with as many pages as it takes for one of them to show something. */
export async function fetchPageThatShows(fetchPage: (beforeId: number) => Promise<TaskEventsPage>, beforeId: number): Promise<TaskEventsPage> {
  let page = await fetchPage(beforeId);
  for (let i = 1; i < PAGES_AT_ONCE && page.hasMore && page.earliestId !== null && dropLeadToolCalls(page.events).length === 0; i++) {
    const older = await fetchPage(page.earliestId);
    page = { ...older, events: [...older.events, ...page.events] };
  }
  return page;
}
