// Who may open a live view and do something in it: every rule about that is
// here (docs/architecture/live-view.md#who-may-do-what).

import { toHex } from "@agetor/remote-protocol/bytes";
import { levelAtLeast } from "@agetor/remote-protocol/levels";
import type { LiveMessages } from "@agetor/remote-protocol/live";
import type { BrowserOwner } from "../../../shared/browser.ts";
import { tasks } from "../../db-async.ts";
import type { Audit } from "../audit.ts";
import type { RateLimiter } from "../rate-limit.ts";
import type { PhoneChannel } from "../types.ts";
import { LiveView } from "./live-view.ts";

export const LIVE_OPS = ["live-open", "live-show", "live-drawn", "live-act", "live-close"] as const;
type LiveOp = (typeof LIVE_OPS)[number];

export interface LiveDeps {
  isUnlocked(): boolean;
  limiter: Pick<RateLimiter, "check">;
  audit: Pick<Audit, "event" | "refusal">;
  /** Say so on the computer. */
  opened(taskId: string): void;
}

/** The one live view a session can have. */
export interface Live {
  receive(type: LiveOp, body: unknown): Promise<void>;
  /** The session is over. */
  end(): void;
}

/** One line in the log for what is done in a tab for this long. */
const USED_MS = 10 * 60_000;

/** What makes the computer work, unlike a touch: these count as requests do. */
const COUNTED = new Set<LiveMessages["live-act"]["act"]["kind"]>(["go", "open", "move", "close", "devices", "device"]);

/** The browser a task works in: that of its pipeline for a step, and that of the project for its orchestrator. */
async function ownerOf(taskId: string): Promise<BrowserOwner | null> {
  const task = await tasks.get(taskId);
  if (!task) return null;
  return task.crewLeadOf ? { kind: "crew", id: task.crewLeadOf } : { kind: "task", id: task.pipelineParentId ?? task.id };
}

export function createLive(ch: PhoneChannel, { isUnlocked, limiter, audit, opened }: LiveDeps): Live {
  const { deviceId, deviceName, level, sessionHash } = ch.principal;
  let current: { live: string; view: LiveView; used: Map<string, number> } | null = null;
  /** The newest one that was asked for: an older one that is only opening is not wanted any more, also when it has the same name. */
  let wanted: { live: string } | null = null;

  const note = (action: string, target: unknown) => audit.event(action, { deviceId, sessionHash: toHex(sessionHash), target, resultCode: "ok" });
  const fail = (id: string, code: string, message: string) => {
    void audit.refusal(deviceId, code, "live").catch(() => undefined);
    ch.send("error", { id, code, message });
  };

  function close(reason: LiveMessages["live-over"]["reason"] | null): void {
    wanted = null;
    if (!current) return;
    const { live, view } = current;
    current = null;
    view.close();
    if (reason && ch.isOpen()) ch.send("live-over", { live, reason });
    void note("live-close", null).catch(() => undefined);
  }

  /** Why nothing may be done, if so. */
  const refusal = (): [code: string, message: string] | null =>
    !levelAtLeast(level, "operate") ? ["level", "this device's level is too low for that"] : !isUnlocked() ? ["unlock", "unlock the app first"] : null;

  async function open({ id, live, taskId }: LiveMessages["live-open"]): Promise<void> {
    const refused = refusal();
    if (refused) return fail(id, ...refused);
    if (!limiter.check(deviceId, "normal").ok) return fail(id, "rate-limited", "too many requests");
    close("replaced");
    const me = (wanted = { live });
    const owner = await ownerOf(taskId);
    if (!owner) return fail(id, "gone", "this task is not there any more");
    // The log says it before the phone sees anything.
    await note("live-open", { taskId });
    const phone = {
      name: deviceName,
      mayTurn: isUnlocked,
      gone: () => {
        if (wanted === me) close("gone");
      },
    };
    const view = await LiveView.open(owner, phone, {
      send: (type, body) => {
        if (wanted !== me || !current || !ch.isOpen()) return;
        try {
          ch.send(type, { live, ...body });
        } catch (e) {
          // Most of these come from a timer, where nothing else would catch it.
          console.warn(`[agetor:live] ${type} could not be sent: ${(e as Error).message}`);
        }
      },
      waiting: () => ch.queuedBytes(),
    }).catch((e: unknown) => {
      void note("live-close", null).catch(() => undefined);
      throw e;
    });
    if (wanted !== me || !ch.isOpen() || !ch.peerPresent()) {
      view.close();
      void note("live-close", null).catch(() => undefined);
      return ch.isOpen() ? ch.send("error", { id, code: "gone", message: "this was closed" }) : undefined;
    }
    current = { live, view, used: new Map() };
    ch.send("ok", { id });
    opened(taskId);
  }

  function show(m: LiveMessages["live-show"], { view }: NonNullable<typeof current>): void {
    // Another size needs nothing. Another tab is a thing to do.
    const refused = m.tab !== null && m.tab !== view.shown ? refusal() : null;
    if (refused) return fail(m.live, ...refused);
    view.show(m);
  }

  function act({ live, act }: LiveMessages["live-act"], { view, used }: NonNullable<typeof current>): void {
    const refused = refusal();
    // A finger that went down in time may come up.
    if (refused && !(act.kind === "touch" && act.phase === "up" && view.isTouched)) return fail(live, ...refused);
    if (COUNTED.has(act.kind) && !limiter.check(deviceId, "normal").ok) return fail(live, "rate-limited", "too many requests");
    const tab = "tab" in act ? act.tab : act.kind === "answer" ? view.shown : null;
    if (tab !== null && view.has(tab) && Date.now() - (used.get(tab) ?? -Infinity) >= USED_MS) {
      used.set(tab, Date.now());
      void note("live-use", { tab }).catch(() => undefined);
    }
    view.act(act);
  }

  const stopWatching = ch.onPeerChange((present) => {
    if (!present) close("gone");
  });

  return {
    async receive(type, body) {
      if (type === "live-open") return await open(body as LiveMessages["live-open"]).catch((e: Error) => {
        console.warn(`[agetor:live] a live view did not open: ${e.message}`);
        ch.send("error", { id: (body as LiveMessages["live-open"]).id, code: "internal", message: "the browser could not be opened" });
      });
      const { live } = body as { live: string };
      if (type === "live-close" && live === wanted?.live) return close(null);
      if (current?.live !== live) return type === "live-show" || type === "live-act" ? ch.send("live-over", { live, reason: "gone" }) : undefined;
      if (type === "live-show") show(body as LiveMessages["live-show"], current);
      else if (type === "live-act") act(body as LiveMessages["live-act"], current);
      else if (type === "live-drawn") current.view.drawn((body as LiveMessages["live-drawn"]).n);
    },
    end() {
      stopWatching();
      close(null);
    },
  };
}
