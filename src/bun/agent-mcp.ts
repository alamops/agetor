/**
 * The JSON-RPC half of Agetor's own MCP servers: a pipeline step's
 * (`pipeline-mcp.ts`) and a project orchestrator's (`crew/lead-tools.ts`).
 * Both speak the plain-JSON subset of streamable HTTP: one reply per request,
 * no session id, no server stream. The routes answer GET and DELETE themselves
 * (405) and have verified the caller's token before they call this.
 */
import { isDbWorkerError } from "./route-policy.ts";

/** What a tool answers: text and pictures for the agent, and whether it is a refusal. */
export interface ToolAnswer {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError: boolean;
}

export const toolText = (text: string, isError = false): ToolAnswer => ({ content: [{ type: "text", text }], isError });

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>): Promise<ToolAnswer>;
}

/** One server, bound to whoever its token named. */
export interface McpServer {
  name: string;
  /** Told to the agent when it connects, on every start of its session. */
  instructions?: string;
  tools: readonly McpTool[];
  /** What a tool answers that is not offered now, by its name. An agent that was told of it at the start of its session still has it. */
  gone?: Readonly<Record<string, string>>;
  /** What a call that failed inside the core answers. What it did is unknown. */
  failureText: string;
}

/** Most bytes of an MCP request body. The route stops reading there; the
 *  handler refuses longer text. */
export const MAX_BODY_BYTES = 256 * 1024;
/** Messages in one JSON-RPC batch; each one can start work. */
const MAX_BATCH = 16;
/** Newest first: an unknown requested version is answered with the first. */
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

type RpcId = string | number | null;
type RpcReply =
  | { jsonrpc: "2.0"; id: RpcId; result: unknown }
  | { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string } };

const rpcResult = (id: RpcId, result: unknown): RpcReply => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: RpcId, code: number, message: string): RpcReply => ({ jsonrpc: "2.0", id, error: { code, message } });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function callTool(id: RpcId, params: unknown, server: McpServer): Promise<RpcReply> {
  if (!isRecord(params)) return rpcError(id, INVALID_PARAMS, "params must be an object");
  const tool = server.tools.find((t) => t.name === params.name);
  const gone = typeof params.name === "string" && Object.hasOwn(server.gone ?? {}, params.name) ? server.gone![params.name] : undefined;
  if (!tool && gone) return rpcResult(id, toolText(gone, true));
  if (!tool) return rpcError(id, INVALID_PARAMS, "unknown tool");
  const args = params.arguments ?? {};
  if (!isRecord(args)) return rpcError(id, INVALID_PARAMS, "arguments must be an object");
  try {
    return rpcResult(id, await tool.call(args));
  } catch (err) {
    // A database worker failure keeps its 503 (route-policy.ts).
    if (isDbWorkerError(err)) throw err;
    console.warn(`[${server.name}-mcp] ${tool.name} failed:`, err);
    return rpcResult(id, toolText(server.failureText, true));
  }
}

/** One message of a request: its reply, or null for a notification (or a
 *  client's own response), which is never answered and never runs a tool. */
async function handleMessage(msg: unknown, server: McpServer): Promise<RpcReply | null> {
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
        serverInfo: { name: server.name, version: "1" },
        ...(server.instructions ? { instructions: server.instructions } : {}),
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: server.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call":
      return callTool(id, params, server);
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
 * Answer one POST to an MCP route. `body` is the request's raw text; an already
 * parsed value is accepted too. A database worker failure is thrown for the
 * route walker's 503.
 */
export async function handleMcp(body: unknown, server: McpServer): Promise<Response> {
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
    const answer = await handleMessage(payload, server);
    if (!answer) return reply(202);
    return reply("error" in answer && answer.error.code === INVALID_REQUEST ? 400 : 200, answer);
  }
  if (payload.length === 0 || payload.length > MAX_BATCH) {
    return reply(400, rpcError(null, INVALID_REQUEST, `a batch holds 1 to ${MAX_BATCH} messages`));
  }
  const answers: RpcReply[] = [];
  // In order, one at a time: each item is checked and applied on its own.
  for (const msg of payload) {
    const answer = await handleMessage(msg, server);
    if (answer) answers.push(answer);
  }
  return answers.length ? reply(200, answers) : reply(202);
}
