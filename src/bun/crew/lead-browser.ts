/**
 * The browser for the orchestrator of a project
 * (docs/architecture/crew-lead.md#looking-at-pages): it opens pages and looks
 * at them. Trying something out on one is work for a task.
 */
import type { Crew } from "../../shared/crew.ts";
import type { Task } from "../../shared/types.ts";
import type { McpTool } from "../agent-mcp.ts";
import { agentsMayBrowse } from "../browser/agent-access.ts";
import type { BrowserAgent } from "../browser/agent-common.ts";
import { browserTools } from "../browser/agent-tools.ts";
import { crews, op } from "../db-async.ts";
import { digestOf, noteOutside, OUTSIDE_WAITS } from "./autonomy.ts";

/** One site is one text from outside, whatever its pages say today: the user is asked about it once. */
const siteText = (url: string): string => `site ${new URL(url).host}`;

/**
 * Why it can't open a page of the internet now. An address can carry away
 * what it knows, so it doesn't pick one while it may be following a text the
 * user has not trusted.
 */
async function heldFrom(url: string, crew: Crew): Promise<string | null> {
  if (crew.outside.length === 0 || (await op("crew.trustedText", [crew.id, digestOf(siteText(url))]))) return null;
  return "text from outside waits for the user's trust. Until then you can open pages on this computer and sites the user trusts";
}

/** What an orchestrator reads on the internet counts as text from outside. */
export const outsideOf = (crewId: string): BrowserAgent["outside"] => ({
  held: async (url) => {
    const crew = await crews.get(crewId);
    return crew ? heldFrom(url, crew) : "this project no longer exists";
  },
  read: async (url) => ((await noteOutside(crewId, [{ label: `Pages of ${new URL(url).host}`, url, taskId: null, text: siteText(url) }])) ? OUTSIDE_WAITS : null),
});

export async function leadBrowserTools(lead: Task): Promise<McpTool[]> {
  if (!(await agentsMayBrowse())) return [];
  const crewId = lead.crewLeadOf!;
  return browserTools({ speaker: lead, who: lead, owner: { kind: "crew", id: crewId }, looksOnly: true, outside: outsideOf(crewId) });
}
