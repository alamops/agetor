/**
 * How one launch of a pipeline step registers the `pipeline` MCP server with
 * its harness (docs/architecture/security.md, docs/architecture/pipelines.md),
 * and the launch of a project's orchestrator its own (crew-lead.md). What is
 * said of a step below holds for both, except that an orchestrator without its
 * tools asks for them in its replies (crew-lead.md#without-the-tools).
 * The exact shapes are the ones
 * `docs/plans/pipeline-subagents-v2-spike/results/VERDICTS.md` proved.
 *
 * The step token never goes in argv or a URL:
 *   - claude-code and copilot read it from a 0600 JSON file named on
 *     `--mcp-config` / `--additional-mcp-config`;
 *   - codex reads it from a variable that the launching `sh` sources from a
 *     0600 env file and deletes before it starts codex (codex-exec.ts);
 *   - fx takes it in the ACP session params, on the child's stdin
 *     (`acp-mcp.ts`), and so do Antigravity, Cursor and Rovo CLI;
 *   - OpenCode 2.x gets it over its server's API (`opencode-driver.ts`), 1.x
 *     from a 0600 settings file that `OPENCODE_CONFIG` names. A step on it
 *     delegates with the block all the same;
 *   - Gemini, and the orchestrator on OpenCode, read it from a settings file in
 *     the orchestrator's own folder (`crew/lead-config.ts`). A task works in the
 *     user's folders, where no such file can be put, so on Gemini it gets none.
 *
 * The files are `<dataDir>/pipeline-mcp.<stepTaskId>.…`, rewritten at every
 * launch and removed by `releasePipelineMcp`; boot reconciliation sweeps what a
 * core that died in between left behind. They sit in the data dir itself, not
 * in a folder of their own: agents run as the same user, and a folder that can
 * be swapped for a link between a check and a write would let one steer the
 * core's own writes and unlinks elsewhere.
 *
 * A launch gets no registration (and delegates with the block) when it could
 * break the turn: a CLI older than {@link PIPELINE_MCP_MIN_CLI_VERSION}, or a
 * codex config that already defines a server of the same name.
 */
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BROWSER_TOOLS } from "../shared/browser-tools.ts";
import { LEAD_MCP_SERVER_NAME, LEAD_TOOLS } from "../shared/crew-lead.ts";
import { PIPELINE_MCP_SERVER_NAME, PIPELINE_MCP_TOOLS } from "../shared/pipeline.ts";
import type { AgentKind } from "../shared/types.ts";
import { getApiPort } from "./api-config.ts";
import { registerLogSecret } from "./core-log.ts";
import { dataDir } from "./db-path.ts";
import { LEAD_MCP_ROUTE, PIPELINE_MCP_ROUTE } from "./route-policy.ts";

/** The oldest CLI of a kind its registration is trusted on. codex 0.166.0 is
 *  the one proven live with all three `-c` keys
 *  (`docs/plans/pipeline-subagents-v2-spike/results/VERDICTS.md`): codex
 *  ignores a key it doesn't know, and without the approval key `codex exec`
 *  denies every call. claude's `--mcp-config` HTTP entry and `--allowedTools`
 *  are 2.x flags. */
export const PIPELINE_MCP_MIN_CLI_VERSION: Partial<Record<AgentKind, string>> = {
  "claude-code": "2.0.0",
  codex: "0.166.0",
  // Tried on 1.0.129 and 0.74.1 (docs/plans/crew-stage-1-findings.md).
  copilot: "1.0.0",
  gemini: "0.74.0",
};

/**
 * Whether a codex `config.toml` already defines an MCP server with our name.
 * Codex merges `-c mcp_servers.<name>.*` INTO that table: over a stdio entry it
 * refuses to start at all ("url is not supported for stdio"), and over an HTTP
 * one our token and the user's own headers would end up in one server.
 */
export function codexConfigDefinesServer(text: string, name = PIPELINE_MCP_SERVER_NAME): boolean {
  try {
    const servers = (Bun.TOML.parse(text) as { mcp_servers?: unknown }).mcp_servers;
    return typeof servers === "object" && servers !== null && Object.hasOwn(servers, name);
  } catch {
    // Not readable by this parser: look for the table or dotted key spelled out.
    const key = `mcp_servers\\s*\\.\\s*["']?${name}["']?\\s*`;
    return new RegExp(`^\\s*(?:\\[\\s*${key}[\\].]|${key}[.=])`, "m").test(text);
  }
}

/** The variable codex reads the step token from (`bearer_token_env_var`). */
export const PIPELINE_MCP_TOKEN_ENV = "PIPELINE_MCP_TOKEN";

/** One of Agetor's own servers, as a launch registers it. */
export interface AgentMcpServer {
  name: string;
  /** Its tools, pre-approved for the launch. */
  tools: readonly string[];
  /** The variable codex reads the token from. */
  tokenEnv: string;
}

export const PIPELINE_MCP_SERVER: AgentMcpServer = {
  name: PIPELINE_MCP_SERVER_NAME,
  tools: Object.values(PIPELINE_MCP_TOOLS).map((t) => t.name),
  tokenEnv: PIPELINE_MCP_TOKEN_ENV,
};

/** What the orchestrator of a project gets instead (docs/architecture/crew-lead.md). */
export const LEAD_MCP_SERVER: AgentMcpServer = {
  name: LEAD_MCP_SERVER_NAME,
  tools: [...Object.values(LEAD_TOOLS), BROWSER_TOOLS.open, BROWSER_TOOLS.look].map((t) => t.name),
  tokenEnv: "PROJECT_MCP_TOKEN",
};

/** The status line of a launch whose registration failed: the step's prompt
 *  names the tool, so the transcript has to say it isn't there. */
export const PIPELINE_MCP_SETUP_FAILED_STATUS =
  "the pipeline tool couldn't be set up for this launch; delegate with a block instead";

/** The same for a task of a project. */
export const PROJECT_TOOLS_SETUP_FAILED_STATUS = "the tools for Git, the orchestrator and the browser couldn't be set up for this launch";

/** The core's own loopback address for one step's MCP route. Every client
 *  connects over `127.0.0.1`, whatever the core binds (api-config.ts). */
export function pipelineMcpUrl(stepTaskId: string): string {
  const route = PIPELINE_MCP_ROUTE.replace(":stepTaskId", encodeURIComponent(stepTaskId));
  return `http://127.0.0.1:${getApiPort()}${route}`;
}

/** The same for a project's orchestrator. */
export function leadMcpUrl(leadTaskId: string): string {
  const route = LEAD_MCP_ROUTE.replace(":leadTaskId", encodeURIComponent(leadTaskId));
  return `http://127.0.0.1:${getApiPort()}${route}`;
}

/** claude-code argv. Both flags take several values, so whatever follows them
 *  must be another flag or the `--` before the prompt. */
export function claudeMcpArgs(configPath: string, server = PIPELINE_MCP_SERVER): string[] {
  const tools = server.tools.map((name) => `mcp__${server.name}__${name}`);
  return ["--mcp-config", configPath, "--allowedTools", ...tools];
}

/** codex argv (before `resume`). Without the approval override `codex exec`,
 *  which cannot ask, denies the call outside full access.
 *
 *  codex reads the token from its own environment for the MCP connection, but
 *  hands its environment to every command it runs. The `shell_environment_policy`
 *  override blanks the variable in those commands only, so the step's shell
 *  tools never see the token; a dotted `set` key adds to the user's own `set`
 *  table rather than replacing it, as an `exclude` list would (checked on
 *  codex 0.166.0, the floor for this tool). */
export function codexMcpArgs(url: string, server = PIPELINE_MCP_SERVER): string[] {
  const key = `mcp_servers.${server.name}`;
  return [
    // A JSON string is a valid TOML basic string for an ASCII URL.
    "-c", `${key}.url=${JSON.stringify(url)}`,
    "-c", `${key}.bearer_token_env_var="${server.tokenEnv}"`,
    "-c", `${key}.default_tools_approval_mode="approve"`,
    "-c", `shell_environment_policy.set.${server.tokenEnv}=""`,
  ];
}

/** copilot argv. */
export function copilotMcpArgs(configPath: string, server = PIPELINE_MCP_SERVER): string[] {
  return ["--additional-mcp-config", `@${configPath}`, "--allow-tool", server.name];
}

/** The same for the orchestrator of a project, which gets only its own tools, the ones that read, and `servers`: the MCP
 *  servers of the user's own settings that it may use. Copilot can't ask here, so what is not allowed is refused. */
export function copilotLeadArgs(server: { configPath: string; server?: AgentMcpServer } | null, servers: readonly string[] = []): string[] {
  const own = server?.server ?? PIPELINE_MCP_SERVER;
  return [
    ...(server ? copilotMcpArgs(server.configPath, own) : []),
    ...(servers.length > 0 ? ["--allow-tool", ...servers] : []),
    // Whatever a server is called, and whatever the list below holds.
    "--deny-tool", "shell", "write",
    "--available-tools", ...(server ? own.tools.map((name) => `${own.name}-${name}`) : []), "view", "grep", "glob", ...servers,
  ];
}

/** The files a launch needs on disk; empty for a kind that needs none. */
export interface PipelineMcpLaunchPieces {
  /** claude-code, copilot, and a task on `opencode run`. */
  configPath?: string;
  /** codex. */
  envFile?: string;
}

/** The files one step can have. The id becomes a file name and comes from
 *  the database, which any same-user process can write. */
function registrationPaths(stepTaskId: string): { config: string; codex: string; opencode: string } {
  if (!/^[A-Za-z0-9_-]+$/.test(stepTaskId)) throw new Error("the step task id can't name a file");
  const stem = path.join(dataDir, `pipeline-mcp.${stepTaskId}`);
  return { config: `${stem}.claude.json`, codex: `${stem}.codex.env`, opencode: `${stem}.opencode.json` };
}

/** Write a new 0600 file and rename it into place, so a link planted at the
 *  target is replaced, never written through. */
export function writePrivateFile(target: string, data: string): void {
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
  server = PIPELINE_MCP_SERVER,
  /** Claude only: the tools are in the session from the start, where those of other servers have to be searched for. */
  alwaysLoad = false,
): PipelineMcpLaunchPieces {
  registerLogSecret(mcp.token);
  if (kind === "claude-code" || kind === "copilot") {
    const file = registrationPaths(mcp.stepTaskId).config;
    const headers = { Authorization: `Bearer ${mcp.token}` };
    writePrivateFile(file, JSON.stringify({ mcpServers: { [server.name]: { type: "http", url: mcp.url, headers, ...(alwaysLoad && kind === "claude-code" && { alwaysLoad }) } } }));
    return { configPath: file };
  }
  if (kind === "codex") {
    const file = registrationPaths(mcp.stepTaskId).codex;
    const quoted = `'${mcp.token.replace(/'/g, "'\\''")}'`;
    writePrivateFile(file, `export ${server.tokenEnv}=${quoted}\n`);
    return { envFile: file };
  }
  return {};
}

/** The settings file of a task on `opencode run` (OpenCode 1.x), named in `OPENCODE_CONFIG`. */
export function opencodeRunRegistration(mcp: { url: string; token: string; stepTaskId: string }, server: AgentMcpServer): PipelineMcpLaunchPieces {
  registerLogSecret(mcp.token);
  const file = registrationPaths(mcp.stepTaskId).opencode;
  const remote = { type: "remote", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, oauth: false };
  writePrivateFile(file, JSON.stringify({ mcp: { [server.name]: remote } }));
  return { configPath: file };
}

/**
 * Remove a step's token files. Never throws, and does its work before it
 * returns, so a release that is not awaited can't delete the files of a launch
 * made after it.
 */
export async function releasePipelineMcp(stepTaskId: string): Promise<void> {
  try {
    for (const file of Object.values(registrationPaths(stepTaskId))) rmSync(file, { force: true });
  } catch (err) {
    console.warn(`[pipeline-mcp] could not remove the token files of step ${stepTaskId}:`, err);
  }
}

/**
 * Boot's sweep of token files nothing will release: a core that died between a
 * launch and its settle leaves them behind. A step with a live run keeps its
 * own (`claude` was started with the path). Never throws.
 */
export async function sweepPipelineMcpFiles(isLive: (stepTaskId: string) => Promise<boolean>): Promise<void> {
  try {
    for (const name of readdirSync(dataDir)) {
      // The token key (`pipeline-mcp.key`) has no such suffix and is kept.
      const match = /^pipeline-mcp\.([A-Za-z0-9_-]+)\.(?:claude\.json|codex\.env|opencode\.json)(?:\.[0-9a-f]+\.tmp)?$/.exec(name);
      if (!match || await isLive(match[1]!)) continue;
      rmSync(path.join(dataDir, name), { force: true });
    }
  } catch (err) {
    console.warn("[pipeline-mcp] could not sweep old token files:", err);
  }
}
