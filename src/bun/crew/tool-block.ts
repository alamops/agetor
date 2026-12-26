/**
 * The tools of an orchestrator whose harness did not load them
 * (docs/architecture/crew-lead.md#without-the-tools): it writes its calls in a
 * marked block at the end of a reply, and gets what they answered as news.
 */
import { LEAD_TOOLS, parseToolBlock, TOOL_BLOCK_TAG } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { crews, op, runs } from "../db-async.ts";
import { isTaskRunLive } from "../orchestrator.ts";
import { withLeadLock } from "./keyed-lock.ts";
import { leadTools } from "./lead-tools.ts";
import { leadHasNoTools } from "./tool-contact.ts";

/** Unreadable blocks in a row that are answered. An agent that can't write one would go on forever. */
const MAX_UNREADABLE = 3;
const unreadable = new Map<string, number>();

export const toolManual = async (lead: Task): Promise<string> =>
  [
    "Your harness did not load your tools, so ask for them in your replies. End a reply with a block like this one, and nothing after it:",
    `<${TOOL_BLOCK_TAG}>\n[{"tool": "${LEAD_TOOLS.listTasks.name}", "arguments": {}}]\n</${TOOL_BLOCK_TAG}>`,
    "It is a JSON list with every call you need now. The answers come as the next message, so end your turn there. "
      + "Write no block when you need no tool. These are the tools:",
    ...(await leadTools(lead)).map((t) => `${t.name}: ${t.description}\nArguments, as a JSON schema: ${JSON.stringify(t.inputSchema)}`),
  ].join("\n\n");

/** What the last reply of an orchestrator asked for, and whether its harness has the tools. True when there is news for it. */
export function readReply(lead: Task): Promise<boolean> {
  return withLeadLock(lead.crewLeadOf!, async () => {
    if (await isTaskRunLive(lead.id)) return false;
    const run = await runs.latestForTask(lead.id);
    if (run?.status !== "succeeded") return false;
    const about = { crewId: lead.crewLeadOf!, taskId: null };
    const reply = (await runs.mainTextEvents(run.id)).findLast((e) => e.stream === "assistant" && e.data.trim())?.data ?? "";
    const block = parseToolBlock(reply);
    if (!block?.calls?.length && (block?.calls || leadHasNoTools(lead.id))) {
      // Once for each session: that one knows it from then on.
      const session = (await runs.newestSessionId(lead.id)) ?? run.id;
      return (await op("crew.saveNews", [[{ ...about, key: `no-tools:${lead.id}:${session}`, kind: "no-tools", payload: {} }]])).length > 0;
    }
    if (!block) return false;
    const key = `tool-answers:${run.id}`;
    if (await crews.hasNews(key)) return false;
    let answers: { tool: string; text: string; failed: boolean }[] | null = null;
    if (block.calls) {
      unreadable.delete(lead.id);
      const tools = await leadTools(lead);
      answers = [];
      for (const call of block.calls) {
        const tool = tools.find((t) => t.name === call.tool);
        const answer = await tool?.call(call.arguments).catch((err: unknown) => {
          console.warn(`[agetor] ${call.tool} of the orchestrator ${lead.id} failed:`, err);
          return null;
        });
        answers.push({
          tool: call.tool,
          text: answer?.content.map((c) => (c.type === "text" ? c.text : "(a picture)")).join("\n") ?? (tool ? "the request could not be completed; try again" : "there is no such tool"),
          failed: answer?.isError ?? true,
        });
      }
    } else {
      const times = (unreadable.get(lead.id) ?? 0) + 1;
      unreadable.set(lead.id, times);
      if (times > MAX_UNREADABLE) return false;
    }
    return (await op("crew.saveNews", [[{ ...about, key, kind: "tool-answers", payload: { answers } }]])).length > 0;
  });
}
