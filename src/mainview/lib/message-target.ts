// Who a comment on a page in the browser goes to (docs/architecture/browser.md#comments).
// The conversation beside a browser offers itself here under the browser's owner,
// because the panel of the browser is not inside it.

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { QuotedReply } from "../../shared/types.ts";

export interface MessageTarget {
  /** Why nothing can be said to it, in a sentence for the user. */
  blocked: string | null;
  /** While it can't, a comment can only be added to the message. */
  canSendNow: boolean;
  /** A send or a save is in flight. */
  disabled: boolean;
  /** Expected words for dictating. */
  projectWords?: string[];
  /** Keep it above the message box, to go out with the message. False when that box isn't there any more. */
  add(reply: QuotedReply): boolean;
  /** Quote a card in the message, and go on in the message box. */
  chatAbout(card: string, quote: string): void;
  /** Resolves to whether it went. */
  send(reply: QuotedReply): Promise<boolean>;
}

/** With the comment below it, so it isn't lost. */
export const NOT_ADDED = "The conversation was closed, so the comment was not added to its message";

const targets = new Map<string, MessageTarget>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

type Offer = Omit<MessageTarget, "add"> & {
  /** The task it goes to. One conversation shows one task after another, and a comment that takes a moment to be ready still
   *  goes to the one it was written for. */
  to: string;
  add(reply: QuotedReply): void;
};

export function useOfferMessageTarget(owner: string, { to, blocked, canSendNow, disabled, projectWords, add, chatAbout, send }: Offer): void {
  const now = useRef({ to, add, chatAbout, send, shown: false });
  if (now.current.to === to) Object.assign(now.current, { add, chatAbout, send });
  else now.current = { to, add, chatAbout, send, shown: false };
  useEffect(() => {
    const here = now.current;
    here.shown = true;
    return () => void (here.shown = false);
  }, [to]);
  useEffect(() => {
    const here = now.current;
    const target: MessageTarget = {
      blocked, canSendNow, disabled, projectWords,
      add: (r) => {
        if (here.shown) here.add(r);
        return here.shown;
      },
      chatAbout: (card, quote) => {
        if (here.shown) here.chatAbout(card, quote);
      },
      send: (r) => here.send(r),
    };
    targets.set(owner, target);
    tell();
    return () => {
      if (targets.get(owner) !== target) return;
      targets.delete(owner);
      tell();
    };
  }, [owner, to, blocked, canSendNow, disabled, projectWords]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useMessageTarget(owner: string): MessageTarget | null {
  return useSyncExternalStore(subscribe, useCallback(() => targets.get(owner) ?? null, [owner]));
}
