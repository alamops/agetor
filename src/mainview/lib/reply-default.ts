import { useSyncExternalStore } from "react";
import { api } from "./api.ts";

/**
 * What Enter and the send button of the run panel's reply box do: keep the reply above the message box ("add"), or send it
 * to the agent at once ("send"). Cmd/Ctrl+Enter does the other one. Picked in the box's own menu and kept as a preference;
 * `App.tsx` seeds it from the preferences it reads at launch.
 */
export type ReplyAction = "add" | "send";

export const REPLY_DEFAULT_PREF = "selectionReplyDefault";

export function parseReplyDefault(raw: string | undefined): ReplyAction {
  return raw === "send" ? "send" : "add";
}

let current: ReplyAction = "add";
let chosen = false;
const listeners = new Set<() => void>();

function set(next: ReplyAction): void {
  if (next === current) return;
  current = next;
  for (const fn of listeners) fn();
}

/** The stored preference, read at launch. A choice made before it arrived stands. */
export function seedReplyDefault(raw: string | undefined): void {
  if (!chosen) set(parseReplyDefault(raw));
}

export function chooseReplyDefault(next: ReplyAction): void {
  chosen = true;
  set(next);
  // No automatic retry: a late replay of this choice could overwrite a newer one.
  void api.setPreference(REPLY_DEFAULT_PREF, next, { retry: false }).catch(() => { /* stands until the next launch */ });
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useReplyDefault(): ReplyAction {
  return useSyncExternalStore(subscribe, () => current, () => current);
}
