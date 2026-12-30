/** The tools for the agent of a task (`task-server.ts` says who gets which). */
import { SERVICE_TOOLS } from "../../shared/connections.ts";
import type { Crew } from "../../shared/crew.ts";
import { GIT_TOOLS, REACH_LEAD_TOOL } from "../../shared/crew-lead.ts";
import { DEVICE_INSTRUCTIONS } from "../../shared/device-tools.ts";
import type { Task } from "../../shared/types.ts";
import { type McpTool, toolText, type ToolAnswer } from "../agent-mcp.ts";
import { browserTools } from "../browser/agent-tools.ts";
import { suitesOf } from "../browser/test-run.ts";
import { FIND_ARGS, findServiceTools, serviceNames, USE_ARGS, useServiceTool } from "../connections/agent-tools.ts";
import { deviceTools } from "../devices/agent-tools.ts";
import { crews, tasks } from "../db-async.ts";
import { GIT_ACT_ARGS, gitAct } from "./git-act.ts";
import { READ_GIT_ARGS, readGit } from "./git-read.ts";
import { REACH_LEAD_ARGS, reachLead } from "./reach-lead.ts";
import { taskServerOf } from "./task-server.ts";

/** What the MCP route of a task offers its agent. */
export async function taskTools(taskId: string): Promise<{ delegates: boolean; instructions?: string; tools: McpTool[] }> {
  const speaker = await tasks.get(taskId);
  const has = await taskServerOf(speaker);
  if (!speaker || !has) return { delegates: false, tools: [] };
  const whoId = has.who.id;
  const agent = { speaker, who: has.who, owner: { kind: "task" as const, id: whoId } };
  const crewId = (has.git?.crew ?? has.reaches ?? has.services)?.id;
  /** Read again for every call: the user can change the project meanwhile. */
  const inProject = (run: (args: Record<string, unknown>, at: { crew: Crew; who: Task }) => Promise<ToolAnswer>) => async (args: Record<string, unknown>) => {
    const [crew, who] = [await crews.get(crewId!), await tasks.get(whoId)];
    return crew && who && who.crewId === crewId ? run(args, { crew, who }) : toolText("this task is no longer in the project", true);
  };
  const instructions = [
    ...(has.services ? [`The user connected these services to this project: ${(await serviceNames(has.services)).join(", ")}. \`${SERVICE_TOOLS.find.name}\` shows what they can do.`] : []),
    ...(has.devices ? [DEVICE_INSTRUCTIONS] : []),
  ].join("\n\n");
  return {
    delegates: has.delegates,
    ...(instructions && { instructions }),
    tools: [
      ...(has.git
        ? [
            { ...GIT_TOOLS.read, inputSchema: READ_GIT_ARGS, call: inProject((args, { crew, who }) => readGit(args, crew, who)) },
            { ...GIT_TOOLS.act, inputSchema: GIT_ACT_ARGS, call: inProject((args, { crew, who }) => gitAct(args, crew, { who, speaker })) },
          ]
        : []),
      ...(has.reaches ? [{ ...REACH_LEAD_TOOL, inputSchema: REACH_LEAD_ARGS, call: inProject((args, { crew, who }) => reachLead(args, crew, { who, speaker })) }] : []),
      ...(has.services
        ? [
            { ...SERVICE_TOOLS.find, inputSchema: FIND_ARGS, call: inProject((args, { crew }) => findServiceTools(args, crew)) },
            { ...SERVICE_TOOLS.use, inputSchema: USE_ARGS, call: inProject((args, { crew, who }) => useServiceTool(args, crew, { who, speaker })) },
          ]
        : []),
      ...(has.browser ? browserTools({ ...agent, tests: (await suitesOf(speaker)).length > 0 }) : []),
      ...(has.devices ? deviceTools(agent) : []),
    ],
  };
}
