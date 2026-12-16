// The policies must reproduce what the fx and Cursor drivers answer today (fx-acp.ts, cursor-acp.ts).

import { describe, expect, test } from "bun:test";
import { PERMISSION_REQUEST_METHOD, isAcpAutoReply, selectAutoReply } from "./acp-auto-reply.ts";
import type { AcpAutoReply } from "./protocol.ts";

const FX_YOLO: AcpAutoReply = { kind: "by-kind", prefer: ["allow_once", "allow_always"], fallbackToFirst: true, cancelWhenStopped: true };
const FX_UNKNOWN: AcpAutoReply = { kind: "by-kind", prefer: ["reject_once", "reject_always"], fallbackToFirst: false };
const CURSOR: AcpAutoReply = { kind: "fixed-option", optionId: "allow-once", cancelWhenStopped: true };
const opts = (...kinds: Array<[string, string]>) => ({ options: kinds.map(([optionId, kind]) => ({ optionId, kind })) });
const idle = { stopped: false };

describe("selectAutoReply", () => {
  test("the one request it answers is session/request_permission", () => {
    expect(PERMISSION_REQUEST_METHOD).toBe("session/request_permission");
  });

  test("none leaves the request to the core", () => {
    expect(selectAutoReply({ kind: "none" }, opts(["a", "allow_once"]), idle)).toBeNull();
  });

  test("fx yolo: allow_once beats allow_always whatever the order, then the first offered option, never a rejection by name", () => {
    expect(selectAutoReply(FX_YOLO, opts(["always", "allow_always"], ["once", "allow_once"]), idle)).toEqual({
      result: { outcome: { outcome: "selected", optionId: "once" } },
      outcome: "selected:once",
    });
    expect(selectAutoReply(FX_YOLO, opts(["rej", "reject_once"], ["always", "allow_always"]), idle)?.outcome).toBe("selected:always");
    // nothing preferred: the first option is taken, as answerByKind(.., true) does
    expect(selectAutoReply(FX_YOLO, opts(["rej", "reject_once"], ["rej2", "reject_always"]), idle)?.outcome).toBe("selected:rej");
    // no options at all: cancelled
    expect(selectAutoReply(FX_YOLO, { options: [] }, idle)).toEqual({ result: { outcome: { outcome: "cancelled" } }, outcome: "cancelled" });
    expect(selectAutoReply(FX_YOLO, undefined, idle)?.outcome).toBe("cancelled");
  });

  test("fx with a mode it doesn't know rejects: reject_once, then reject_always, else cancelled (no first-option fallback)", () => {
    expect(selectAutoReply(FX_UNKNOWN, opts(["a", "allow_once"], ["r", "reject_once"]), idle)?.outcome).toBe("selected:r");
    expect(selectAutoReply(FX_UNKNOWN, opts(["a", "allow_once"], ["ra", "reject_always"]), idle)?.outcome).toBe("selected:ra");
    expect(selectAutoReply(FX_UNKNOWN, opts(["a", "allow_once"]), idle)?.outcome).toBe("cancelled");
  });

  test("Cursor: allow-once whatever is offered; cancelled once the turn was stopped", () => {
    expect(selectAutoReply(CURSOR, opts(["x", "reject_once"]), idle)).toEqual({
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
      outcome: "selected:allow-once",
    });
    expect(selectAutoReply(CURSOR, undefined, idle)?.outcome).toBe("selected:allow-once");
    expect(selectAutoReply(CURSOR, opts(["x", "allow_once"]), { stopped: true })?.outcome).toBe("cancelled");
    // fx answers "cancelled" after a Stop as well (its driver does); without the flag it would not
    expect(selectAutoReply(FX_YOLO, opts(["once", "allow_once"]), { stopped: true })?.outcome).toBe("cancelled");
    expect(selectAutoReply(FX_YOLO, opts(["once", "allow_once"]), idle)?.outcome).toBe("selected:once");
    const noFlag: AcpAutoReply = { kind: "by-kind", prefer: ["allow_once"], fallbackToFirst: true };
    expect(selectAutoReply(noFlag, opts(["once", "allow_once"]), { stopped: true })?.outcome).toBe("selected:once");
  });

  test("it ignores malformed options instead of throwing", () => {
    expect(selectAutoReply(FX_YOLO, { options: [null, 5, { kind: "allow_once" }, { optionId: 4 }, { optionId: "ok", kind: "allow_once" }] }, idle)?.outcome).toBe("selected:ok");
  });

  test("isAcpAutoReply accepts the three policies and nothing else", () => {
    for (const p of [{ kind: "none" }, FX_YOLO, FX_UNKNOWN, CURSOR]) expect(isAcpAutoReply(p)).toBe(true);
    for (const bad of [null, "none", { kind: "x" }, { kind: "by-kind", prefer: "a", fallbackToFirst: true }, { kind: "fixed-option", optionId: "a" }, { kind: "by-kind", prefer: [1], fallbackToFirst: false }, { kind: "by-kind", prefer: [], fallbackToFirst: false, cancelWhenStopped: "yes" }]) {
      expect(isAcpAutoReply(bad)).toBe(false);
    }
  });
});
