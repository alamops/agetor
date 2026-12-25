/**
 * What the agents of a v2 project may do on its Git host, and one such call
 * (docs/architecture/crew-lead.md#acting-in-git). Pure: the core, the app and
 * the CLI use it.
 */

/** What a project allows, one switch each. */
export const GIT_GRANTS = ["read", "push", "comment", "issues", "merge", "remove"] as const;
export type GitGrant = (typeof GIT_GRANTS)[number];

/** From the strictest on. `ask`: the user looks at each one first. `public`: only at those in a repository anybody can read. */
export const GIT_LEVELS = ["off", "ask", "public", "allowed"] as const;
export type GitLevel = (typeof GIT_LEVELS)[number];
export type GitPermissions = Record<GitGrant, GitLevel>;

/** What each switch can say. Reading is nothing to ask about, and only what is posted differs in public. */
export const GIT_GRANT_LEVELS: Record<GitGrant, readonly GitLevel[]> = {
  read: ["off", "allowed"],
  push: ["off", "ask", "allowed"],
  comment: GIT_LEVELS,
  issues: GIT_LEVELS,
  merge: ["off", "ask", "allowed"],
  remove: ["off", "ask", "allowed"],
};

export const DEFAULT_GIT_PERMISSIONS: GitPermissions = { read: "allowed", push: "allowed", comment: "public", issues: "public", merge: "ask", remove: "off" };

export const GIT_GRANT_TEXT: Record<GitGrant, { label: string; what: string }> = {
  read: { label: "Read", what: "Issues, pull requests, comments, reviews and checks" },
  push: { label: "Push and open pull requests", what: "Only the branches of this project's tasks" },
  comment: { label: "Comment and review", what: "Comment, reply, review, resolve a thread, ask for a review, edit a pull request" },
  issues: { label: "Manage issues", what: "Create, edit, label, assign and close" },
  merge: { label: "Merge", what: "Merge or close a pull request" },
  remove: { label: "Releases and deletes", what: "Publish a release, delete a branch or a comment" },
};

export const GIT_LEVEL_LABEL: Record<GitLevel, string> = { off: "Off", ask: "Ask me", public: "Ask if public", allowed: "Allowed" };

/** Whether `after` allows something that `before` did not, which only the app may do. */
export const allowsMoreGit = (after: Partial<GitPermissions>, before: GitPermissions): boolean =>
  GIT_GRANTS.some((g) => after[g] !== undefined && GIT_LEVELS.indexOf(after[g]) > GIT_LEVELS.indexOf(before[g]));

/** What was saved, over what holds without it. A switch this version doesn't know is left out, and a level it doesn't know is off. */
export function readGitPermissions(saved: unknown): GitPermissions {
  if (saved === null || typeof saved !== "object") return DEFAULT_GIT_PERMISSIONS;
  const levels = saved as Partial<Record<GitGrant, unknown>>;
  const read = (g: GitGrant): GitLevel => (levels[g] === undefined ? DEFAULT_GIT_PERMISSIONS[g] : (GIT_GRANT_LEVELS[g].find((l) => l === levels[g]) ?? "off"));
  return { read: read("read"), push: read("push"), comment: read("comment"), issues: read("issues"), merge: read("merge"), remove: read("remove") };
}

export function parseGitPermissions(raw: unknown): { value: Partial<GitPermissions> } | { error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: "git must be an object" };
  const value: Partial<GitPermissions> = {};
  for (const [grant, level] of Object.entries(raw)) {
    const known = GIT_GRANTS.find((g) => g === grant);
    if (!known) return { error: `git: "${grant}" is not one of: ${GIT_GRANTS.join(", ")}` };
    const levels = GIT_GRANT_LEVELS[known];
    const found = levels.find((l) => l === level);
    if (!found) return { error: `git: ${known} must be one of: ${levels.join(", ")}` };
    value[known] = found;
  }
  return { value };
}

/** Someone who wrote a text on a Git host. `key` names the account there: `github.com/octocat`. */
export interface GitAuthor {
  key: string;
  name: string;
}

export interface GitLine {
  file: string;
  line: number;
  /** The line as it was before the change. */
  old?: true;
  text: string;
}

export const GIT_VERDICTS = ["approve", "request_changes", "comment"] as const;
export const GIT_MERGE_METHODS = ["merge", "squash", "rebase"] as const;

/** What a call says, besides its act and its repository. Each act takes some of it (`GIT_ACTS`). */
export interface GitFields {
  number?: number;
  /** What `number` counts, where it can be either. To delete a comment: `line` for one on a line. */
  on?: "issue" | "pull" | "line";
  commentId?: number;
  title?: string;
  text?: string;
  verdict?: (typeof GIT_VERDICTS)[number];
  lines?: GitLine[];
  labels?: string[];
  assignees?: string[];
  people?: string[];
  state?: "open" | "closed";
  method?: (typeof GIT_MERGE_METHODS)[number];
  branch?: string;
  base?: string;
  draft?: boolean;
  tag?: string;
  taskId?: string;
}

interface ActRule {
  grant: GitGrant;
  needs: readonly (keyof GitFields)[];
  /** With `oneOf`: at least one of these. */
  may?: readonly (keyof GitFields)[];
  oneOf?: true;
  /** "comment on", for "wants to …", and "commented on" for what was done. */
  verb: string;
  did: string;
}

const EDITS = ["title", "text", "labels", "assignees"] as const;

export const GIT_ACTS = {
  comment: { grant: "comment", needs: ["on", "number", "text"], verb: "comment on", did: "commented on" },
  reply: { grant: "comment", needs: ["number", "commentId", "text"], verb: "reply to a comment in", did: "replied to a comment in" },
  review: { grant: "comment", needs: ["number", "verdict"], may: ["text", "lines"], verb: "review", did: "reviewed" },
  resolve_thread: { grant: "comment", needs: ["number", "commentId"], verb: "resolve a thread in", did: "resolved a thread in" },
  request_review: { grant: "comment", needs: ["number", "people"], verb: "ask for a review of", did: "asked for a review of" },
  edit_pull: { grant: "comment", needs: ["number"], may: EDITS, oneOf: true, verb: "edit", did: "edited" },
  create_issue: { grant: "issues", needs: ["title"], may: ["text", "labels", "assignees"], verb: "create an issue in", did: "created an issue in" },
  edit_issue: { grant: "issues", needs: ["number"], may: [...EDITS, "state"], oneOf: true, verb: "edit", did: "edited" },
  open_pull: { grant: "push", needs: ["taskId", "title"], may: ["text", "base", "draft"], verb: "push and open a pull request in", did: "pushed and opened a pull request in" },
  push: { grant: "push", needs: ["taskId"], verb: "push to", did: "pushed to" },
  merge: { grant: "merge", needs: ["number"], may: ["method"], verb: "merge", did: "merged" },
  close_pull: { grant: "merge", needs: ["number"], may: ["text"], verb: "close", did: "closed" },
  release: { grant: "remove", needs: ["tag"], may: ["title", "text", "base", "draft"], verb: "publish a release of", did: "published a release of" },
  delete_branch: { grant: "remove", needs: ["branch"], verb: "delete a branch of", did: "deleted a branch of" },
  delete_comment: { grant: "remove", needs: ["on", "commentId"], verb: "delete a comment in", did: "deleted a comment in" },
} satisfies Record<string, ActRule>;
export type GitAct = keyof typeof GIT_ACTS;
export const GIT_ACT_NAMES = Object.keys(GIT_ACTS) as GitAct[];
export const ruleOf = (act: GitAct): ActRule => GIT_ACTS[act];

/** One act on a Git host, complete: what the user is shown is what is done. */
export interface GitCall extends GitFields {
  act: GitAct;
  /** The folder of the project it is about, and what its repository is called on the host: `acme/shop`. */
  dir: string;
  repo: string;
  /** The issue or pull request `number`, or the comment to delete, as it was when this was asked. */
  about?: { title: string; url: string };
  /** The last commit of the pull request then: what the user agreed to merge. */
  head?: string;
}

/** Acts on `number` that is an issue; every other number is a pull request. */
const isIssue = (call: Pick<GitCall, "act" | "on">): boolean => call.act === "edit_issue" || call.on === "issue";

/** What a call is about, for the user: `pull request 42 of acme/shop`. */
function target(call: GitCall): string {
  if (call.act === "push") return `the branch ${call.branch} of ${call.repo}`;
  return call.number === undefined ? call.repo : `${isIssue(call) ? "issue" : "pull request"} ${call.number} of ${call.repo}`;
}

const inWords = (words: string, call: GitCall): string => `${words} ${target(call)}`;
/** "comment on pull request 42 of acme/shop" */
export const gitWants = (call: GitCall): string => inWords(call.act === "edit_issue" && call.state ? (call.state === "closed" ? "close" : "reopen") : ruleOf(call.act).verb, call);
/** "commented on pull request 42 of acme/shop" */
export const gitDid = (call: GitCall): string => inWords(call.act === "edit_issue" && call.state ? (call.state === "closed" ? "closed" : "reopened") : ruleOf(call.act).did, call);

const VERDICT_TEXT = { approve: "Approve", request_changes: "Request changes", comment: "Comment" } as const;

/** What a call says besides its text, line by line, for the user. */
export function gitDetails(call: GitCall): string[] {
  const list = (what: string, all: string[] | undefined): string[] => (all ? [`${what}: ${all.join(", ") || "none"}`] : []);
  const one = (what: string, value: string | undefined): string[] => (value === undefined ? [] : [`${what}: ${value}`]);
  return [
    ...one("Title", call.title),
    ...one("Verdict", call.verdict && VERDICT_TEXT[call.verdict]),
    ...list("Labels", call.labels),
    ...list("Assigned to", call.assignees),
    ...list("From", call.people),
    ...(call.act === "push" ? [] : one("Branch", call.branch)),
    ...one("Tag", call.tag),
    ...one(call.act === "release" ? "Made from" : "Into", call.base),
    ...one("Method", call.method),
    ...(call.draft ? ["As a draft"] : []),
    ...(call.lines ?? []).map((l) => `${l.file}, ${l.old ? "old " : ""}line ${l.line}: ${l.text}`),
  ];
}

const TEXT_MAX = 60_000;
const SHORT_MAX = 500;
const LIST_MAX = 50;

type Parsed<T> = { value: T } | { error: string };

const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const oneOf = <T extends string>(what: string, all: readonly T[]) => (v: unknown): Parsed<T> => {
  const found = all.find((a) => a === v);
  return found ? { value: found } : { error: `${what} must be one of: ${all.join(", ")}` };
};
const number = (what: string) => (v: unknown): Parsed<number> => (whole(v) ? { value: v } : { error: `${what} must be a whole number` });
const text = (what: string, max: number) => (v: unknown): Parsed<string> => {
  if (typeof v !== "string") return { error: `${what} must be a string` };
  if (v.trim().length > max) return { error: `${what} must be ${max} characters or fewer` };
  return v.includes("\0") ? { error: `${what} contains characters that are not text` } : { value: v.trim() };
};
const short = (what: string) => (v: unknown): Parsed<string> => {
  const got = text(what, SHORT_MAX)(v);
  return "value" in got && /[\u0000-\u001f\u007f]/.test(got.value) ? { error: `${what} must be one line` } : got;
};
/** It ends up as an argument of git, where a leading dash is an option. */
const ref = (what: string) => (v: unknown): Parsed<string> => {
  const got = short(what)(v);
  return "value" in got && !/^[^\s\-:+^~?*[\\][^\s:^~?*[\\]*$/.test(got.value) ? { error: `"${got.value}" is not a name for a ${what}` } : got;
};
const names = (what: string) => (v: unknown): Parsed<string[]> => {
  if (!Array.isArray(v) || v.length > LIST_MAX) return { error: `${what} must be a list of at most ${LIST_MAX}` };
  const all = v.map(short(what));
  const bad = all.find((a) => "error" in a);
  return bad && "error" in bad ? bad : { value: all.flatMap((a) => ("value" in a && a.value ? [a.value] : [])) };
};
const lines = (v: unknown): Parsed<GitLine[]> => {
  if (!Array.isArray(v) || v.length > LIST_MAX) return { error: `lines must be a list of at most ${LIST_MAX}` };
  const value: GitLine[] = [];
  for (const raw of v) {
    const l = (raw ?? {}) as Record<string, unknown>;
    const [file, words] = [short("file")(l.file), text("text", TEXT_MAX)(l.text)];
    if ("error" in file) return file;
    if ("error" in words) return words;
    if (!file.value || !words.value || !whole(l.line)) return { error: "each of the lines needs a file, a line and a text" };
    value.push({ file: file.value, line: l.line, ...(l.old === true ? { old: true } : {}), text: words.value });
  }
  return { value };
};

const FIELDS: { [K in keyof GitFields]-?: (v: unknown) => Parsed<NonNullable<GitFields[K]>> } = {
  number: number("number"),
  on: oneOf("on", ["issue", "pull", "line"]),
  commentId: number("commentId"),
  title: short("title"),
  text: text("text", TEXT_MAX),
  verdict: oneOf("verdict", GIT_VERDICTS),
  lines,
  labels: names("labels"),
  assignees: names("assignees"),
  people: names("people"),
  state: oneOf("state", ["open", "closed"]),
  method: oneOf("method", GIT_MERGE_METHODS),
  branch: ref("branch"),
  base: ref("branch"),
  draft: (v) => (typeof v === "boolean" ? { value: v } : { error: "draft must be true or false" }),
  tag: ref("tag"),
  taskId: short("taskId"),
};

/** A field an agent filled in to say nothing. An empty list of labels says: none of them. */
const saysNothing = (field: string, v: unknown): boolean => v === undefined || v === null || v === "" || v === false || (Array.isArray(v) && v.length === 0 && field !== "labels" && field !== "assignees");

/** Check what an agent asked for. */
export function parseGitAct(args: Record<string, unknown>): Parsed<{ act: GitAct } & GitFields> {
  const act = GIT_ACT_NAMES.find((a) => a === args.action);
  if (!act) return { error: `action must be one of: ${GIT_ACT_NAMES.join(", ")}` };
  const { needs, may = [], oneOf: some } = ruleOf(act);
  const value: Record<string, unknown> = {};
  for (const [field, parse] of Object.entries(FIELDS)) {
    if (saysNothing(field, args[field])) continue;
    if (![...needs, ...may].some((f) => f === field)) return { error: `${act} takes no ${field}` };
    const parsed = parse(args[field]);
    if ("error" in parsed) return parsed;
    if (parsed.value !== "") value[field] = parsed.value;
  }
  const missing = needs.filter((f) => value[f] === undefined);
  if (missing.length > 0) return { error: `${act} needs ${missing.join(" and ")}` };
  if (some && !may.some((f) => value[f] !== undefined)) return { error: `${act} needs one of: ${may.join(", ")}` };
  if (act === "comment" && value.on === "line") return { error: "a comment on a line is part of a review" };
  if (act === "review" && value.verdict !== "approve" && value.text === undefined && value.lines === undefined) return { error: "this review needs a text or lines" };
  return { value: { act, ...value } };
}

/** The user's own version of the text of a call; null when it can't stand. */
export function withGitText(call: GitCall, own: unknown): Parsed<GitCall> {
  const parsed = FIELDS.text(own);
  if ("error" in parsed) return parsed;
  if (call.text === undefined) return { error: "this has no text to change" };
  return parsed.value ? { value: { ...call, text: parsed.value } } : { error: "text required" };
}

/** Something done on a Git host, as the chat shows it. */
export interface GitNotice {
  /** "commented on pull request 42 of acme/shop" */
  did: string;
  url: string | null;
  /** The task that did it; null for the orchestrator. */
  by: string | null;
}

/** "Commented on pull request 42 of acme/shop", or with the task that did it in front. */
export const gitNoticeText = ({ did, by }: GitNotice): string => (by === null ? did[0]!.toUpperCase() + did.slice(1) : `“${by}” ${did}`);

const NOTICE_PREFIX = "crew-git: ";
export const gitNoticeStatus = (notice: GitNotice): string => `${NOTICE_PREFIX}${JSON.stringify(notice)}`;
export function parseGitNotice(data: string): GitNotice | null {
  if (!data.startsWith(NOTICE_PREFIX)) return null;
  try {
    const raw = JSON.parse(data.slice(NOTICE_PREFIX.length)) as Partial<GitNotice> | null;
    if (typeof raw?.did !== "string") return null;
    const url = typeof raw.url === "string" && /^https?:\/\//.test(raw.url) ? raw.url : null;
    return { did: raw.did, url, by: typeof raw.by === "string" ? raw.by : null };
  } catch {
    return null;
  }
}
