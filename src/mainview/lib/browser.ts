// Agetor's own browser as the app sees it (docs/architecture/browser.md#the-panel):
// whose is open, which tab was last looked at, and the line to the core.

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { api } from "@/lib/api";
import { browserOwnerKey, type BrowserClientMessage, type BrowserOwner, type BrowserServerMessage } from "../../shared/browser.ts";
import { AGENT_BROWSER_PREF } from "../../shared/browser-tools.ts";
import { storedChoice } from "./stored-choice.ts";

/** Whether agents get the browser. */
export const agentBrowser = storedChoice<"on" | "off">(AGENT_BROWSER_PREF, ["on", "off"], "on");

// ── what is open ────────────────────────────────────────────────────────────

const open = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function setBrowserOpen(owner: BrowserOwner, on: boolean): void {
  const key = browserOwnerKey(owner);
  if (open.has(key) === on) return;
  if (on) open.add(key);
  else open.delete(key);
  for (const listener of listeners) listener();
}

export function useBrowserOpen(owner: BrowserOwner | null): boolean {
  const key = owner && browserOwnerKey(owner);
  return useSyncExternalStore(subscribe, useCallback(() => key !== null && open.has(key), [key]));
}

// ── links that open here ────────────────────────────────────────────────────

export interface BrowserPlace {
  owner: BrowserOwner;
  /** The project that has the default profile. */
  crewId: string | null;
}
const places = new Map<symbol, BrowserPlace>();

/** Say whose browser would be seen: a task's while it is on the screen, and under it the project's. */
export function useBrowserPlace(owner: BrowserOwner | null, crewId: string | null): void {
  const kind = owner?.kind;
  const id = owner?.id;
  useEffect(() => {
    if (kind === undefined || id === undefined) return;
    const key = Symbol();
    places.set(key, { owner: { kind, id } as BrowserOwner, crewId });
    return () => void places.delete(key);
  }, [kind, id, crewId]);
}

export function browserPlace(): BrowserPlace | null {
  const all = [...places.values()];
  return all.findLast((p) => p.owner.kind === "task") ?? all.at(-1) ?? null;
}

export interface BrowserLink {
  url: string;
  /** Without one, the profile a new tab gets. */
  profile?: string;
}
/** Until the panel is there and its line stands. */
const links = new Map<string, BrowserLink[]>();

/** In a tab of its own, with the panel open. */
export function openInBrowser(owner: BrowserOwner, link: BrowserLink): void {
  const key = browserOwnerKey(owner);
  links.set(key, [...(links.get(key) ?? []), link]);
  setBrowserOpen(owner, true);
  for (const listener of listeners) listener();
}

/** Those waiting for this panel, each once. */
export function useLinks(key: string, ready: boolean, onLink: (link: BrowserLink) => void): void {
  const waiting = useSyncExternalStore(subscribe, useCallback(() => links.get(key), [key]));
  const now = useRef(onLink);
  now.current = onLink;
  useEffect(() => {
    if (!ready || !waiting) return;
    links.delete(key);
    for (const link of waiting) now.current(link);
  }, [key, ready, waiting]);
}

/** The tab each owner's panel showed last, so that it comes back to it. */
export const lastTab = new Map<string, string | null>();

// ── the line ────────────────────────────────────────────────────────────────

const AGAIN_MS = [300, 1000, 3000, 10_000];

export interface BrowserLineEvents {
  onMessage: (message: BrowserServerMessage) => void;
  onFrame: (data: ArrayBuffer) => void;
  /** True once it stands, false while it is being set up again. */
  onReady: (ready: boolean) => void;
}

export interface BrowserLine {
  send(message: BrowserClientMessage): void;
  close(): void;
}

/** It stays up until it is closed. An address that is sent while it is down goes out once it stands. The rest is
 *  lost: it is all about a page nobody saw then. */
export function openBrowserLine(owner: BrowserOwner, { onMessage, onFrame, onReady }: BrowserLineEvents): BrowserLine {
  let socket: WebSocket | null = null;
  let closed = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: BrowserClientMessage[] = [];
  const again = () => {
    if (!closed) timer = setTimeout(() => void connect(), AGAIN_MS[Math.min(tries++, AGAIN_MS.length - 1)]);
  };
  const connect = async () => {
    const url = await api.browserSocketUrl(owner).catch(() => null);
    if (closed) return;
    if (!url) return again();
    const ws = (socket = new WebSocket(url));
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      tries = 0;
      onReady(true);
    };
    ws.onmessage = ({ data }) => {
      if (typeof data !== "string") return onFrame(data as ArrayBuffer);
      const message = JSON.parse(data) as BrowserServerMessage;
      onMessage(message);
      // Not before the tabs are known: the last one shown would come over the new one.
      if (message.t !== "tabs") return;
      for (const late of waiting) ws.send(JSON.stringify(late));
      waiting = [];
    };
    ws.onclose = () => {
      if (closed) return;
      onReady(false);
      again();
    };
  };
  void connect();
  return {
    send(message) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
      else if (message.t === "open" || message.t === "go") waiting.push(message);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      socket?.close();
    },
  };
}
