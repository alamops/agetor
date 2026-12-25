// What an agent can do in the browser of the app (docs/architecture/browser.md#agents):
// the names of its tools, and what it did there as the conversation shows it.
// Free of imports from either side.

/** The words for the agent. Their arguments are in `src/bun/browser/agent-tools.ts`. */
export const BROWSER_TOOLS = {
  open: {
    name: "browser_open",
    description:
      "Open a web page in a real browser: the app you are building on localhost, a preview, or a site. Answers with what is on the page. "
      + "Use it to check your own work before you say it is done. The user can watch, in the browser beside this conversation.",
  },
  look: {
    name: "browser_look",
    description:
      "Look at an open page: its text and controls, a picture of it, or the errors and failed requests since it was loaded. "
      + "Pictures can be taken as on a phone, a tablet and a desktop, in light and dark, and stay with the task for the user.",
  },
  act: {
    name: "browser_act",
    description:
      "Do things on an open page like a person would: click, type, press keys, choose from lists, scroll, drag, pick files, answer the page's questions, wait. "
      + "Takes several steps, done in order until one fails. Answers with what the page shows afterwards.",
  },
} as const;

export const BROWSER_TOOL_NAMES: readonly string[] = Object.values(BROWSER_TOOLS).map((t) => t.name);

/** The preference that takes the browser from all agents: `off`. */
export const AGENT_BROWSER_PREF = "agentBrowser";

/** Pictures an agent took, as the conversation shows them. */
export interface BrowserShots {
  /** What they show, in the agent's words. */
  label: string;
  /** The page's address. */
  url: string;
  shots: BrowserShot[];
}

export interface BrowserShot {
  path: string;
  /** Such as "Phone, dark". Empty for the page as it is. */
  as: string;
  width: number;
  height: number;
}

const PREFIX = "browser-shots: ";
export const browserShotsStatus = (shots: BrowserShots): string => `${PREFIX}${JSON.stringify(shots)}`;

export function parseBrowserShots(line: string): BrowserShots | null {
  if (!line.startsWith(PREFIX)) return null;
  try {
    const v = JSON.parse(line.slice(PREFIX.length)) as BrowserShots;
    return typeof v.label === "string" && typeof v.url === "string" && Array.isArray(v.shots) && v.shots.every((s) => typeof s.path === "string") ? v : null;
  } catch {
    return null;
  }
}

/** The same in words. */
export const browserShotsText = ({ label, shots }: BrowserShots): string => `${shots.length === 1 ? "Took a picture" : `Took ${shots.length} pictures`}: ${label}`;
