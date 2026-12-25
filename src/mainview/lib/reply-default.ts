import { useSyncExternalStore } from "react";
import { api } from "./api.ts";

/**
 * What Enter and the send button of a reply box do: keep the reply above the message box ("add"), or send it to the agent at
 * once ("send"). Cmd/Ctrl+Enter does the other one. Picked in the box's own menu and kept as a preference; `App.tsx` seeds it
 * from the preferences it reads at launch.
 */
export type ReplyAction = "add" | "send";

export interface ReplyDefault {
  parse(raw: string | undefined): ReplyAction;
  /** The stored preferences, read at launch. A choice made before they arrived stands. */
  seed(prefs: Record<string, string>): void;
  choose(next: ReplyAction): void;
  use(): ReplyAction;
}

function replyDefault(pref: string, standard: ReplyAction): ReplyDefault {
  let current = standard;
  let chosen = false;
  const listeners = new Set<() => void>();
  const set = (next: ReplyAction) => {
    if (next === current) return;
    current = next;
    for (const fn of listeners) fn();
  };
  const subscribe = (fn: () => void) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  };
  const parse = (raw: string | undefined): ReplyAction => (raw === "send" || raw === "add" ? raw : standard);
  return {
    parse,
    seed(prefs) {
      if (!chosen) set(parse(prefs[pref]));
    },
    choose(next) {
      chosen = true;
      set(next);
      // No automatic retry: a late replay of this choice could overwrite a newer one.
      void api.setPreference(pref, next, { retry: false }).catch(() => { /* stands until the next launch */ });
    },
    use: () => useSyncExternalStore(subscribe, () => current, () => current),
  };
}

/** A reply to a selected part of the conversation. */
export const quoteDefault = replyDefault("selectionReplyDefault", "add");
/** A comment on a page in the browser: there, the agent changing it at once is what one waits for. */
export const pageCommentDefault = replyDefault("pageCommentDefault", "send");
