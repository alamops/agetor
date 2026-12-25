/**
 * Which of Agetor's own tools the agent of a task gets
 * (docs/architecture/crew-lead.md#acting-in-git): those of a pipeline step that
 * delegates, and in a project the ones for its Git hosts. The launch registers
 * them and the MCP route offers them by the same answer.
 */
import type { Crew } from "../../shared/crew.ts";
import { GIT_GRANTS } from "../../shared/crew-git.ts";
import { GIT_TOOLS, LEAD_MCP_SERVER_NAME } from "../../shared/crew-lead.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { Task } from "../../shared/types.ts";
import { crews, tasks } from "../db-async.ts";
import { type AgentMcpServer, PIPELINE_MCP_SERVER, PIPELINE_MCP_TOKEN_ENV } from "../pipeline-mcp-registration.ts";

export interface TaskServer {
  server: AgentMcpServer;
  /** It is a pipeline step with Agents to ask for help. */
  delegates: boolean;
  /** Its project, and the task the user sees: for a step the one of its pipeline. */
  git: { crew: Crew; who: Task } | null;
}

/** Null: none. A helper has none, and an orchestrator its own. */
export async function taskServerOf(task: Task | null): Promise<TaskServer | null> {
  if (!task || task.crewLeadOf || task.helperOfTaskId) return null;
  const parent = task.pipelineParentId ? await tasks.get(task.pipelineParentId) : null;
  const snapshot = parent?.pipelineRun?.snapshot;
  const step = snapshot?.graph.steps.find((s) => s.id === task.pipelineStepId);
  const delegates = step?.subagents.profileIds.some((id) => snapshot?.profiles[id]) ?? false;
  const who = parent ?? task;
  const crew = who.crewId ? await crews.get(who.crewId) : null;
  const git = crew && GIT_GRANTS.some((g) => crew.git[g] !== "off") ? { crew, who } : null;
  if (!delegates && !git) return null;
  return {
    delegates,
    git,
    server: {
      // A step's prompt names the server it delegates with.
      name: delegates ? PIPELINE_MCP_SERVER_NAME : LEAD_MCP_SERVER_NAME,
      tools: [...(delegates ? PIPELINE_MCP_SERVER.tools : []), ...(git ? Object.values(GIT_TOOLS).map((t) => t.name) : [])],
      tokenEnv: PIPELINE_MCP_TOKEN_ENV,
    },
  };
}
