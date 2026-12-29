/**
 * The MCP side of a pipeline step's delegation: the tools behind
 * `POST /mcp/pipeline/:stepTaskId` (docs/architecture/pipelines.md), where the
 * tasks of a project also find its Git tools (`crew/task-tools.ts`), and the
 * tokens of both of Agetor's MCP routes (docs/architecture/security.md).
 *
 * A token is derived, not stored: `hex(HMAC-SHA256(key, scope + "\0" +
 * taskId))`, with 32 random bytes in `<dataDir>/pipeline-mcp.key`. So a live
 * agent session keeps a valid token across a core restart, a token is good for
 * one task and one route only, and deleting the key file invalidates every
 * token. Any program running as the user can read the key; the CLI token it can
 * also read already reaches more.
 *
 * The transport is `agent-mcp.ts`. The step a call acts on is always
 * `ctx.stepTaskId`, the id the token was verified for, never a value from the
 * request body.
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, fstatSync, linkSync, readSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { LEAD_MCP_SERVER_NAME, NOBODY_READS, REACH_LEAD_TOOL } from "../shared/crew-lead.ts";
import {
  DELEGATION_LIMITS,
  PIPELINE_MCP_SERVER_NAME,
  PIPELINE_MCP_TOOLS,
  composeHelperStatusText,
  parseDelegationRequests,
} from "../shared/pipeline.ts";
import type { DelegationHelper, DelegationRequest } from "../shared/types.ts";
import { registerLogSecret } from "./core-log.ts";
import { dataDir } from "./db-path.ts";
import { openReadNoFollow } from "./no-follow.ts";
import { handleMcp, toolText, type McpServer, type McpTool } from "./agent-mcp.ts";
import { tokenMatches } from "./route-policy.ts";

// ── the tokens ──────────────────────────────────────────────────────────

const KEY_FILE = "pipeline-mcp.key";
const KEY_BYTES = 32;

type StoredKey = { kind: "ok"; key: Buffer } | { kind: "missing" } | { kind: "unusable" };

/** Whether a key file of this mode may be used: nothing readable by others, except on Windows, which reports 0666 for
 *  every file, where the check can only fail. `onPlatform` is a test seam. */
export function keyFileModeOk(mode: number, onPlatform: NodeJS.Platform = process.platform): boolean {
  return onPlatform === "win32" || (mode & 0o077) === 0;
}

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
    if (st.size !== KEY_BYTES || !keyFileModeOk(st.mode)) return { kind: "unusable" };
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

/** What a token is for: a pipeline step's agent, or a project's orchestrator.
 *  It is part of the HMAC, so neither opens the other's route. */
type TokenScope = "pipeline-step" | "crew-lead";

function deriveToken(key: Buffer, scope: TokenScope, taskId: string): string {
  return createHmac("sha256", key).update(`${scope}\0${taskId}`).digest("hex");
}

function mintToken(scope: TokenScope, taskId: string): string {
  const token = deriveToken(loadKey(), scope, taskId);
  registerLogSecret(token);
  return token;
}

let keyFailureLogged = false;

/**
 * True when `presented` is the token of `taskId`; false on any doubt, an
 * unusable key file included. Only a token that verified is registered for log
 * redaction (a live session keeps its token across a restart): registering
 * every derivation would let unauthenticated requests grow that set.
 */
function verifyToken(scope: TokenScope, taskId: string, presented: string): boolean {
  let expected: string;
  try {
    expected = deriveToken(loadKey(), scope, taskId);
  } catch (err) {
    if (!keyFailureLogged) {
      keyFailureLogged = true;
      console.warn("[pipeline-mcp] agents' tokens are refused, the key file is unusable:", err);
    }
    return false;
  }
  if (!tokenMatches(presented, Buffer.from(expected))) return false;
  registerLogSecret(expected);
  return true;
}

/** Mint the token of one step, for its launch. Throws when the key file is
 *  refused or can't be created. */
export const stepTokenFor = (stepTaskId: string): string => mintToken("pipeline-step", stepTaskId);
export const verifyStepToken = (stepTaskId: string, presented: string): boolean => verifyToken("pipeline-step", stepTaskId, presented);

/** The same for the orchestrator of a project, by its task's id. */
export const leadTokenFor = (leadTaskId: string): string => mintToken("crew-lead", leadTaskId);
export const verifyLeadToken = (leadTaskId: string, presented: string): boolean => verifyToken("crew-lead", leadTaskId, presented);

// ── the tools ───────────────────────────────────────────────────────────────

/** What the handler needs from the pipeline runner. Both are scoped to the one
 *  step named by `stepTaskId`. */
export interface PipelineMcpDeps {
  requestDelegation(stepTaskId: string, requests: DelegationRequest[], source: "mcp" | "block"):
    Promise<{ ok: true; round: number; accepted: { helperId: string; persona: string }[]; rejected: { persona: string; reason: string }[] } | { ok: false; error: string }>;
  helperStatus(stepTaskId: string, helperIds?: string[]): Promise<DelegationHelper[] | { error: string }>;
  /** What the agent of a task gets: whether it may delegate, and the tools of its project (`crew/task-tools.ts`). */
  toolsOf(taskId: string): Promise<{ delegates: boolean; instructions?: string; tools: McpTool[] }>;
}

/** The tools as `tools/list` returns them. The limits in the schema are the
 *  ones `parseDelegationRequests` enforces; like it, both tools ignore keys
 *  they don't know. */
const INPUT_SCHEMAS = {
  delegate: {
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
  helperStatus: {
    type: "object",
    properties: {
      helperIds: { type: "array", items: { type: "string" }, description: "Only these helpers. Omit for all." },
    },
  },
} as const;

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
  return toolText(composeHelperStatusText(helpers), false);
}

/**
 * Answer one POST to a step's MCP route. The route has already verified the
 * step token for `ctx.stepTaskId`.
 */
export async function handlePipelineMcp(body: unknown, ctx: { stepTaskId: string }, deps: PipelineMcpDeps): Promise<Response> {
  const { delegates, instructions, tools } = await deps.toolsOf(ctx.stepTaskId);
  const server: McpServer = {
    name: delegates ? PIPELINE_MCP_SERVER_NAME : LEAD_MCP_SERVER_NAME,
    instructions,
    tools: [
      ...(delegates
        ? [
            { ...PIPELINE_MCP_TOOLS.delegate, inputSchema: INPUT_SCHEMAS.delegate, call: (args: Record<string, unknown>) => callDelegate(args, ctx.stepTaskId, deps) },
            { ...PIPELINE_MCP_TOOLS.helperStatus, inputSchema: INPUT_SCHEMAS.helperStatus, call: (args: Record<string, unknown>) => callHelperStatus(args, ctx.stepTaskId, deps) },
          ]
        : []),
      ...tools,
    ],
    gone: { [REACH_LEAD_TOOL.name]: NOBODY_READS },
    // The outcome is unknown: helpers may have started before the failure.
    failureText: `the request could not be completed; ${delegates ? "check helper_status" : "look whether it was done"} before asking again`,
  };
  return handleMcp(body, server);
}
