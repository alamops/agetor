// Who may open a terminal of this computer on a phone and type in it: every rule about that is here
// (docs/architecture/phone-terminal.md#who-may-do-what).

import { toHex } from "@agetor/remote-protocol/bytes";
import { levelAtLeast } from "@agetor/remote-protocol/levels";
import type { TerminalMessages, TerminalOwner } from "@agetor/remote-protocol/terminal";
import type { Audit } from "../audit.ts";
import type { RateLimiter } from "../rate-limit.ts";
import type { PhoneChannel } from "../types.ts";
import { TerminalView } from "./terminal-view.ts";

export const TERMINAL_OPS = ["terminal-open", "terminal-show", "terminal-drawn", "terminal-act", "terminal-close"] as const;
type TerminalOp = (typeof TERMINAL_OPS)[number];

export interface PhoneTerminalDeps {
  isUnlocked(): boolean;
  limiter: Pick<RateLimiter, "check">;
  audit: Pick<Audit, "event" | "refusal">;
  /** Say so on the computer. */
  opened(owner: TerminalOwner): void;
}

/** The one view of terminals that a session can have. */
export interface PhoneTerminal {
  receive(type: TerminalOp, body: unknown): Promise<void>;
  /** The session is over. */
  end(): void;
}

/** One line in the log for what is done in a terminal for this long. */
const USED_MS = 10 * 60_000;

export function createPhoneTerminal(ch: PhoneChannel, { isUnlocked, limiter, audit, opened }: PhoneTerminalDeps): PhoneTerminal {
  const { deviceId, deviceName, level, sessionHash } = ch.principal;
  let current: { name: string; view: TerminalView; used: Map<string, number>; opening: object } | null = null;
  /** The newest one that was asked for: an older one that is only opening is not wanted any more, not even one of the same name. */
  let wanted: { name: string } | null = null;

  const note = (action: string, target: unknown) => audit.event(action, { deviceId, sessionHash: toHex(sessionHash), target, resultCode: "ok" });
  const fail = (id: string, code: string, message: string) => {
    void audit.refusal(deviceId, code, "terminal").catch(() => undefined);
    ch.send("error", { id, code, message });
  };

  function close(reason: TerminalMessages["terminal-over"]["reason"] | null): void {
    wanted = null;
    if (!current) return;
    const { name, view } = current;
    current = null;
    view.close();
    if (reason && ch.isOpen()) ch.send("terminal-over", { view: name, reason });
    void note("terminal-close", null).catch(() => undefined);
  }

  /** Why nothing may be done, if so. */
  const refusal = (): [code: string, message: string] | null =>
    !levelAtLeast(level, "configure") ? ["level", "this device's level is too low for that"] : !isUnlocked() ? ["unlock", "unlock the app first"] : null;

  async function open({ id, view: name, owner }: TerminalMessages["terminal-open"]): Promise<void> {
    const refused = refusal();
    if (refused) return fail(id, ...refused);
    if (!limiter.check(deviceId, "normal").ok) return fail(id, "rate-limited", "too many requests");
    close("replaced");
    const opening = { name };
    wanted = opening;
    const view = await TerminalView.open(owner, {
      name: deviceName,
      mayTurn: isUnlocked,
      queuedBytes: () => ch.queuedBytes(),
      send: (type, body) => {
        if (current?.opening === opening && ch.isOpen()) ch.send(type, { view: name, ...body });
      },
      over: (reason) => {
        if (current?.opening === opening) close(reason);
      },
    });
    if (!view) return fail(id, "gone", "this is not there any more");
    try {
      // The log says it before the phone sees anything.
      await note("terminal-open", owner.kind === "task" ? { taskId: owner.id } : { crewId: owner.id });
    } catch (e) {
      view.close();
      throw e;
    }
    if (wanted !== opening || !ch.isOpen() || !ch.peerPresent()) {
      view.close();
      return ch.isOpen() ? ch.send("error", { id, code: "gone", message: "this was closed" }) : undefined;
    }
    current = { name, view, used: new Map(), opening };
    ch.send("ok", { id });
    view.tell();
    opened(owner);
  }

  function show(m: TerminalMessages["terminal-show"], { view }: NonNullable<typeof current>): void {
    // Another size of what is shown needs nothing. Anything else is a thing to do: another terminal, or the first one.
    const refused = view.shown === null || (m.tab !== null && m.tab !== view.shown) ? refusal() : null;
    if (refused) return fail(m.view, ...refused);
    view.show(m);
  }

  function act({ view: name, act }: TerminalMessages["terminal-act"], { view, used }: NonNullable<typeof current>): void {
    const refused = refusal();
    if (refused) return fail(name, ...refused);
    if (act.kind === "new" && !limiter.check(deviceId, "normal").ok) return fail(name, "rate-limited", "too many requests");
    const tab = act.kind === "new" ? null : act.tab;
    if (tab !== null && (act.kind === "close" ? view.has(tab) : tab === view.shown) && Date.now() - (used.get(tab) ?? -Infinity) >= USED_MS) {
      used.set(tab, Date.now());
      void note("terminal-use", { terminal: tab }).catch(() => undefined);
    }
    view.act(act);
  }

  const stopWatching = ch.onPeerChange((present) => {
    if (!present) close("gone");
  });

  return {
    async receive(type, body) {
      if (type === "terminal-open") return await open(body as TerminalMessages["terminal-open"]).catch((e: Error) => {
        console.warn(`[agetor:terminal] a phone's terminal did not open: ${e.message}`);
        ch.send("error", { id: (body as TerminalMessages["terminal-open"]).id, code: "internal", message: "the terminal could not be opened" });
      });
      const { view: name } = body as { view: string };
      if (type === "terminal-close" && name === wanted?.name) return close(null);
      if (current?.name !== name) return type === "terminal-show" || type === "terminal-act" ? ch.send("terminal-over", { view: name, reason: "gone" }) : undefined;
      if (type === "terminal-show") show(body as TerminalMessages["terminal-show"], current);
      else if (type === "terminal-act") act(body as TerminalMessages["terminal-act"], current);
      else if (type === "terminal-drawn") current.view.drawn((body as TerminalMessages["terminal-drawn"]).n);
    },
    end() {
      stopWatching();
      close(null);
    },
  };
}
