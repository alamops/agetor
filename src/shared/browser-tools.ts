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
      + "With tab: user it is the page the user has open, as when you have none of your own: they are asked first when it is in a browser profile of theirs. "
      + "Pictures can be taken as on a phone, a tablet and a desktop, in light and dark, and stay with the task for the user.",
  },
  act: {
    name: "browser_act",
    description:
      "Do things on an open page like a person would: click, type, press keys, choose from lists, scroll, drag, pick files, answer the page's questions, wait. "
      + "Takes several steps, done in order until one fails. Answers with what the page shows afterwards.",
  },
  record: {
    name: "browser_record",
    description:
      "Make a video of an open page for the user: start it, do things on the page with your other browser tools, and stop it. "
      + "The time you think in between is left out. Use it when the user asks for one, or when something moves or takes several steps and pictures don't show it.",
  },
  comment: {
    name: "browser_comment",
    description:
      "Pin a comment on a part of an open page, for the agent that works on it next. Use it when you review what another agent built: "
      + "one comment for each thing to change, on the element it is about. That agent gets your words, the element, its place in the page and a picture, and the user sees the comment on the page.",
  },
  test: {
    name: "browser_test",
    description:
      "Run the end-to-end tests this project has with e2e, in a browser the user can watch: all of them, some, or those that failed last. "
      + "Answers with what failed, at which step, and a picture and a video of it. The user sees the results on the task. Use this rather than running e2e in your shell.",
  },
} as const;

/** `comment` is only for the steps of a pipeline and their helpers: nobody else has an agent that works on it next. */
export const browserToolNames = (inPipeline: boolean): string[] => Object.values(BROWSER_TOOLS).filter((t) => inPipeline || t !== BROWSER_TOOLS.comment).map((t) => t.name);

/** The preference that takes the browser from all agents: `off`. */
export const AGENT_BROWSER_PREF = "agentBrowser";

/** Pictures an agent took, or a video it made, as the conversation shows them. */
export interface BrowserShots {
  /** What they show, in the agent's words. */
  label: string;
  /** The page's address. */
  url: string;
  shots: BrowserShot[];
  /** What it says about that place, for one it commented on. */
  comment?: string;
  /** They are of tests that failed, and the label says what came of the run. */
  tests?: true;
}

export interface BrowserShot {
  path: string;
  /** Such as "Phone, dark". Empty for the page as it is. */
  as: string;
  width: number;
  height: number;
  /** How long it is, for a video. */
  seconds?: number;
  /** The file it is to be compared with, of the same kind. */
  before?: string;
}

/** The picture that stands for a video until it plays: it lies beside it. */
export const posterOf = (video: string): string => video.replace(/\.mp4$/, ".jpg");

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
export const browserShotsText = ({ label, shots, comment, tests }: BrowserShots): string => tests ? label : comment !== undefined ? `Commented on ${label}: ${comment}` : shots.some((s) => s.seconds !== undefined) ? `Made a video: ${label}` : `${shots.length === 1 ? "Took a picture" : `Took ${shots.length} pictures`}: ${label}`;
