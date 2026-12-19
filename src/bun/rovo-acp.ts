/**
 * One standalone `rovo acp` child per turn. The host records the protocol,
 * so replay must issue the same requests in the same order. Version 1:
 * initialize → session/new or session/load → session/prompt.
 */
import {
  createAcpHostTransport,
  readFirstPromptMsg,
  type AcpFrozenDriver,
  type AcpHostLaunchOptions,
  type AcpLineMeta,
  type AcpLogOnlyFallback,
  type AcpTransport,
} from "./acp-host-transport.ts";
import type { AcpDriverAgent } from "./acp-turn.ts";
import type { ChunkHandler } from "./agent-types.ts";
import { acpChunkText, acpGenericToolData, acpToolResultData } from "./cursor-events.ts";
import { queuedInputs } from "./db-async.ts";
import { readHostState } from "./host/registry.ts";
import { cancelPendingForTask, registerFxPermission, type FxPermissionOption } from "./interactions.ts";

const DRIVER_VERSION = 1;
const autoReply = { kind: "none" } as const;

interface FrozenRovo extends AcpFrozenDriver {
  taskId: string;
  runId: string;
  cwd: string;
  resumeSessionId: string | null;
  hostOrdinal?: number;
}

interface Callbacks {
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
}

function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function nonempty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Only offer unambiguous, named choices supplied by this agent. */
function permissionOptions(value: unknown): FxPermissionOption[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  const options: FxPermissionOption[] = [];
  for (const item of value) {
    if (!record(item) || !nonempty(item.optionId) || !nonempty(item.name) || ids.has(item.optionId)) return [];
    ids.add(item.optionId);
    if (item.kind !== "allow_once" && item.kind !== "allow_always" && item.kind !== "reject_once" && item.kind !== "reject_always") continue;
    options.push({ optionId: item.optionId, name: item.name, kind: item.kind });
  }
  return options;
}

export function driveRovo(
  transport: AcpTransport,
  frozen: FrozenRovo,
  prompt: string,
  { onChunk, onSessionId }: Callbacks,
): AcpDriverAgent {
  const prefix = `rovo:${frozen.runId}:${frozen.hostOrdinal ?? 1}`;
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => { resolveDone = resolve; });
  let ended = false;
  let logOnly = false;
  let sessionId: string | null = null;
  let expected = 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let text: { stream: "assistant" | "thinking"; data: string; seq: number } | undefined;
  const started = new Set<string>();
  const completed = new Set<string>();
  const cards = new Set<string>();

  function flush(): void {
    if (!text) return;
    onChunk(text.stream, text.data, `${prefix}:${text.stream}:${text.seq}`);
    text = undefined;
  }

  function update(event: Record<string, unknown>, seq: number): void {
    const type = event.sessionUpdate;
    if (type === "agent_message_chunk" || type === "agent_thought_chunk") {
      const stream = type === "agent_message_chunk" ? "assistant" : "thinking";
      const data = acpChunkText(event);
      if (!data) return;
      if (text?.stream !== stream) flush();
      if (text) text.data += data;
      else text = { stream, data, seq };
      return;
    }
    if (type !== "tool_call" && type !== "tool_call_update") return;
    const id = event.toolCallId;
    if (!nonempty(id) || completed.has(id)) return;
    flush();
    if (!started.has(id)) {
      started.add(id);
      const name = nonempty(event.title) ? event.title : nonempty(event.kind) ? event.kind : "Tool";
      onChunk("tool_use", acpGenericToolData(id, name, event.rawInput ?? {}), `${prefix}:tool:${id}`);
    }
    if (event.status === "completed" || event.status === "failed") {
      completed.add(id);
      const data = acpToolResultData(id, event.rawOutput ?? event.content ?? "", event.status === "failed");
      onChunk("tool_result", data, `${prefix}:result:${id}`);
    }
  }

  function stop(code: number, error?: string): void {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    flush();
    if (error) {
      onChunk("status", error, `${prefix}:status`);
      onChunk("stderr", error, `${prefix}:error`);
    }
    if (cards.size) cancelPendingForTask(frozen.taskId, "cancelled");
    resolveDone(code);
    transport.kill();
  }

  function send(message: object): void {
    if (ended) return;
    try {
      transport.writeLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
    } catch {
      stop(1, "Rovo CLI stopped reading ACP requests.");
    }
  }

  function request(id: number, method: string, params: object): void {
    expected = id;
    clearTimeout(timer);
    // Work and permission prompts have no deadline. Don't start the setup
    // deadline while the host is still replaying its log.
    if (method !== "session/prompt") transport.onLive(() => {
      if (!ended && !logOnly && expected === id) {
        timer = setTimeout(() => stop(1, `Rovo CLI timed out during ${method}.`), 60_000);
      }
    });
    send({ id, method, params });
  }

  async function permission(id: string | number, params: Record<string, unknown>): Promise<void> {
    const cancel = () => send({ id, result: { outcome: { outcome: "cancelled" } } });
    const options = permissionOptions(params.options);
    const tool = params.toolCall;
    if (!sessionId || params.sessionId !== sessionId || !record(tool) || !nonempty(tool.toolCallId) || !options.length) {
      return cancel();
    }
    const cardId = `${prefix}:permission:${typeof id}:${id}`;
    if (cards.has(cardId)) return;
    cards.add(cardId);
    try {
      const { answer } = registerFxPermission({
        taskId: frozen.taskId,
        runId: frozen.runId,
        mode: "ask",
        harness: "rovo",
        cardId,
        toolCall: {
          toolCallId: tool.toolCallId,
          ...(nonempty(tool.title) ? { title: tool.title } : {}),
          ...(nonempty(tool.kind) ? { kind: tool.kind } : {}),
          ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
        },
        options,
      });
      const picked = await answer;
      if ("cancelled" in picked || !options.some((o) => o.optionId === picked.optionId)) return cancel();
      send({ id, result: { outcome: { outcome: "selected", optionId: picked.optionId } } });
    } catch {
      cancel();
    } finally {
      cards.delete(cardId);
    }
  }

  function receive(line: string, meta: AcpLineMeta): void {
    if (ended) return;
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { return; }
    if (!record(msg) || msg.jsonrpc !== "2.0") return;
    const { id, method, result, error } = msg;
    if (typeof method === "string") {
      const params = record(msg.params) ? msg.params : {};
      if (typeof id === "number" || typeof id === "string") {
        // An answered card is still a text boundary on replay. Keeping the
        // original row ids avoids folding new text into an already saved row.
        if (method === "session/request_permission") flush();
        if (meta.answered !== undefined) return;
        if (method === "session/request_permission") void permission(id, params);
        else send({ id, error: { code: -32601, message: "Method not supported" } });
      } else if (method === "session/update" && sessionId && params.sessionId === sessionId && record(params.update)) {
        // session/load replays history before its reply. Only this turn belongs in the new run.
        update(params.update, meta.seq);
      }
      return;
    }
    const step = logOnly ? (meta.sessionReply ? 2 : meta.promptReply ? 3 : null) : id === expected ? expected : null;
    if (step === null) return;
    // A log-only follower never ends a running turn because a stale or
    // missing session record cannot be reconstructed. Unmatched permission
    // requests still fail closed and the final prompt reply decides the run.
    if (logOnly && step === 2) {
      const reported = record(result) ? result.sessionId : null;
      sessionId = nonempty(reported) ? reported : frozen.resumeSessionId;
      if (sessionId) onSessionId?.(sessionId);
      return;
    }
    if (record(error)) {
      const detail = nonempty(error.message) ? error.message : "ACP request failed";
      const help = error.code === -32000 || /authenticat|log ?in|sign ?in/i.test(detail) ? " Run `rovo login` in a terminal and try again." : "";
      stop(1, `Rovo CLI: ${detail}${help}`);
      return;
    }
    if (!record(result)) return stop(1, "Invalid ACP response from Rovo CLI.");
    if (step === 1) {
      if (result.protocolVersion !== 1) return stop(1, "Rovo CLI does not support ACP version 1.");
      const resume = frozen.resumeSessionId;
      if (resume && (!record(result.agentCapabilities) || result.agentCapabilities.loadSession !== true)) {
        return stop(1, "This Rovo CLI cannot load the previous session.");
      }
      request(2, resume ? "session/load" : "session/new", {
        cwd: frozen.cwd, mcpServers: [], ...(resume ? { sessionId: resume } : {}),
      });
    } else if (step === 2) {
      const reported = result.sessionId ?? frozen.resumeSessionId;
      if (!nonempty(reported) || (frozen.resumeSessionId && reported !== frozen.resumeSessionId)) {
        return stop(1, "Rovo CLI returned an invalid session id.");
      }
      sessionId = reported;
      onSessionId?.(sessionId);
      if (!logOnly) request(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    } else {
      if (result.stopReason === "end_turn") stop(0);
      else if (result.stopReason === "cancelled") stop(1);
      else stop(1, `Rovo CLI stopped before completing the turn (${String(result.stopReason ?? "unknown reason")}).`);
    }
  }

  function kill(): void {
    if (sessionId) send({ method: "session/cancel", params: { sessionId } });
    stop(1);
  }

  transport.onStdout(receive);
  transport.onStderr((line, meta) => {
    if (!ended) onChunk("stderr", line, `${prefix}:stderr:${meta.seq}`);
  });
  transport.onStdoutEnd(() => stop(1, "Rovo CLI exited before completing the turn. Check `rovo login` in a terminal."));
  transport.onFatal((reason) => stop(1, reason));
  request(1, "initialize", {
    protocolVersion: 1,
    clientInfo: { name: "agetor", version: "0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  transport.start({
    cancel: kill,
    logOnly() { logOnly = true; clearTimeout(timer); },
    detached() { ended = true; clearTimeout(timer); },
  });
  return { kill, done, dispose: () => transport.dispose() };
}

interface Launch extends Callbacks {
  dataDir: string;
  taskId: string;
  runId: string;
  cwd: string;
  argv: string[];
  env: Record<string, string>;
  firstMsg: string;
  promptText: string;
  resumeSessionId: string | null;
  hostOptions?: AcpHostLaunchOptions["hostOptions"];
}

export async function spawnRovoOnHost(opts: Launch) {
  const { dataDir, taskId, runId, cwd, resumeSessionId, argv, env } = opts;
  const hostOrdinal = Math.max(1, (await queuedInputs.get(opts.firstMsg).catch(() => null))?.attempts ?? 1);
  const driver: FrozenRovo = { version: DRIVER_VERSION, taskId, runId, cwd, resumeSessionId, hostOrdinal };
  const redact = Object.entries(env).filter(([key, value]) =>
    /API_?KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value.length >= 8,
  ).map(([, value]) => value);
  const made = await createAcpHostTransport({
    dataDir, taskId, runId, driver, currentDriverVersion: DRIVER_VERSION,
    how: { launch: {
      argv, cwd, env, first: { msg: opts.firstMsg, text: opts.promptText },
      acp: { autoReply, redact }, hostOptions: opts.hostOptions,
    } },
  });
  if (made.outcome === "failed") return made;
  return { ...made, agent: driveRovo(made.transport, driver, opts.promptText, opts) };
}

function isFrozen(value: unknown): value is FrozenRovo {
  return record(value) && Number.isInteger(value.version) && nonempty(value.taskId)
    && nonempty(value.runId) && nonempty(value.cwd)
    && (value.resumeSessionId === null || nonempty(value.resumeSessionId))
    && (value.hostOrdinal === undefined || Number.isInteger(value.hostOrdinal));
}

export async function reattachRovoOnHost(opts: Callbacks & {
  dataDir: string;
  hostId: string;
  logOnlyFallback: AcpLogOnlyFallback<FrozenRovo>;
}) {
  const { dataDir, hostId, logOnlyFallback } = opts;
  let state: ReturnType<typeof readHostState>;
  try { state = readHostState(dataDir, hostId); }
  catch { return { outcome: "no-state" } as const; }
  if (state.kind !== "ok") return { outcome: "no-state" } as const;
  const msg = await readFirstPromptMsg(dataDir, hostId);
  if (msg === null) return { outcome: "no-first-prompt" } as const;
  const prompt = (await queuedInputs.get(msg))?.expanded;
  const stored = state.state.driver;
  // A missing prompt or unknown driver is not a license to send a fresh prompt.
  const valid = isFrozen(stored) && stored.taskId === logOnlyFallback.taskId && stored.runId === logOnlyFallback.runId;
  const driver: FrozenRovo = valid && prompt != null
    ? stored : { ...(valid ? stored : logOnlyFallback), version: DRIVER_VERSION + 1 };
  const made = await createAcpHostTransport({
    dataDir, taskId: driver.taskId, runId: driver.runId, driver, currentDriverVersion: DRIVER_VERSION,
    how: { attach: { hostId, acp: { autoReply } } },
  });
  if (made.outcome === "failed") return { outcome: "no-state", reason: made.message } as const;
  return { ...made, agent: driveRovo(made.transport, driver, prompt ?? "", opts) };
}
