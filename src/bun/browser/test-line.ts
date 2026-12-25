// The address through which one run of tests reaches the Chrome that was
// started for it (docs/architecture/browser.md#tests-of-the-project). Nobody
// can guess it, it leads to nothing but that Chrome, and it closes with the run.

import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { CdpEvent } from "./cdp.ts";
import type { Chrome, SharedChrome } from "./chrome.ts";

interface Message {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

interface Client {
  chrome: Promise<SharedChrome> | null;
  /** The page of each of its sessions. */
  pages: Map<string, string>;
}

/** Files a test puts into a field come in one message. */
const LONGEST_MESSAGE = 256 * 1024 * 1024;

export interface TestAddress {
  url: string;
  close(): void;
}

export function openTestAddress(chrome: Chrome, onMouse: (targetId: string, params: { type: string; x: number; y: number }) => void): TestAddress {
  const secret = `/${randomBytes(32).toString("hex")}`;
  const send = (ws: ServerWebSocket<Client>, message: object) => void ws.send(JSON.stringify(message));
  const onEvent = (ws: ServerWebSocket<Client>, e: CdpEvent) => {
    if (e.method === "Target.attachedToTarget") {
      const { sessionId, targetInfo } = e.params as { sessionId: string; targetInfo: { targetId: string } };
      ws.data.pages.set(sessionId, targetInfo.targetId);
    }
    send(ws, e);
  };
  const server = Bun.serve<Client>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname === secret && srv.upgrade(req, { data: { chrome: null, pages: new Map() } })) return;
      return new Response(null, { status: 404 });
    },
    websocket: {
      idleTimeout: 0,
      maxPayloadLength: LONGEST_MESSAGE,
      backpressureLimit: LONGEST_MESSAGE,
      open(ws) {
        ws.data.chrome = chrome.share((e) => onEvent(ws, e));
        ws.data.chrome.catch(() => ws.close());
      },
      message(ws, text) {
        let m: Message;
        try {
          m = JSON.parse(String(text));
        } catch {
          return ws.close();
        }
        const answer = (a: object) => send(ws, { id: m.id, sessionId: m.sessionId, ...a });
        // Whoever started it ends it.
        if (m.method === "Browser.close") return answer({ result: {} });
        const page = m.sessionId && ws.data.pages.get(m.sessionId);
        if (page && m.method === "Input.dispatchMouseEvent") onMouse(page, m.params as never);
        ws.data.chrome!.then((c) => c.ask(m.method, m.params, m.sessionId)).then(answer, () => {});
      },
      close(ws) {
        ws.data.chrome?.then((c) => c.close(), () => {});
      },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}${secret}`, close: () => void server.stop(true) };
}
