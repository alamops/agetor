/**
 * How the tasks of a v2 project follow their pull requests and issues
 * (docs/architecture/crew-lead.md#following). Pure: the core, the app and the
 * CLI use it.
 */
import type { GitAuthor } from "./crew-git.ts";

/** What becomes of what happens there. `act`: the task gets it and goes on. `tell`: only the user hears of it. From the
 *  quietest on. */
export const CREW_FOLLOW = ["off", "tell", "act"] as const;
export type CrewFollow = (typeof CREW_FOLLOW)[number];

export const FOLLOW_TEXT: Record<CrewFollow, { label: string; what: string }> = {
  act: { label: "Tasks act", what: "A task gets the comments, reviews, failing checks and conflicts on its pull request and goes on, also when it had finished." },
  tell: { label: "Tell me", what: "You get a notification, and no task goes to work because of it." },
  off: { label: "Off", what: "Nobody looks at the pull requests of this project." },
};

/** Whether `after` has the tasks do more by themselves than `before`, which only the app may set. */
export const followsMore = (after: CrewFollow | undefined, before: CrewFollow): boolean =>
  after !== undefined && CREW_FOLLOW.indexOf(after) > CREW_FOLLOW.indexOf(before);

/** How often in a row a task of a new project may work on what only bots wrote. */
export const BOT_ROUNDS = 5;

const BOT_NAME = /\[bot\]$|bot[\d_-]*$|[-_]bot[-_]|ai$/i;

/** Whether an account looks like a program's. A person taken for one is only asked about more often. */
export const isBotName = (login: string): boolean => BOT_NAME.test(login);

/** Where an issue or a pull request is, read from its address. */
export interface GitPlace {
  kind: "pull" | "issue";
  /** `acme/shop` */
  repo: string;
  number: number;
}

const PLACE = /^https?:\/\/[^/]+\/(.+?)\/(?:-\/)?(pull|merge_requests|pull-requests|issues|work_items)\/(\d+)(?:[/?#].*)?$/i;

export function gitPlaceOf(url: string): GitPlace | null {
  const found = PLACE.exec(url);
  const number = Number(found?.[3]);
  if (!found || !Number.isSafeInteger(number) || number <= 0) return null;
  return { kind: /^(issues|work_items)$/i.test(found[2]!) ? "issue" : "pull", repo: found[1]!, number };
}

export const samePlace = (a: string, b: string): boolean => {
  const [x, y] = [gitPlaceOf(a), gitPlaceOf(b)];
  return x !== null && y !== null && x.kind === y.kind && x.number === y.number && x.repo.toLowerCase() === y.repo.toLowerCase();
};

/** "pull request 42 of acme/shop" */
export const placeText = ({ kind, number, repo }: GitPlace): string => `${kind === "pull" ? "pull request" : "issue"} ${number} of ${repo}`;

/** A comment that waits until the user says whether the task may have it. */
export interface HeldComment {
  id: number;
  by: GitAuthor;
  /** "commented on pull request 42 of acme/shop" */
  did: string;
  url: string | null;
  text: string;
}

/** One pull request or issue a task follows, for the app. */
export interface FollowedItem extends GitPlace {
  url: string;
  state: "open" | "merged" | "closed";
  /** Names of the checks that fail on its last commit. */
  failing: string[];
  /** Checks still run. */
  pending: boolean;
  /** It can't be merged into its base as it is. */
  conflict: boolean;
  checkedAt: number | null;
  /** Why the last look didn't work. */
  error: string | null;
}

export interface TaskFollow {
  /** Whether this task takes part. */
  on: boolean;
  /** What its project does. `off` also when the project may not read its Git hosts. */
  project: CrewFollow;
  items: FollowedItem[];
}

/** How a followed item stands, in a few words. */
export function followedText(item: FollowedItem): string {
  if (item.error) return "Can't be reached";
  if (item.state !== "open") return item.state === "merged" ? "Merged" : "Closed";
  if (item.checkedAt === null) return "Not looked at yet";
  if (item.kind === "issue") return "Open";
  const parts = [
    ...(item.conflict ? ["conflicts with its base"] : []),
    ...(item.failing.length > 0 ? [`${item.failing.length === 1 ? "a check fails" : `${item.failing.length} checks fail`}`] : []),
    ...(item.pending ? ["checks run"] : []),
  ];
  return ["Open", ...parts].join(", ");
}
