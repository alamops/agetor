/** The tools of a project for the agents of its tasks (`task-server.ts` says who gets them). */
import type { Crew } from "../../shared/crew.ts";
import { GIT_TOOLS } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { type McpTool, toolText, type ToolAnswer } from "../agent-mcp.ts";
import { crews, tasks } from "../db-async.ts";
import { GIT_ACT_ARGS, gitAct } from "./git-act.ts";
import { READ_GIT_ARGS, readGit } from "./git-read.ts";
import { taskServerOf } from "./task-server.ts";

/** What the MCP route of a task offers its agent. */
export async function taskTools(taskId: string): Promise<{ delegates: boolean; tools: McpTool[] }> {
  const speaker = await tasks.get(taskId);
  const has = await taskServerOf(speaker);
  if (!speaker || !has?.git) return { delegates: has?.delegates ?? false, tools: [] };
  const { crew: { id: crewId }, who: { id: whoId } } = has.git;
  /** Read again for every call: the user can change the project meanwhile. */
  const inProject = (run: (args: Record<string, unknown>, at: { crew: Crew; who: Task }) => Promise<ToolAnswer>) => async (args: Record<string, unknown>) => {
    const [crew, who] = [await crews.get(crewId), await tasks.get(whoId)];
    return crew && who?.crewId === crewId ? run(args, { crew, who }) : toolText("this task is no longer in the project", true);
  };
  return {
    delegates: has.delegates,
    tools: [
      { ...GIT_TOOLS.read, inputSchema: READ_GIT_ARGS, call: inProject((args, { crew, who }) => readGit(args, crew, who)) },
      { ...GIT_TOOLS.act, inputSchema: GIT_ACT_ARGS, call: inProject((args, { crew, who }) => gitAct(args, crew, { who, speaker })) },
    ],
  };
}
