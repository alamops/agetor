/**
 * Which of Agetor's own tools the agent of a task gets
 * (docs/architecture/crew-lead.md#acting-in-git): those of a pipeline step that
 * delegates, in a project the ones for its Git hosts and the one that writes
 * to its orchestrator and those for its MCP servers
 * (docs/architecture/connections.md), and the browser
 * (docs/architecture/browser.md#agents) with the devices. The launch registers them and the MCP
 * route offers them by the same answer.
 */
import { browserToolNames } from "../../shared/browser-tools.ts";
import { SERVICE_TOOLS } from "../../shared/connections.ts";
import { type Crew, EARLIER_TASKS_ID } from "../../shared/crew.ts";
import { deviceToolNames } from "../../shared/device-tools.ts";
import { GIT_GRANTS } from "../../shared/crew-git.ts";
import { GIT_TOOLS, LEAD_MCP_SERVER_NAME, REACH_LEAD_TOOL } from "../../shared/crew-lead.ts";
import { delegationChannelFor, PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { AgentKind, Task } from "../../shared/types.ts";
import { agentsMayBrowse, agentsMayUseDevices } from "../browser/agent-access.ts";
import { usesServices } from "../connections/agent-tools.ts";
import { crews, harnesses, tasks } from "../db-async.ts";
import { type AgentMcpServer, PIPELINE_MCP_SERVER, PIPELINE_MCP_TOKEN_ENV } from "../pipeline-mcp-registration.ts";
import { hasEar } from "./reach-lead.ts";

export interface TaskServer {
  server: AgentMcpServer;
  /** It is a pipeline step with Agents to ask for help. */
  delegates: boolean;
  /** Its project, and the task the user sees: for a step the one of its pipeline. */
  git: { crew: Crew; who: Task } | null;
  /** The project whose orchestrator it can write to. */
  reaches: Crew | null;
  /** The project whose MCP servers it can use. */
  services: Crew | null;
  browser: boolean;
  devices: boolean;
  /** The task the user sees. */
  who: Task;
}

/** The harnesses a launch can tell of a server for the tools of a task. */
const TAKES_SERVER: ReadonlySet<AgentKind> = new Set(["claude-code", "codex", "copilot", "fx", "antigravity", "cursor", "rovo", "opencode"]);

/** Null: none. An orchestrator has its own. A launch says which harness it is on. */
export async function taskServerOf(task: Task | null, launched?: AgentKind): Promise<TaskServer | null> {
  if (!task || task.crewLeadOf) return null;
  const kind = launched ?? (await harnesses.get(task.agent))?.kind;
  if (!kind || !TAKES_SERVER.has(kind)) return null;
  const parent = task.pipelineParentId ? await tasks.get(task.pipelineParentId) : null;
  const snapshot = parent?.pipelineRun?.snapshot;
  const step = snapshot?.graph.steps.find((s) => s.id === task.pipelineStepId);
  const helper = !!task.helperOfTaskId;
  // The prompt of a step on one of the other harnesses asks for a block instead.
  const delegates = !helper && delegationChannelFor(kind) === "mcp" && (step?.subagents.profileIds.some((id) => snapshot?.profiles[id]) ?? false);
  const who = parent ?? task;
  const crew = who.crewId && !helper ? await crews.get(who.crewId) : null;
  // In Earlier tasks an agent starts as it did in 1.x, unless the orchestrator made its task.
  const asBefore = who.crewId === EARLIER_TASKS_ID && !who.crewReason;
  const git = crew && !asBefore && GIT_GRANTS.some((g) => crew.git[g] !== "off") ? { crew, who } : null;
  const reaches = crew && !asBefore && (await hasEar(crew)) ? crew : null;
  // In Earlier tasks too: nothing is connected to a project unless the user did it there.
  const services = crew && usesServices(crew) ? crew : null;
  // A helper goes by the step that asked for it.
  const asking = helper ? (await tasks.get(task.helperOfTaskId!))?.pipelineStepId : task.pipelineStepId;
  const off = task.agentProfile?.browserOff || snapshot?.graph.steps.find((s) => s.id === asking)?.browserOff;
  const [browser, devices] = off ? [false, false] : await Promise.all([agentsMayBrowse(), agentsMayUseDevices()]);
  if (!delegates && !git && !reaches && !services && !browser && !devices) return null;
  return {
    delegates,
    git,
    reaches,
    services,
    browser,
    devices,
    who,
    server: {
      // A step's prompt names the server it delegates with.
      name: delegates ? PIPELINE_MCP_SERVER_NAME : LEAD_MCP_SERVER_NAME,
      tools: [...(delegates ? PIPELINE_MCP_SERVER.tools : []), ...(git ? Object.values(GIT_TOOLS).map((t) => t.name) : []), ...(reaches ? [REACH_LEAD_TOOL.name] : []), ...(services ? Object.values(SERVICE_TOOLS).map((t) => t.name) : []), ...(browser ? browserToolNames(parent !== null) : []), ...(devices ? deviceToolNames(parent !== null) : [])],
      tokenEnv: PIPELINE_MCP_TOKEN_ENV,
    },
  };
}
