/**
 * The MCP side of a pipeline step's delegation: the per-step token and the
 * JSON-RPC handler behind `POST /mcp/pipeline/:stepTaskId`
 * (docs/architecture/security.md, docs/architecture/pipelines.md).
 *
 * The token is derived, not stored: `hex(HMAC-SHA256(key, "pipeline-step\0" +
 * stepTaskId))`, with 32 random bytes in `<dataDir>/pipeline-mcp.key`. So a
 * live agent session keeps a valid token across a core restart, a token is good
 * for one step only, and deleting the key file invalidates every token. Any
 * program running as the user can read the key; the CLI token it can also read
 * already reaches more.
 *
 * The transport is the plain-JSON subset of streamable HTTP: one reply per
 * request, no session id, no server stream. The route answers GET and DELETE
 * itself (405). The step a call acts on is always `ctx.stepTaskId`, the id the
 * token was verified for, never a value from the request body.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, fstatSync, linkSync, readSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DELEGATION_LIMITS,
  PIPELINE_MCP_SERVER_NAME,
  PIPELINE_MCP_TOOLS,
  parseDelegationRequests,
} from "../shared/pipeline.ts";
import type { DelegationHelper, DelegationRequest } from "../shared/types.ts";
import { registerLogSecret } from "./core-log.ts";
import { dataDir } from "./db-path.ts";
import { openReadNoFollow } from "./no-follow.ts";
import { isDbWorkerError, tokenMatches } from "./route-policy.ts";

// ── the step token ──────────────────────────────────────────────────────────

const KEY_FILE = "pipeline-mcp.key";
const KEY_BYTES = 32;

type StoredKey = { kind: "ok"; key: Buffer } | { kind: "missing" } | { kind: "unusable" };

/** Read the key without following a symlink. A symlink or a non-regular file
 *  throws (refused, never replaced); a file of the wrong size, or one others
 *  can read, is `unusable` and gets a fresh key. */
function readStoredKey(file: string): StoredKey {
  let fd: number;
  try {
    fd = openReadNoFollow(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (st.size !== KEY_BYTES || (st.mode & 0o077) !== 0) return { kind: "unusable" };
    const key = Buffer.alloc(KEY_BYTES);
    return readSync(fd, key, 0, KEY_BYTES, 0) === KEY_BYTES ? { kind: "ok", key } : { kind: "unusable" };
  } finally {
    closeSync(fd);
  }
}

/** Create the key file complete or not at all: written to an exclusive 0600
 *  sibling, then linked into place, which fails (and keeps the winner's key)
 *  when the name already exists. */
function createKeyFile(file: string): void {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 });
  try {
    linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    unlinkSync(tmp);
  }
}

/** Read on every use, never cached, so deleting the file revokes at once. */
function loadKey(): Buffer {
  const file = path.join(dataDir, KEY_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stored = readStoredKey(file);
    if (stored.kind === "ok") return stored.key;
    if (stored.kind === "unusable") rmSync(file, { force: true });
    createKeyFile(file);
  }
  throw new Error("the pipeline MCP key file could not be created");
}

function deriveToken(key: Buffer, stepTaskId: string): string {
  return createHmac("sha256", key).update(`pipeline-step\0${stepTaskId}`).digest("hex");
}

/** Mint the token of one step, for its launch. Throws when the key file is
 *  refused or can't be created. */
export function stepTokenFor(stepTaskId: string): string {
  const token = deriveToken(loadKey(), stepTaskId);
  registerLogSecret(token);
  return token;
}

let keyFailureLogged = false;

/**
 * True when `presented` is the token of `stepTaskId`; false on any doubt, an
 * unusable key file included. Only a token that verified is registered for log
 * redaction (a live session keeps its token across a restart): registering
 * every derivation would let unauthenticated requests grow that set.
 */
export function verifyStepToken(stepTaskId: string, presented: string): boolean {
  let expected: string;
  try {
    expected = deriveToken(loadKey(), stepTaskId);
  } catch (err) {
    if (!keyFailureLogged) {
      keyFailureLogged = true;
      console.warn("[pipeline-mcp] step tokens are refused, the key file is unusable:", err);
    }
    return false;
  }
  if (!tokenMatches(presented, Buffer.from(expected))) return false;
  registerLogSecret(expected);
  return true;
}

// ── the MCP handler ─────────────────────────────────────────────────────────

/** What the handler needs from the pipeline runner. Both are scoped to the one
 *  step named by `stepTaskId`. */
export interface PipelineMcpDeps {
  requestDelegation(stepTaskId: string, requests: DelegationRequest[], source: "mcp" | "block"):
    Promise<{ ok: true; round: number; accepted: { helperId: string; persona: string }[]; rejected: { persona: string; reason: string }[] } | { ok: false; error: string }>;
  helperStatus(stepTaskId: string, helperIds?: string[]): Promise<DelegationHelper[] | { error: string }>;
}

/** Most bytes of an MCP request body. The route stops reading there; the
 *  handler refuses longer text. */
export const MAX_BODY_BYTES = 256 * 1024;
/** Messages in one JSON-RPC batch; each `delegate` in it launches helpers. */
const MAX_BATCH = 16;
/** Newest first: an unknown requested version is answered with the first. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/** The tools as `tools/list` returns them. The limits in the schema are the
 *  ones `parseDelegationRequests` enforces; like it, both tools ignore keys
 *  they don't know. */
const TOOLS = [
  {
    ...PIPELINE_MCP_TOOLS.delegate,
    inputSchema: {
      type: "object",
      properties: {
        requests: {
          type: "array",
          minItems: 1,
          maxItems: DELEGATION_LIMITS.requestsPerRound,
          items: {
            type: "object",
            properties: {
              persona: { type: "string", description: "A persona's id or name from this step's list." },
              task: { type: "string", maxLength: DELEGATION_LIMITS.taskChars, description: "What the helper must do." },
              context: { type: "string", maxLength: DELEGATION_LIMITS.contextChars, description: "Background the helper needs." },
            },
            required: ["persona", "task"],
          },
        },
      },
      required: ["requests"],
    },
  },
  {
    ...PIPELINE_MCP_TOOLS.helperStatus,
    inputSchema: {
      type: "object",
      properties: {
        helperIds: { type: "array", items: { type: "string" }, description: "Only these helpers. Omit for all." },
      },
    },
  },
];

type RpcId = string | number | null;
type RpcReply =
  | { jsonrpc: "2.0"; id: RpcId; result: unknown }
  | { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string } };

const rpcResult = (id: RpcId, result: unknown): RpcReply => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string): RpcReply => ({ jsonrpc: "2.0", id, error: { code, message } });
const toolText = (text: string, isError: boolean) => ({ content: [{ type: "text", text }], isError });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function callDelegate(args: Record<string, unknown>, stepTaskId: string, deps: PipelineMcpDeps) {
  // Shape and size only: persona membership and the step's cap are the runner's.
  const parsed = parseDelegationRequests(args);
  if (!parsed.ok) return toolText(parsed.error, true);
  const outcome = await deps.requestDelegation(stepTaskId, parsed.requests, "mcp");
  if (!outcome.ok) return toolText(outcome.error, true);
  const { round, accepted, rejected } = outcome;
  return toolText(JSON.stringify({ round, accepted, rejected }), false);
}

async function callHelperStatus(args: Record<string, unknown>, stepTaskId: string, deps: PipelineMcpDeps) {
  const ids = args.helperIds;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((v) => typeof v === "string"))) {
    return toolText("helperIds must be an array of strings", true);
  }
  const helpers = await deps.helperStatus(stepTaskId, ids as string[] | undefined);
  if (!Array.isArray(helpers)) return toolText(helpers.error, true);
  return toolText(
    JSON.stringify({
      helpers: helpers.map(({ taskId, persona, task, status, summary, artifacts, openQuestions, error }) => ({
        helperId: taskId, persona, task, status, summary, artifacts, openQuestions, error,
      })),
    }),
    false,
  );
}

async function callTool(id: RpcId, params: unknown, stepTaskId: string, deps: PipelineMcpDeps): Promise<RpcReply> {
  if (!isRecord(params)) return rpcError(id, INVALID_PARAMS, "params must be an object");
  const { name } = params;
  const call = name === PIPELINE_MCP_TOOLS.delegate.name ? callDelegate
    : name === PIPELINE_MCP_TOOLS.helperStatus.name ? callHelperStatus
    : null;
  if (!call) return rpcError(id, INVALID_PARAMS, "unknown tool");
  const args = params.arguments ?? {};
  if (!isRecord(args)) return rpcError(id, INVALID_PARAMS, "arguments must be an object");
  try {
    return rpcResult(id, await call(args, stepTaskId, deps));
  } catch (err) {
    // A database worker failure keeps its 503 (route-policy.ts).
    if (isDbWorkerError(err)) throw err;
    console.warn(`[pipeline-mcp] ${String(name)} failed:`, err);
    // The outcome is unknown: helpers may have started before the failure.
    return rpcResult(id, toolText("the request could not be completed; check helper_status before asking again", true));
  }
}

/** One message of a request: its reply, or null for a notification (or a
 *  client's own response), which is never answered and never runs a tool. */
async function handleMessage(msg: unknown, stepTaskId: string, deps: PipelineMcpDeps): Promise<RpcReply | null> {
  if (!isRecord(msg) || msg.jsonrpc !== "2.0") return rpcError(null, INVALID_REQUEST, "invalid request");
  const { id, method, params } = msg;
  if (typeof method !== "string") {
    return "result" in msg || "error" in msg ? null : rpcError(null, INVALID_REQUEST, "invalid request");
  }
  if (id === undefined) return null;
  if (id !== null && typeof id !== "string" && typeof id !== "number") {
    return rpcError(null, INVALID_REQUEST, "invalid request");
  }
  switch (method) {
    case "initialize": {
      const asked = isRecord(params) ? params.protocolVersion : undefined;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.find((v) => v === asked) ?? PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: PIPELINE_MCP_SERVER_NAME, version: "1" },
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call":
      return callTool(id, params, stepTaskId, deps);
    default:
      // `server/discover` and `resources/*` land here: clients probe them and
      // carry on after this answer, which must ride an HTTP 200.
      return rpcError(id, METHOD_NOT_FOUND, "method not found");
  }
}

function reply(status: number, body?: RpcReply | RpcReply[]): Response {
  return body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * Answer one POST to a step's MCP route. The route has already verified the
 * step token for `ctx.stepTaskId`. `body` is the request's raw text; an
 * already parsed value is accepted too. A database worker failure is thrown for
 * the route walker's 503.
 */
export async function handlePipelineMcp(
  body: unknown,
  ctx: { stepTaskId: string },
  deps: PipelineMcpDeps,
): Promise<Response> {
  const text = typeof body === "string" ? body : JSON.stringify(body) ?? "";
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) {
    return reply(413, rpcError(null, INVALID_REQUEST, "request body too large"));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return reply(400, rpcError(null, PARSE_ERROR, "parse error"));
  }
  if (!Array.isArray(payload)) {
    const answer = await handleMessage(payload, ctx.stepTaskId, deps);
    if (!answer) return reply(202);
    return reply("error" in answer && answer.error.code === INVALID_REQUEST ? 400 : 200, answer);
  }
  if (payload.length === 0 || payload.length > MAX_BATCH) {
    return reply(400, rpcError(null, INVALID_REQUEST, `a batch holds 1 to ${MAX_BATCH} messages`));
  }
  const answers: RpcReply[] = [];
  // In order, one at a time: each item is checked and applied on its own.
  for (const msg of payload) {
    const answer = await handleMessage(msg, ctx.stepTaskId, deps);
    if (answer) answers.push(answer);
  }
  return answers.length ? reply(200, answers) : reply(202);
}
