// The one place an automatic permission reply is chosen (docs/plans/agent-host-claude-sdk.md
// P7, F35, §7.1). fx in full-access mode and Cursor answer `session/request_permission`
// by themselves, and with no core connected such a turn would stop at its first request. The
// driver picks an `AcpAutoReply` policy at launch (it travels in the launch file) and only the
// host calls `selectAutoReply`. The policies reproduce today's decisions exactly:
//
//  - fx `yolo` (fx-acp.ts, handlePermissionRequest): the first offered option of kind
//    `allow_once`, else `allow_always`, else the first option offered, else "cancelled":
//    `{kind: "by-kind", prefer: ["allow_once", "allow_always"], fallbackToFirst: true, cancelWhenStopped: true}`
//    (a request that arrives after the turn was stopped is answered "cancelled", as fx's Stop does).
//  - fx with a mode it doesn't know: `reject_once`, else `reject_always`, no fallback, so
//    "cancelled" when neither is offered:
//    `{kind: "by-kind", prefer: ["reject_once", "reject_always"], fallbackToFirst: false}`.
//  - Cursor (cursor-acp.ts, `cursorPermissionRpcResult`): option `allow-once`, whatever is
//    offered, or "cancelled" once the turn was stopped:
//    `{kind: "fixed-option", optionId: "allow-once", cancelWhenStopped: true}`.
//  - everything else: `{kind: "none"}`; the request waits for the core and becomes a card.

import type { AcpAutoReply } from "./protocol.ts";

/** The only request the host ever answers by itself. */
export const PERMISSION_REQUEST_METHOD = "session/request_permission";

export interface AutoReplyState {
  /** A `session/cancel` has been sent and no `session/prompt` since. */
  stopped: boolean;
}

export interface AutoReply {
  /** The JSON-RPC `result` to send back. */
  result: Record<string, unknown>;
  /** The `outcome` the `sent` record carries: `selected:<optionId>` or `cancelled`. */
  outcome: string;
}

const CANCELLED: AutoReply = { result: { outcome: { outcome: "cancelled" } }, outcome: "cancelled" };

function selected(optionId: string): AutoReply {
  return { result: { outcome: { outcome: "selected", optionId } }, outcome: `selected:${optionId}` };
}

function offeredOptions(params: unknown): Array<{ optionId: string; kind?: string }> {
  const raw = (params as { options?: unknown } | null | undefined)?.options;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ optionId: string; kind?: string }> = [];
  for (const o of raw) {
    if (typeof o !== "object" || o === null) continue;
    const { optionId, kind } = o as { optionId?: unknown; kind?: unknown };
    if (typeof optionId === "string") out.push({ optionId, kind: typeof kind === "string" ? kind : undefined });
  }
  return out;
}

/**
 * The automatic reply to a `session/request_permission` request with these `params`, or null
 * when the policy leaves it to the core. Pure.
 */
export function selectAutoReply(policy: AcpAutoReply, params: unknown, state: AutoReplyState): AutoReply | null {
  switch (policy.kind) {
    case "none":
      return null;
    case "fixed-option":
      return policy.cancelWhenStopped && state.stopped ? CANCELLED : selected(policy.optionId);
    case "by-kind": {
      if (policy.cancelWhenStopped && state.stopped) return CANCELLED;
      const options = offeredOptions(params);
      let chosen: { optionId: string } | undefined;
      for (const kind of policy.prefer) {
        chosen = options.find((o) => o.kind === kind);
        if (chosen) break;
      }
      if (!chosen && policy.fallbackToFirst) chosen = options[0];
      return chosen ? selected(chosen.optionId) : CANCELLED;
    }
  }
}

/** Whether a launch-file value is a policy this build understands. */
export function isAcpAutoReply(v: unknown): v is AcpAutoReply {
  if (typeof v !== "object" || v === null) return false;
  const p = v as Record<string, unknown>;
  if (p.kind === "none") return true;
  if (p.kind === "fixed-option") return typeof p.optionId === "string" && typeof p.cancelWhenStopped === "boolean";
  if (p.kind === "by-kind") {
    return (
      Array.isArray(p.prefer) &&
      p.prefer.every((k) => typeof k === "string") &&
      typeof p.fallbackToFirst === "boolean" &&
      (p.cancelWhenStopped === undefined || typeof p.cancelWhenStopped === "boolean")
    );
  }
  return false;
}
