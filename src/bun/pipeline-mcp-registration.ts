/**
 * How one launch of a pipeline step registers the `pipeline` MCP server with
 * its harness (docs/architecture/security.md, docs/architecture/pipelines.md).
 * The exact shapes are the ones
 * `docs/plans/pipeline-subagents-v2-spike/results/VERDICTS.md` proved.
 *
 * The step token never goes in argv, a URL or `tmux -e`:
 *   - claude-code reads it from a 0600 JSON file named on `--mcp-config`;
 *   - codex reads it from a variable that the launching `sh` sources from a
 *     0600 env file and deletes before it starts codex (codex-tmux.ts);
 *   - fx takes it in the ACP session params, on the child's stdin.
 *
 * The files live in `<dataDir>/pipeline-mcp/`, are rewritten at every launch and
 * removed by `releasePipelineMcp`.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PIPELINE_MCP_SERVER_NAME, PIPELINE_MCP_TOOLS } from "../shared/pipeline.ts";
import type { AgentKind } from "../shared/types.ts";
import { getApiPort } from "./api-config.ts";
import { registerLogSecret } from "./core-log.ts";
import { dataDir } from "./db-path.ts";
import { isPlainDirBelow } from "./no-follow.ts";
import { PIPELINE_MCP_ROUTE } from "./route-policy.ts";

/** The variable codex reads the step token from (`bearer_token_env_var`). */
export const PIPELINE_MCP_TOKEN_ENV = "PIPELINE_MCP_TOKEN";

/** The status line of a launch whose registration failed: the step's prompt
 *  names the tool, so the transcript has to say it isn't there. */
export const PIPELINE_MCP_SETUP_FAILED_STATUS =
  "the pipeline tool couldn't be set up for this launch; delegate with a block instead";

/** The core's own loopback address for one step's MCP route. Every client
 *  connects over `127.0.0.1`, whatever the core binds (api-config.ts). */
export function pipelineMcpUrl(stepTaskId: string): string {
  const route = PIPELINE_MCP_ROUTE.replace(":stepTaskId", encodeURIComponent(stepTaskId));
  return `http://127.0.0.1:${getApiPort()}${route}`;
}

/** claude-code argv. Both flags take several values, so whatever follows them
 *  must be another flag or the `--` before the prompt. */
export function claudeMcpArgs(configPath: string): string[] {
  const tools = Object.values(PIPELINE_MCP_TOOLS).map((t) => `mcp__${PIPELINE_MCP_SERVER_NAME}__${t.name}`);
  return ["--mcp-config", configPath, "--allowedTools", ...tools];
}

/** codex argv (before `resume`). Without the approval override `codex exec`,
 *  which cannot ask, denies the call outside full access. */
export function codexMcpArgs(url: string): string[] {
  const key = `mcp_servers.${PIPELINE_MCP_SERVER_NAME}`;
  return [
    // A JSON string is a valid TOML basic string for an ASCII URL.
    "-c", `${key}.url=${JSON.stringify(url)}`,
    "-c", `${key}.bearer_token_env_var="${PIPELINE_MCP_TOKEN_ENV}"`,
    "-c", `${key}.default_tools_approval_mode="approve"`,
  ];
}

/** The HTTP `mcpServers` entry of an ACP session request. */
export interface AcpMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export function acpMcpServer(url: string, token: string): AcpMcpServerHttp {
  return { type: "http", name: PIPELINE_MCP_SERVER_NAME, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };
}

/** The files a launch needs on disk; empty for a kind that needs none. */
export interface PipelineMcpLaunchPieces {
  claudeConfigPath?: string;
  envFile?: string;
}

function registrationDir(): string {
  return path.join(dataDir, "pipeline-mcp");
}

/** The two files one step can have. The id becomes a file name and comes from
 *  the database, which any same-user process can write. */
function registrationPaths(stepTaskId: string): { claude: string; codex: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(stepTaskId)) throw new Error("the step task id can't name a file");
  const dir = registrationDir();
  return { claude: path.join(dir, `${stepTaskId}.claude.json`), codex: path.join(dir, `${stepTaskId}.codex.env`) };
}

/** Write a new 0600 file and rename it into place, so a link planted at the
 *  target is replaced, never written through. */
function writePrivateFile(target: string, data: string): void {
  const dir = registrationDir();
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a plain directory`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Prepare one launch of `stepTaskId` on a harness of `kind`: register the token
 * for log redaction and write the file that kind reads it from. Throws when the
 * file can't be written safely.
 */
export function pipelineMcpRegistration(
  kind: AgentKind,
  mcp: { url: string; token: string; stepTaskId: string },
): PipelineMcpLaunchPieces {
  registerLogSecret(mcp.token);
  if (kind === "claude-code") {
    const file = registrationPaths(mcp.stepTaskId).claude;
    const headers = { Authorization: `Bearer ${mcp.token}` };
    writePrivateFile(file, JSON.stringify({ mcpServers: { [PIPELINE_MCP_SERVER_NAME]: { type: "http", url: mcp.url, headers } } }));
    return { claudeConfigPath: file };
  }
  if (kind === "codex") {
    const file = registrationPaths(mcp.stepTaskId).codex;
    const quoted = `'${mcp.token.replace(/'/g, "'\\''")}'`;
    writePrivateFile(file, `export ${PIPELINE_MCP_TOKEN_ENV}=${quoted}\n`);
    return { envFile: file };
  }
  return {};
}

/**
 * Remove a step's token files. Never throws, and does its work before it
 * returns, so a release that is not awaited can't delete the files of a launch
 * made after it.
 */
export async function releasePipelineMcp(stepTaskId: string): Promise<void> {
  const dir = registrationDir();
  // A linked directory is left alone: unlinking through it would delete elsewhere.
  if (!isPlainDirBelow(dataDir, dir)) return;
  try {
    for (const file of Object.values(registrationPaths(stepTaskId))) rmSync(file, { force: true });
  } catch (err) {
    console.warn(`[pipeline-mcp] could not remove the token files of step ${stepTaskId}:`, err);
  }
}
