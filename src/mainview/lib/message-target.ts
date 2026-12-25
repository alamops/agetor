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
  /** Keep it above the message box, to go out with the message. */
  add(reply: QuotedReply): void;
  /** Resolves to whether it went. */
  send(reply: QuotedReply): Promise<boolean>;
}

const targets = new Map<string, MessageTarget>();
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

export function useOfferMessageTarget(owner: string, { blocked, canSendNow, disabled, projectWords, add, send }: MessageTarget): void {
  const now = useRef({ add, send });
  now.current = { add, send };
  useEffect(() => {
    const target: MessageTarget = { blocked, canSendNow, disabled, projectWords, add: (r) => now.current.add(r), send: (r) => now.current.send(r) };
    targets.set(owner, target);
    tell();
    return () => {
      if (targets.get(owner) !== target) return;
      targets.delete(owner);
      tell();
    };
  }, [owner, blocked, canSendNow, disabled, projectWords]);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useMessageTarget(owner: string): MessageTarget | null {
  return useSyncExternalStore(subscribe, useCallback(() => targets.get(owner) ?? null, [owner]));
}
