// `acp` mode: an agent that speaks JSON-RPC over its stdio (Cursor, fx, Antigravity, Copilot's ACP
// probe), one JSON object per line (docs/plans/agent-host-claude-sdk.md §3.1 rules 4 and 6).
//
//  - Every line the agent writes is recorded in full as `out`/`err`, after every `launch.acp.redact`
//    string has been replaced, one cut across two records included (`makeStreamRedactor`). The core's driver replays them.
//  - A line the core sends (`cmd stdin-line`) is written to the agent and recorded as a `sent`
//    record that holds only the request id, the method, the session id and the outcome of an
//    answer: never a body. `session/cancel` is recorded too. The record follows the write: a crash
//    between the two leaves a message the core will send again to a freshly started agent.
//  - A `session/request_permission` request is answered by `acp-auto-reply.ts` when the launch
//    policy has an answer, so a full-access turn goes on with no core connected.
//  - With no core connected, 60 seconds after every `session/prompt` has a recorded reply (and there
//    was at least one) the agent is closed; with no prompt ever sent, 60 seconds after the start or
//    the last disconnect, also closed, and no failure is recorded: §3.3 row 6 starts the run again.
//    With keepSetupAlive, a pending initialization or session request is also active work.

import { PERMISSION_REQUEST_METHOD, isAcpAutoReply, selectAutoReply } from "./acp-auto-reply.ts";
import type { HostModeContext, HostModeFactory, HostModeHandle } from "./mode.ts";
import { appendOutput, errText, failedHandle, makeStreamRedactor, startPipeAgent, type PipeAgent } from "./pipe-mode.ts";
import type { HostCommand } from "./protocol.ts";

type RpcId = number | string;

interface RpcShape {
  id?: RpcId;
  method?: string;
  params?: { sessionId?: unknown };
  result?: unknown;
  error?: unknown;
}

function rpcKey(id: RpcId): string {
  return `${typeof id}:${id}`;
}

function parseRpc(line: string): RpcShape | null {
  if (!line.startsWith("{")) return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const shape: RpcShape = {};
  if (typeof o.id === "number" || typeof o.id === "string") shape.id = o.id;
  if (typeof o.method === "string") shape.method = o.method;
  if (typeof o.params === "object" && o.params !== null) shape.params = o.params as RpcShape["params"];
  if ("result" in o) shape.result = o.result;
  if ("error" in o) shape.error = o.error;
  return shape;
}

/** The `outcome` of an answer the core sent: `selected:<optionId>`, `cancelled`, `form:<action>`, `error`, or `answered`. */
export function describeAnswer(rpc: RpcShape): string {
  if (rpc.error !== undefined) return "error";
  const result = rpc.result;
  if (typeof result === "object" && result !== null) {
    const r = result as { outcome?: unknown; action?: unknown };
    if (typeof r.action === "string") return `form:${r.action}`;
    const o = r.outcome;
    if (typeof o === "object" && o !== null) {
      const { outcome, optionId } = o as { outcome?: unknown; optionId?: unknown };
      if (outcome === "selected" && typeof optionId === "string") return `selected:${optionId}`;
      if (typeof outcome === "string") return outcome;
    }
  }
  return "answered";
}

function sessionOf(rpc: RpcShape): string | undefined {
  const s = rpc.params?.sessionId;
  return typeof s === "string" ? s : undefined;
}

export const acpMode: HostModeFactory = async (ctx: HostModeContext) => {
  const policy = ctx.launch.acp?.autoReply ?? { kind: "none" as const };
  if (!isAcpAutoReply(policy)) {
    ctx.log.append({ k: "fail", message: "the launch file holds an auto-reply policy this host does not know" });
    return failedHandle();
  }
  const redactOut = makeStreamRedactor(ctx.launch.acp?.redact ?? []);
  const redactErr = makeStreamRedactor(ctx.launch.acp?.redact ?? []);

  const pendingWork = new Set<string>();
  let stopped = false; // a session/cancel was sent and no session/prompt since
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let agent: PipeAgent | null = null;
  let closing = false;

  const clearCloseTimer = (): void => {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = null;
  };

  const closeAgent = (): void => {
    if (closing || !agent || agent.hasExited()) return;
    closing = true;
    void agent.stop().catch((e) => ctx.log.append({ k: "err", line: `[host] could not close the agent: ${errText(e)}` }));
  };

  /** Rule 6. Re-arms the 60-second close whenever the facts that decide it change. */
  const reevaluate = (): void => {
    clearCloseTimer();
    if (!agent || agent.hasExited() || closing || ctx.connected()) return;
    if (pendingWork.size > 0) return;
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (!ctx.connected() && pendingWork.size === 0) closeAgent();
    }, ctx.config.acpNoCoreCloseMs);
  };
  ctx.onConnectionChange(() => reevaluate());

  const sentRecord = (rpc: RpcShape, extra: { msg?: string; outcome?: string }): void => {
    const rec: { k: "sent"; rpc?: RpcId; method?: string; session?: string; outcome?: string; msg?: string } = { k: "sent" };
    if (rpc.id !== undefined) rec.rpc = rpc.id;
    if (rpc.method !== undefined) rec.method = rpc.method;
    const session = sessionOf(rpc);
    if (session !== undefined) rec.session = session;
    if (extra.outcome !== undefined) rec.outcome = extra.outcome;
    if (extra.msg !== undefined) rec.msg = extra.msg;
    ctx.log.append(rec);
  };

  const onInbound = (line: string): void => {
    const rpc = parseRpc(line);
    // The record comes first: the core must see a request before whatever answers it.
    appendOutput(ctx.log, "out", redactOut(line));
    if (!rpc || !agent) return;
    if (rpc.id !== undefined && rpc.method === undefined && (rpc.result !== undefined || rpc.error !== undefined)) {
      if (pendingWork.delete(rpcKey(rpc.id))) reevaluate();
      return;
    }
    if (rpc.id !== undefined && rpc.method === PERMISSION_REQUEST_METHOD) {
      const reply = selectAutoReply(policy, rpc.params, { stopped });
      if (!reply) return;
      try {
        agent.writeLine(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: reply.result }));
      } catch (e) {
        ctx.log.append({ k: "err", line: `[host] could not answer a permission request: ${errText(e)}` });
        return;
      }
      sentRecord({ id: rpc.id }, { outcome: reply.outcome });
    }
  };

  agent = await startPipeAgent(ctx, {
    stdin: "pipe",
    onOut: onInbound,
    onErr: (line) => appendOutput(ctx.log, "err", redactErr(line)),
  });
  if (!agent) return failedHandle();
  const running = agent;
  running.exited.then(clearCloseTimer, clearCloseTimer);
  reevaluate(); // no core yet connected? the 60 seconds start now

  const stdinLine = (cmd: HostCommand): void => {
    const line = cmd.line;
    if (typeof line !== "string") {
      ctx.log.append({ k: "err", line: "[host] stdin-line needs a string `line`" });
      return;
    }
    const rpc = parseRpc(line);
    if (!rpc) {
      ctx.log.append({ k: "err", line: "[host] refused a line that is not a JSON-RPC message" });
      return;
    }
    running.writeLine(line);
    const msg = typeof cmd.msg === "string" ? cmd.msg : undefined;
    if (rpc.method !== undefined) {
      const setup = ctx.launch.acp?.keepSetupAlive &&
        (rpc.method === "initialize" || rpc.method === "session/new" || rpc.method === "session/load");
      if (rpc.id !== undefined && (rpc.method === "session/prompt" || setup)) pendingWork.add(rpcKey(rpc.id));
      if (rpc.method === "session/prompt") stopped = false;
      else if (rpc.method === "session/cancel") stopped = true;
      sentRecord(rpc, { msg });
    } else if (rpc.id !== undefined) {
      sentRecord(rpc, { outcome: describeAnswer(rpc), msg });
    } else {
      sentRecord(rpc, { msg });
    }
    reevaluate();
  };

  const handle: HostModeHandle = {
    command(cmd) {
      if (cmd.type === "stdin-line") return stdinLine(cmd);
      ctx.log.append({ k: "err", line: `[host] acp mode ignores the command ${cmd.type}` });
    },
    isBusy: () => pendingWork.size > 0 && !running.hasExited(),
    stop: () => {
      closing = true;
      clearCloseTimer();
      return running.stop();
    },
    done: running.exited,
  };
  return handle;
};
