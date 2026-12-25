// The line between a browser panel in the app and its tabs here
// (docs/architecture/browser.md#the-line).

import type { ServerWebSocket } from "bun";
import type { BrowserClientMessage, BrowserOwner } from "../../shared/browser.ts";
import { crews, tasks } from "../db-async.ts";
import { openPanel, type Panel } from "./tabs.ts";

export interface BrowserSocketData {
  browser: BrowserOwner;
  panel: Promise<Panel> | null;
}

type BrowserSocket = ServerWebSocket<BrowserSocketData>;

/** Whose browser this is, or null when there is no such task or project. A step works in the browser of its pipeline's task. */
export async function browserOwner(asked: BrowserOwner): Promise<BrowserOwner | null> {
  if (asked.kind === "crew") return asked.id === null || (await crews.get(asked.id)) ? asked : null;
  const task = await tasks.get(asked.id);
  return task ? { kind: "task", id: task.pipelineParentId ?? task.id } : null;
}

export function openBrowserSocket(ws: BrowserSocket): void {
  ws.data.panel = openPanel(ws.data.browser, {
    send: (message) => void ws.send(JSON.stringify(message)),
    sendFrame: (bytes) => void ws.sendBinary(bytes),
  });
  ws.data.panel.catch((e: Error) => {
    console.warn(`[agetor:browser] a panel did not open: ${e.message}`);
    ws.close();
  });
}

export function onBrowserMessage(ws: BrowserSocket, text: string): void {
  let message: BrowserClientMessage;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  // In the order they came, also those from before the panel was ready.
  ws.data.panel?.then((panel) => panel.receive(message)).catch(() => {});
}

export function closeBrowserSocket(ws: BrowserSocket): void {
  ws.data.panel?.then((panel) => panel.close()).catch(() => {});
}
