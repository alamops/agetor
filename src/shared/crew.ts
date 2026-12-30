/**
 * Projects of Agetor v2 (docs/architecture/crews.md): a saved selection of
 * folders, skills, pipelines and Agents, with a name and standing
 * instructions. In code a project is a "crew", because `Project` is already a
 * saved folder. Pure and dependency-light: the server, the webview and the CLI
 * all import it.
 */
import { AGENT_PROFILE_LIMITS, normalizeSkillName } from "./agent-profile.ts";
import { allowsMoreConnections, type CrewConnection, parseCrewConnection } from "./connections.ts";
import { CREW_FOLLOW, type CrewFollow, type HeldComment } from "./crew-follow.ts";
import { allowsMoreGit, type GitAuthor, type GitCall, type GitPermissions, parseGitPermissions } from "./crew-git.ts";
import { type DefaultDevices, type DefaultDevicesPatch, parseDefaultDevices } from "./device.ts";
import type { CrewHold } from "./types.ts";

export const CREW_LIMITS = {
  name: 80,
  instructions: 20_000,
  /** Skills, pipelines and Agents: each list on its own. */
  list: 50,
  /** More than of the others: "Earlier tasks" selects every folder that a task of 1.x used. */
  folders: 200,
  purpose: 2_000,
  path: 4_096,
  base: 250,
  maxParallel: 100,
  maxStarts: 1_000,
  notes: 100,
  note: 2_000,
  /** All notes of a project together: every task it prepares gets them. */
  notesTotal: 20_000,
} as const;

/** The project of the tasks that name none: every task of 1.x after the upgrade
 *  (crews.md, "Earlier tasks"). It is made when the first one needs it, keeps
 *  its name, and no other project may take that. */
export const EARLIER_TASKS_ID = "earlier-tasks";
export const EARLIER_TASKS_NAME = "Earlier tasks";

export interface CrewFolder {
  /** The path of a saved folder, exactly as `Project.path` has it. */
  path: string;
  /** The branch new tasks start from; null: what the folder has checked out. */
  base: string | null;
}

export interface CrewPipeline {
  pipelineId: string;
  /** What it's for in this project; null: the pipeline's own text. */
  purpose: string | null;
  /** Its orchestrator may accept and return the human steps. Only the app may hand that over. */
  leadReviews: boolean;
}

export interface CrewAgent {
  /** A saved Agent (`AgentProfile.id`). */
  profileId: string;
  /** What it's for in this project; null: the Agent's own text. */
  purpose: string | null;
}

/** Something to remember in a project, written by its orchestrator or the user (crew-lead.md). */
export interface CrewNote {
  id: string;
  text: string;
  /** The orchestrator wrote it last, not the user. */
  byLead: boolean;
  updatedAt: number;
}

/** `propose`: the user starts every task its orchestrator prepares. `run`: they start by themselves. */
export const CREW_AUTONOMY = ["run", "propose"] as const;
export type CrewAutonomy = (typeof CREW_AUTONOMY)[number];

/** Whether its orchestrator may put steps of its own together from the Agents. `ask`: such a task waits for the user's Run.
 *  From the strictest on. */
export const CREW_CUSTOM_PIPELINES = ["off", "ask", "allowed"] as const;
export type CrewCustomPipelines = (typeof CREW_CUSTOM_PIPELINES)[number];

/** A text its orchestrator read that the user has not trusted yet (crew-lead.md, "Text from outside"). */
export interface CrewOutside {
  id: string;
  /** What it is, for the user: `Issue 12 of acme/shop`. */
  label: string;
  /** Where to read it; null for what a task wrote. */
  url: string | null;
  /** The task that wrote it; null for a text on a Git host. */
  taskId: string | null;
  /** Who wrote it there and can't write to the repository, as far as the host names them. */
  authors: GitAuthor[];
}

/** Why an action of its orchestrator waits: as a start does, or the user starts everything here, or it tried this task often
 *  enough. An act in Git: the project asks first, or it does for what anybody can read. */
export type CrewActionHold = Exclude<CrewHold, "custom" | "agents"> | "user" | "retries" | "rounds" | "git" | "public";

export const CREW_ACTION_KINDS = ["message", "retry", "review", "git", "comment"] as const;
export type CrewActionKind = (typeof CREW_ACTION_KINDS)[number];

/** Something its orchestrator wants to do with a task, or it or a task on a Git host, and may not without the user
 *  (crew-lead.md, "Managing tasks" and "Acting in Git"). Of the kind `comment`: what strangers or bots wrote to a task ("Following"). */
export interface CrewAction {
  id: string;
  /** For `git`: who asks. */
  taskId: string;
  kind: CrewActionKind;
  /** The task's title. */
  title: string;
  /** What it would send: the message, or the comment of its decision. */
  text: string;
  /** The step of a pipeline it is for. */
  step: string | null;
  /** Only for `review`: the decision, the steps an accepted one goes on with, and which round of the step it is about. */
  decision: "accept" | "return" | null;
  next: string[];
  seq: number | null;
  /** Only for `git`: exactly what is done. */
  git: GitCall | null;
  /** Only for `comment`: what the task gets when the user says yes. */
  comments?: HeldComment[];
  /** `taskId` is the orchestrator's own. */
  byLead: boolean;
  held: CrewActionHold;
  createdAt: number;
}

/** What it asked for, before anything is known about whether it may. */
export type CrewActionInput = Pick<CrewAction, "taskId" | "kind" | "text" | "step" | "decision" | "next" | "seq" | "git" | "comments">;

/** Which harness leads a project, with which model and effort. */
export interface CrewLeadPick {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface Crew {
  id: string;
  name: string;
  instructions: string;
  folders: CrewFolder[];
  skills: string[];
  pipelines: CrewPipeline[];
  agents: CrewAgent[];
  /** The MCP servers its agents use, and what they may do there (docs/architecture/connections.md). */
  connections: CrewConnection[];
  /** Oldest first. Each is written by itself (`PUT /crews/:id/notes/:noteId`), never through a patch. */
  notes: CrewNote[];
  /** Who leads it once the turn of its orchestrator that is under way has ended (docs/architecture/crew-lead.md). Null: nothing changes. */
  leadNext: CrewLeadPick | null;
  /** How many of its tasks may run at once; null: no limit. */
  maxParallel: number | null;
  /** Its orchestrator is off, and its tasks are on a board. */
  leadOff: boolean;
  autonomy: CrewAutonomy;
  /** How many tasks its orchestrator may start before the user writes again; null: no limit. */
  maxStarts: number | null;
  /** Percent of an account's quota that tasks it starts leave alone; null: none. */
  quotaReserve: number | null;
  /** How many tasks its orchestrator started since the user last wrote to it. */
  leadStarts: number;
  /** When the user stopped everything. Its orchestrator then rests until they write to it. */
  pausedAt: number | null;
  /** While there is one, what its orchestrator starts waits for the user. Oldest first. */
  outside: CrewOutside[];
  /** How often its orchestrator may try one task again before the user writes; null: no limit. */
  maxRetries: number | null;
  customPipelines: CrewCustomPipelines;
  /** How many Agents one task may use, helpers of its steps included; null: no limit. */
  maxAgents: number | null;
  /** What waits for the user's OK. Oldest first. */
  actions: CrewAction[];
  /** What its agents may do on the Git hosts of its repositories. */
  git: GitPermissions;
  /** Whether its tasks go on when something happens on their pull requests and issues. */
  follow: CrewFollow;
  /** How often in a row a task may work on what only bots wrote; null: no limit. */
  maxRounds: number | null;
  /** People whose texts count as trusted although they can't write to the repository. */
  trustedAuthors: GitAuthor[];
  /** What a new tab of its browser starts with (docs/architecture/browser.md#profiles): a profile's id or `incognito`; null: Main. */
  browserProfile: string | null;
  /** The phone or tablet of each system it uses unless another is chosen (docs/architecture/devices.md#a-projects-own). */
  devices: DefaultDevices;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
}

/** A project as a phone gets it from `GET /crews` (docs/architecture/remote-gateway.md). Its tasks and its orchestrator are rows of
 *  `GET /tasks`, by `crewId` and `crewLeadOf`. Written out, because its JSON Schema is generated and the generator can't read `Crew`. */
export interface PhoneProject {
  id: string;
  name: string;
  folders: string[];
  leadOff: boolean;
  pausedAt: number | null;
  autonomy: CrewAutonomy;
  maxParallel: number | null;
  maxStarts: number | null;
  leadStarts: number;
  updatedAt: number;
  archivedAt: number | null;
  /** What waits for the user's OK. The phone gets the exact words with the challenge it signs. */
  actions: { id: string; taskId: string; kind: CrewActionKind; title: string; held: CrewActionHold; createdAt: number }[];
  /** How many texts from outside wait for the user's trust, which they give on their computer. */
  outside: number;
}

export function phoneProject(crew: Crew): PhoneProject {
  const { id, name, autonomy, leadOff, pausedAt, maxParallel, maxStarts, leadStarts, updatedAt, archivedAt } = crew;
  return {
    id, name, autonomy, leadOff, pausedAt, maxParallel, maxStarts, leadStarts, updatedAt, archivedAt,
    folders: crew.folders.map((f) => f.path),
    actions: crew.actions.map((a) => ({ id: a.id, taskId: a.taskId, kind: a.kind, title: a.title, held: a.held, createdAt: a.createdAt })),
    outside: crew.outside.length,
  };
}

/** Body of `POST /crews`. In a list entry `base` / `purpose` may be left out. */
export interface CrewInput {
  name: string;
  instructions?: string;
  folders?: { path: string; base?: string | null }[];
  skills?: string[];
  pipelines?: { pipelineId: string; purpose?: string | null; leadReviews?: boolean }[];
  agents?: { profileId: string; purpose?: string | null }[];
  /** Only the app may add one, or allow more. */
  connections?: (Pick<CrewConnection, "connectionId"> & Partial<CrewConnection>)[];
  /** Only the app may set it. */
  maxParallel?: number | null;
  /** Left out for a new project: what Settings says (`NEW_PROJECT_LEAD_PREF`). */
  leadOff?: boolean;
  /** Left out for a new project: `run`. Only the app may go from `propose` to `run`. */
  autonomy?: CrewAutonomy;
  /** Left out for a new project: `allowed`. Only the app may give more than there was. */
  customPipelines?: CrewCustomPipelines;
  /** Only the app may set these four. */
  maxStarts?: number | null;
  maxRetries?: number | null;
  maxAgents?: number | null;
  quotaReserve?: number | null;
  /** A switch that is left out stays as it is. Only the app may allow more. */
  git?: Partial<GitPermissions>;
  /** Left out for a new project: `act`. Only the app may turn it further on. */
  follow?: CrewFollow;
  /** Left out for a new project: `BOT_ROUNDS`. Only the app may set it. */
  maxRounds?: number | null;
  browserProfile?: string | null;
  /** A system without a value keeps its default; null takes it away. */
  devices?: DefaultDevicesPatch;
}

/** Body of `PATCH /crews/:id`. A list replaces the whole list. */
export interface CrewPatch extends Partial<CrewInput> {
  /** The keys of those that stay trusted. It never adds one: that is `POST /crews/:id/trust`. */
  trustedAuthors?: string[];
  archived?: boolean;
}

/** A checked body: every list normalized, absent keys left out. */
export interface ParsedCrewPatch {
  name?: string;
  instructions?: string;
  folders?: CrewFolder[];
  skills?: string[];
  pipelines?: CrewPipeline[];
  agents?: CrewAgent[];
  connections?: CrewConnection[];
  maxParallel?: number | null;
  leadOff?: boolean;
  autonomy?: CrewAutonomy;
  customPipelines?: CrewCustomPipelines;
  maxStarts?: number | null;
  maxRetries?: number | null;
  maxAgents?: number | null;
  quotaReserve?: number | null;
  git?: Partial<GitPermissions>;
  follow?: CrewFollow;
  maxRounds?: number | null;
  browserProfile?: string | null;
  devices?: DefaultDevicesPatch;
  trustedAuthors?: string[];
  archived?: boolean;
}

/** The preference that says whether a new project starts with its orchestrator: "off", or anything else for on. */
export const NEW_PROJECT_LEAD_PREF = "newProjectOrchestrator";

/** Whether a body sets a limit, which only the app may. */
export const setsCrewLimit = (patch: ParsedCrewPatch): boolean =>
  [patch.maxParallel, patch.maxStarts, patch.maxRetries, patch.maxAgents, patch.quotaReserve, patch.maxRounds].some((limit) => limit !== undefined);

/** Whether a body lets its agents do more in Git than before, which only the app may. */
export const opensGit = (patch: ParsedCrewPatch, before: Pick<Crew, "git">): boolean => patch.git !== undefined && allowsMoreGit(patch.git, before.git);

/** Whether a body lets its agents do more with MCP servers than before, which only the app may. */
export const opensConnections = (patch: ParsedCrewPatch, before: Pick<Crew, "connections"> | null): boolean =>
  patch.connections !== undefined && allowsMoreConnections(patch.connections, before?.connections ?? []);

/** Whether a body lets the orchestrator put more together by itself than before, which only the app may. */
export const allowsMoreCustom = (patch: ParsedCrewPatch, before: Pick<Crew, "customPipelines">): boolean =>
  patch.customPipelines !== undefined && CREW_CUSTOM_PIPELINES.indexOf(patch.customPipelines) > CREW_CUSTOM_PIPELINES.indexOf(before.customPipelines);

/** Whether a body hands the reviews of a pipeline to the orchestrator, which only the app may. */
export const handsOverReviews = (patch: ParsedCrewPatch, before: Pick<Crew, "pipelines"> | null): boolean =>
  (patch.pipelines ?? []).some((p) => p.leadReviews && !before?.pipelines.some((b) => b.pipelineId === p.pipelineId && b.leadReviews));

/** Nobody can talk to its orchestrator now, and it is told nothing. What was said, asked and owed is kept. */
export const leadRests = (crew: Pick<Crew, "archivedAt" | "leadOff">): boolean => crew.archivedAt !== null || crew.leadOff;

/** What a start answers when the task has to wait for a free place. */
export interface QueuedStart {
  queued: true;
  /** Its place in the project's line, from 1. */
  position: number;
}

export function queuedStartText(position: number): string {
  return `waiting for a free place in its project, ${position === 1 ? "next in line" : `number ${position} in line`}`;
}

type Parsed<T> = { value: T } | { error: string };

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
/** Half of a UTF-16 pair: SQLite would store another text than the one sent. */
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const parseFlag = (what: string) => (value: unknown): Parsed<boolean> =>
  typeof value === "boolean" ? { value } : { error: `${what} must be true or false` };

export function crewNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function parseText(value: unknown, what: string, max: number): Parsed<string> {
  if (typeof value !== "string") return { error: `${what} must be a string` };
  if (value.length > max) return { error: `${what} must be ${max} characters or fewer` };
  if (value.includes("\0") || LONE_SURROGATE_RE.test(value)) return { error: `${what} contains characters that are not text` };
  return { value };
}

function parseName(value: unknown): Parsed<string> {
  const text = parseText(typeof value === "string" ? value.trim() : value, "name", CREW_LIMITS.name);
  if ("error" in text) return text;
  if (!text.value) return { error: "name required" };
  if (CONTROL_CHAR_RE.test(text.value)) return { error: "name must not contain control characters" };
  if (crewNameKey(text.value) === crewNameKey(EARLIER_TASKS_NAME)) {
    return { error: `"${EARLIER_TASKS_NAME}" is the project of the tasks that name none` };
  }
  return text;
}

/** Empty text means the same as none: "use its own text". */
function parsePurpose(value: unknown, what: string): Parsed<string | null> {
  if (value === undefined || value === null) return { value: null };
  const text = parseText(value, what, CREW_LIMITS.purpose);
  if ("error" in text) return text;
  return { value: text.value.trim() || null };
}

/** One list of a body. An entry named twice is refused, not merged: the two
 *  could carry different texts, and picking one would drop the other unseen. */
function parseList<T>(value: unknown, what: string, one: (entry: unknown) => Parsed<T>, keyOf: (entry: T) => string, max: number = CREW_LIMITS.list): Parsed<T[]> {
  if (!Array.isArray(value)) return { error: `${what} must be a list` };
  if (value.length > max) return { error: `a project can have at most ${max} ${what}` };
  const out: T[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const parsed = one(entry);
    if ("error" in parsed) return parsed;
    const key = keyOf(parsed.value);
    if (seen.has(key)) return { error: `${what}: "${key}" is there twice` };
    seen.add(key);
    out.push(parsed.value);
  }
  return { value: out };
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function parseFolder(raw: unknown): Parsed<CrewFolder> {
  const entry = record(raw);
  if (!entry) return { error: "each folder must be an object with a path" };
  const path = parseText(entry.path, "folder path", CREW_LIMITS.path);
  if ("error" in path) return path;
  if (!path.value.trim()) return { error: "folder path required" };
  if (entry.base === undefined || entry.base === null || entry.base === "") return { value: { path: path.value, base: null } };
  const base = parseText(entry.base, "folder base", CREW_LIMITS.base);
  if ("error" in base) return base;
  const branch = base.value.trim();
  if (!branch) return { value: { path: path.value, base: null } };
  // It ends up as an argument of git, where a leading dash is an option.
  if (branch.startsWith("-") || CONTROL_CHAR_RE.test(branch)) return { error: `"${branch}" is not a branch name` };
  return { value: { path: path.value, base: branch } };
}

function parseSkill(raw: unknown): Parsed<string> {
  const text = parseText(raw, "skill", AGENT_PROFILE_LIMITS.skillName);
  if ("error" in text) return text;
  const name = normalizeSkillName(text.value);
  return name ? { value: name } : { error: "skill name required" };
}

function parsePipeline(raw: unknown): Parsed<CrewPipeline> {
  const entry = record(raw);
  if (!entry || typeof entry.pipelineId !== "string" || !entry.pipelineId) return { error: "each pipeline must be an object with a pipelineId" };
  const purpose = parsePurpose(entry.purpose, "pipeline purpose");
  if ("error" in purpose) return purpose;
  if (entry.leadReviews !== undefined && typeof entry.leadReviews !== "boolean") return { error: "leadReviews must be true or false" };
  return { value: { pipelineId: entry.pipelineId, purpose: purpose.value, leadReviews: entry.leadReviews === true } };
}

function parseAgent(raw: unknown): Parsed<CrewAgent> {
  const entry = record(raw);
  if (!entry || typeof entry.profileId !== "string" || !entry.profileId) return { error: "each Agent must be an object with a profileId" };
  const purpose = parsePurpose(entry.purpose, "Agent purpose");
  if ("error" in purpose) return purpose;
  return { value: { profileId: entry.profileId, purpose: purpose.value } };
}

const NOTE_ID_RE = /^[\w-]{1,40}$/;

/** A note and the id it is written under. */
export function parseCrewNote(id: string, raw: unknown): Parsed<{ id: string; text: string }> {
  if (!NOTE_ID_RE.test(id)) return { error: "a note's id has up to 40 letters, digits and dashes" };
  const value = record(raw)?.text;
  const text = parseText(typeof value === "string" ? value.trim() : value, "text", CREW_LIMITS.note);
  if ("error" in text) return text;
  return text.value ? { value: { id, text: text.value } } : { error: "text required" };
}

const parseLimit = (what: string, max: number) => (raw: unknown): Parsed<number | null> => {
  if (raw === null) return { value: null };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > max) {
    return { error: `${what} must be a whole number from 1 to ${max}, or null for no limit` };
  }
  return { value: raw };
};

const parseOneOf = <T extends string>(what: string, all: readonly T[]) => (raw: unknown): Parsed<T> =>
  all.some((a) => a === raw) ? { value: raw as T } : { error: `${what} must be one of: ${all.join(", ")}` };

/**
 * Check a `PATCH /crews/:id` body. Only the shape: that a folder, a pipeline
 * or an Agent exists is checked by the write itself, in the same transaction.
 */
export function parseCrewPatch(raw: unknown): Parsed<ParsedCrewPatch> {
  const body = record(raw);
  if (!body) return { error: "invalid body" };
  const out: ParsedCrewPatch = {};
  const take = <K extends keyof ParsedCrewPatch>(key: K, parse: (value: unknown) => Parsed<Exclude<ParsedCrewPatch[K], undefined>>): string | null => {
    if (body[key] === undefined) return null;
    const parsed = parse(body[key]);
    if ("error" in parsed) return parsed.error;
    out[key] = parsed.value;
    return null;
  };
  const error =
    take("name", parseName) ??
    take("instructions", (v) => parseText(v, "instructions", CREW_LIMITS.instructions)) ??
    take("folders", (v) => parseList(v, "folders", parseFolder, (f) => f.path, CREW_LIMITS.folders)) ??
    take("skills", (v) => parseList(v, "skills", parseSkill, (s) => s)) ??
    take("pipelines", (v) => parseList(v, "pipelines", parsePipeline, (p) => p.pipelineId)) ??
    take("agents", (v) => parseList(v, "Agents", parseAgent, (a) => a.profileId)) ??
    take("connections", (v) => parseList(v, "MCP servers", parseCrewConnection, (c) => c.connectionId)) ??
    take("maxParallel", parseLimit("maxParallel", CREW_LIMITS.maxParallel)) ??
    take("leadOff", parseFlag("leadOff")) ??
    take("autonomy", parseOneOf("autonomy", CREW_AUTONOMY)) ??
    take("customPipelines", parseOneOf("customPipelines", CREW_CUSTOM_PIPELINES)) ??
    take("maxStarts", parseLimit("maxStarts", CREW_LIMITS.maxStarts)) ??
    take("maxRetries", parseLimit("maxRetries", CREW_LIMITS.maxStarts)) ??
    take("maxAgents", parseLimit("maxAgents", CREW_LIMITS.maxStarts)) ??
    take("quotaReserve", parseLimit("quotaReserve", 99)) ??
    take("git", parseGitPermissions) ??
    take("follow", parseOneOf("follow", CREW_FOLLOW)) ??
    take("maxRounds", parseLimit("maxRounds", CREW_LIMITS.maxStarts)) ??
    take("browserProfile", (v) => (v === null || (typeof v === "string" && v.length > 0 && v.length <= 100) ? { value: v } : { error: "browserProfile must be a profile's id or null" })) ??
    take("devices", parseDefaultDevices) ??
    take("trustedAuthors", (v) => (Array.isArray(v) && v.every((k) => typeof k === "string") ? { value: v } : { error: "trustedAuthors must be a list of keys" })) ??
    take("archived", parseFlag("archived"));
  return error ? { error } : { value: out };
}

/** Check a `POST /crews` body: a patch that must have a name. */
export function parseCrewInput(raw: unknown): Parsed<ParsedCrewPatch & { name: string }> {
  const parsed = parseCrewPatch(raw);
  if ("error" in parsed) return parsed;
  const { name, archived, trustedAuthors: _none, ...rest } = parsed.value;
  if (name === undefined) return { error: "name required" };
  if (archived !== undefined) return { error: "a new project can't start archived" };
  return { value: { name, ...rest } };
}

/** Resolve a typed `<id|name>`: an exact id first, then the name in any case.
 *  Names are unique, so there is never more than one hit. */
export function matchCrewRef(crews: Crew[], ref: string): { crew: Crew } | { error: string } {
  const typed = ref.trim();
  const crew = crews.find((c) => c.id === typed) ?? crews.find((c) => crewNameKey(c.name) === crewNameKey(typed));
  return crew ? { crew } : { error: `unknown project "${typed}"` };
}

/** The project of a task that named only its folders: the one project that has
 *  them all, or `openId` when that is one of several. Null is Earlier tasks,
 *  which takes any folder, and is also the answer while that is the open one. */
export function crewForFolders(crews: readonly Crew[], dirs: readonly string[], openId: string | null = null): Crew | null {
  if (dirs.length === 0 || openId === EARLIER_TASKS_ID) return null;
  const matching = crews.filter((crew) => crew.archivedAt === null && crew.id !== EARLIER_TASKS_ID && dirs.every((dir) => crew.folders.some((f) => f.path === dir)));
  return matching.length === 1 ? matching[0]! : (matching.find((crew) => crew.id === openId) ?? null);
}
