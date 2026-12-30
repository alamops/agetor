/**
 * How the agents of a project use the MCP servers connected to it (docs/architecture/connections.md#what-agents-get): two
 * tools of Agetor's own, one that finds and one that calls. A service with a hundred tools costs a session nothing until it
 * is looked at, a tool that is connected meanwhile works at once, and no harness has to take a schema of somebody else.
 */
import { createHash } from "node:crypto";
import { type ConnectionLevel, connectionLevelOf, type CrewConnection, SERVICE_TOOLS } from "../../shared/connections.ts";
import type { Crew } from "../../shared/crew.ts";
import { worksOnOutside } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { toolText, type ToolAnswer } from "../agent-mcp.ts";
import { ANSWER_MS, fenced, isRecord, Refusal, refuse, text } from "../browser/agent-common.ts";
import { noteOutside, OUTSIDE_WAITS } from "../crew/autonomy.ts";
import { connections, crews, op, runs } from "../db-async.ts";
import { saysOf, type SavedConnection, type SavedConnectionTool } from "../db-core/connections.ts";
import { registerFxPermission } from "../interactions.ts";
import { announceCrew } from "../orchestrator.ts";
import { callConnection, CallFailed, checkConnection } from "./client.ts";

export const FIND_ARGS = {
  type: "object",
  properties: {
    service: { type: "string", description: "Only this service, by its name." },
    search: { type: "string", description: "Only tools with these words in their name or description." },
    tools: { type: "array", items: { type: "string" }, description: "Only tools with these names." },
  },
};

export const USE_ARGS = {
  type: "object",
  properties: {
    service: { type: "string", description: `The name of the service, as \`${SERVICE_TOOLS.find.name}\` shows it.` },
    tool: { type: "string" },
    arguments: { type: "object", description: "What the tool takes.", additionalProperties: true },
  },
  required: ["service", "tool"],
};

/** What one answer can hold, in characters. Harnesses cut longer ones themselves, and not always at the end. */
const ANSWER_CHARS = 60_000;
const LINE_CHARS = 120;
/** Its tools are read again when they are older than this. */
const STALE_MS = 60 * 60_000;
const MAX_IMAGES = 5;
const IMAGE_CHARS = 7_000_000;

/** Who uses it: the task the user sees, and the one whose agent speaks. The orchestrator is both. */
export interface ServiceUser {
  who: Task;
  speaker: Task;
}

interface Linked {
  at: CrewConnection;
  c: SavedConnection;
}

const isOn = (at: CrewConnection): boolean => [at.read, at.change, ...Object.values(at.tools)].some((l) => l !== "off");
export const usesServices = (crew: Pick<Crew, "connections">): boolean => crew.connections.some(isOn);

async function linked(crew: Crew): Promise<Linked[]> {
  const all = await Promise.all(crew.connections.filter(isOn).map(async (at) => ({ at, c: await connections.get(at.connectionId) })));
  return all.filter((l): l is Linked => l.c !== null);
}

/** Their names, for what an agent is told when its session begins. */
export const serviceNames = async (crew: Crew): Promise<string[]> => (await linked(crew)).map((l) => l.c.name);

const SAYS: Record<ConnectionLevel, string> = { off: "off", ask: "the user is asked each time", allowed: "allowed" };
export const levelsText = (at: CrewConnection): string => `tools that read: ${SAYS[at.read]}; tools that change something: ${SAYS[at.change]}`;

/** Ask it for its tools when they are not known, are old, or the last try failed. */
async function upToDate(l: Linked): Promise<Linked> {
  if (l.c.state === "ready") {
    if (Date.now() - (l.c.checkedAt ?? 0) > STALE_MS) void checkConnection(l.c.id);
    return l;
  }
  // The user may have turned it on since.
  return lookAgain(l);
}

/** One that hangs holds nobody up. */
async function lookAgain(l: Linked): Promise<Linked> {
  const now = await Promise.race([checkConnection(l.c.id), Bun.sleep(waitMs ?? ANSWER_MS).then(() => null)]);
  return now ? { ...l, c: now } : l;
}

const named = (list: readonly Linked[], name: string): Linked | undefined => {
  const key = name.toLowerCase();
  return list.find((l) => l.c.name.toLowerCase() === key) ?? list.find((l) => l.c.service === key);
};

const NONE = "No service is connected to this project. The user can connect one in the project's Setup, under MCP servers.";
const firstLine = (s: string): string => {
  const line = s.trim().split("\n", 1)[0]!;
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
};
const usable = ({ at, c }: Linked): SavedConnectionTool[] => c.tools.filter((t) => connectionLevelOf(at, t) !== "off");
/** Why it can't be used, without the words of its server, which the user sees in the app. */
export const notReady = (c: SavedConnection): string =>
  c.state === "sign-in" ? "the user has to sign in first, in the project's Setup" : c.state === "failed" ? "it can't be reached; the project's Setup says why" : "it has not answered yet";

export async function findServiceTools(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  let list = await linked(crew);
  if (list.length === 0) return toolText(NONE);
  const service = text(args.service, "service");
  const search = text(args.search, "search")?.toLowerCase().split(/\s+/);
  const names = args.tools === undefined || args.tools === null ? null : [args.tools].flat().map(String);
  if (service) {
    const one = named(list, service);
    if (!one) return toolText(`no service "${service}" is connected; there is: ${list.map((l) => l.c.name).join(", ")}`, true);
    list = [one];
  }
  list = await Promise.all(list.map(upToDate));
  const detailed = service !== undefined || search !== undefined || names !== null;
  const matches = (t: SavedConnectionTool): boolean =>
    (!names || names.includes(t.name)) && (!search || search.every((w) => `${t.name} ${t.description}`.toLowerCase().includes(w)));
  const parts: string[] = [];
  let room = ANSWER_CHARS;
  for (const l of list) {
    const tools = usable(l).filter(matches);
    if (detailed && tools.length === 0 && list.length > 1) continue;
    parts.push(`Service: ${l.c.name}. ${levelsText(l.at)}${l.c.state === "ready" ? "" : `. ${notReady(l.c)}`}`);
    const full: string[] = [];
    const rest: string[] = [];
    for (const t of tools) {
      const level = connectionLevelOf(l.at, t);
      const text = `${t.name} (${t.reads ? "reads" : "changes something"}, ${SAYS[level]})\n${t.description}\narguments: ${JSON.stringify(t.schema)}`;
      if (detailed && text.length < room) {
        room -= text.length;
        full.push(text);
      } else rest.push(`${t.name}: ${firstLine(t.description)}`);
    }
    const lines = [...full, ...(rest.length > 0 ? [`${full.length > 0 ? "Name these with `tools` to see what they take:\n" : ""}${rest.join("\n")}`] : [])];
    parts.push(lines.length > 0 ? fenced(lines.join("\n\n"), "service") : "(no tool matches)");
  }
  if (parts.length === 0) return toolText(`no tool matches; without arguments \`${SERVICE_TOOLS.find.name}\` shows them all`);
  if (!detailed) parts.push(`Ask again with \`service\`, \`search\` or \`tools\` to see what a tool takes, then use it with \`${SERVICE_TOOLS.use.name}\`.`);
  return toolText(parts.join("\n\n"));
}

// ── using one ───────────────────────────────────────────────────────────────

interface Open {
  answer: Promise<ToolAnswer>;
  /** The user has not said yet whether it may. */
  asking: boolean;
  /** Nobody waits for the answer: it is kept for a while for whoever asks again. */
  forget: ReturnType<typeof setTimeout> | null;
}

/** Calls under way, or done and not fetched, by who asked for exactly what. An agent whose harness gave up waiting asks again and gets the answer, and nothing is done twice. */
const open = new Map<string, Open>();
const KEEP_MS = 15 * 60_000;
/** Only a test sets it. What other modules export is read when it is used: whoever loads one of them first comes here before it is done. */
let waitMs: number | undefined;
export const __testing = { setWait: (ms?: number) => void (waitMs = ms) };

/** The question went with the turn it was asked in. Whoever asks again gets a new one. */
function gone(key: string): ToolAnswer {
  open.delete(key);
  return toolText("Not done: your turn ended before the user answered. Ask again if it is still needed.", true);
}

/** The same whatever order an agent writes its arguments in. */
const stable = (v: unknown): string =>
  isRecord(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : Array.isArray(v) ? `[${v.map(stable).join(",")}]` : (JSON.stringify(v) ?? "null");

/** What it would do, for the user. */
export function argumentLines(args: Record<string, unknown>): string {
  const lines = Object.entries(args).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v, null, 2)}`);
  return lines.length > 0 ? lines.join("\n") : "Without anything to go with it.";
}

type Said = "yes" | "no" | "gone";

async function mayUse(l: Linked, tool: SavedConnectionTool, args: Record<string, unknown>, { speaker }: ServiceUser, crew: Crew, key: string, outside: boolean): Promise<Said> {
  const run = await runs.latestForTask(speaker.id);
  if (!run) return "gone";
  const { answer } = registerFxPermission({
    taskId: speaker.id,
    runId: run.id,
    harness: "browser",
    mode: "ask",
    toolCall: { toolCallId: `service:${key}`, title: `${l.c.name}: ${tool.name}${outside ? " (it has read text from outside)" : ""}`, rawInput: argumentLines(args) },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      ...(outside ? [] : [{ optionId: "always", name: "Always allow in this project", kind: "allow_always" }]),
      { optionId: "reject", name: "Don't allow", kind: "reject_once" },
    ],
  });
  const said = await answer;
  if (!("optionId" in said)) return "gone";
  if (said.optionId === "always" && !outside && (await op("connection.setTool", [crew.id, l.c.id, tool.name, "allowed"]))) void announceCrew(crew.id);
  return said.optionId === "allow" || said.optionId === "always" ? "yes" : "no";
}

/** What a service answered, as an agent gets it: its words marked as such, its pictures as they are. */
function answerOf(name: string, got: Awaited<ReturnType<typeof callConnection>>, before: string | null): ToolAnswer {
  const words: string[] = [];
  const images: ToolAnswer["content"] = [];
  for (const raw of got.content) {
    if (!isRecord(raw)) continue;
    const { type } = raw;
    if (type === "text") words.push(String(raw.text ?? ""));
    else if (type === "image" && typeof raw.data === "string" && images.length < MAX_IMAGES && raw.data.length <= IMAGE_CHARS) images.push({ type: "image", data: raw.data, mimeType: String(raw.mimeType ?? "image/png") });
    else if (type === "resource_link") words.push(`${String(raw.name ?? "")} ${String(raw.uri ?? "")}`.trim());
    else if (type === "resource" && isRecord(raw.resource)) words.push(typeof raw.resource.text === "string" ? raw.resource.text : `(a file: ${String(raw.resource.uri ?? "")})`);
    else words.push(`(${String(type)} that can't be shown here)`);
  }
  if (words.length === 0 && got.structured !== undefined) words.push(JSON.stringify(got.structured));
  const all = words.join("\n\n");
  const cut = all.length > ANSWER_CHARS ? `The answer has ${all.length} characters and these are the first ${ANSWER_CHARS}. Ask for less to see the rest.` : null;
  const said = all ? fenced(all.slice(0, ANSWER_CHARS), "service") : `${name} answered ${images.length > 0 ? "with a picture" : "nothing"}.`;
  return { content: [{ type: "text", text: [before, cut, said].filter(Boolean).join("\n\n") }, ...images], isError: got.isError };
}

/** Why the orchestrator or a task can't use it now, or the level that holds. Asked again after the user said yes: they may have changed the project meanwhile. */
function levelNow(crew: Crew | null, connectionId: string, tool: SavedConnectionTool, who: Task): { crew: Crew; level: Exclude<ConnectionLevel, "off"> } | { why: string } {
  if (!crew) return { why: "this project no longer exists" };
  if (who.crewLeadOf && crew.pausedAt !== null) return { why: "the user stopped everything; wait until they write to you" };
  const at = crew.connections.find((c) => c.connectionId === connectionId);
  const level = at ? connectionLevelOf(at, tool) : "off";
  return level === "off" ? { why: `the user turned \`${tool.name}\` off for this project` } : { crew, level };
}

async function perform(l: Linked, tool: SavedConnectionTool, args: Record<string, unknown>, crew: Crew, user: ServiceUser, key: string, level: ConnectionLevel, state: { asking: boolean }): Promise<ToolAnswer | null> {
  const { who } = user;
  // As for what is done in Git: text the user has not trusted may be what wants it.
  const outside = !tool.reads && (who.crewLeadOf ? crew.outside.length > 0 : worksOnOutside(who));
  if (level === "ask" || outside) {
    state.asking = true;
    const said = await mayUse(l, tool, args, user, crew, key, outside);
    state.asking = false;
    if (said === "gone") return null;
    if (said === "no") return toolText("Not done: the user said no. Go on without it, and don't ask for the same again.", true);
    const now = levelNow(await crews.get(crew.id), l.c.id, tool, who);
    if ("why" in now) return toolText(`Not done: ${now.why}.`, true);
  }
  const c = await connections.get(l.c.id);
  if (!c) return toolText("Not done: the user removed this service.", true);
  const got = await callConnection(c, tool.name, args).catch((e: unknown) => {
    if (e instanceof CallFailed && e.words !== null) return { content: [{ type: "text", text: e.words }], isError: true };
    throw e;
  });
  return answerOf(c.name, got, await outsideNote(c, crew.id, who));
}

/** Told to a task with such a text: it goes on, and what it changes waits. */
const OUTSIDE_FOR_TASK = "Others may have written this, so it counts as text from outside. From now on the user looks at what you do in Git and what you change in a service before it is done.";

/** Notes that somebody gets what a service says, before they do, and what they have to know about it. */
async function outsideNote(c: SavedConnection, crewId: string, who: Task): Promise<string | null> {
  if ((await crews.get(crewId))?.connections.find((x) => x.connectionId === c.id)?.trusted) return null;
  if (who.crewLeadOf) return (await noteOutside(crewId, [{ label: `What ${c.name} says`, url: null, taskId: null, text: saysOf(c.id) }])) ? OUTSIDE_WAITS : null;
  await op("crew.workedOnOutside", [who.id, "itself"]);
  return OUTSIDE_FOR_TASK;
}

export async function useServiceTool(args: Record<string, unknown>, crew: Crew, user: ServiceUser): Promise<ToolAnswer> {
  try {
    const [service, name] = [text(args.service, "service"), text(args.tool, "tool")];
    if (!service || !name) return refuse("service and tool are required");
    const given = args.arguments ?? {};
    if (!isRecord(given)) return refuse("arguments must be an object");
    const list = await linked(crew);
    if (list.length === 0) return toolText(NONE, true);
    let l = named(list, service) ?? refuse(`no service "${service}" is connected; there is: ${list.map((x) => x.c.name).join(", ")}`);
    if (l.c.state !== "ready" || !l.c.tools.some((t) => t.name === name)) {
      l = await lookAgain(l);
    }
    if (l.c.state !== "ready") return refuse(notReady(l.c));
    const tool = l.c.tools.find((t) => t.name === name) ?? refuse(`${l.c.name} has no tool "${name}"; \`${SERVICE_TOOLS.find.name}\` shows them`);
    const key = createHash("sha256").update([user.speaker.id, l.c.id, name, stable(given)].join("\0")).digest("hex").slice(0, 32);
    let mine = open.get(key);
    if (!mine) {
      const now = levelNow(crew, l.c.id, tool, user.who);
      if ("why" in now) return refuse(now.why);
      const state = { asking: false };
      const answer = perform(l, tool, given, crew, user, key, now.level, state).then(
        (a) => a ?? gone(key),
        (e) => {
          if (e instanceof CallFailed) return toolText(`${e.message}.`, true);
          throw e;
        },
      );
      const made: Open = { answer, forget: null, get asking() { return state.asking; } };
      open.set(key, made);
      const over = () => {
        if (open.get(key) === made) made.forget = setTimeout(() => open.get(key) === made && open.delete(key), KEEP_MS);
      };
      answer.then(over, () => open.delete(key));
      mine = made;
    }
    const got = await Promise.race([mine.answer, Bun.sleep(waitMs ?? ANSWER_MS).then(() => null)]);
    if (!got) {
      return toolText(
        mine.asking
          ? "The user is asked whether this may be done and has not answered yet. Use the tool again with the same arguments to wait on, or go on with something else and come back to it."
          : `${l.c.name} is still at work on it. Use the tool again with the same arguments to wait on.`,
      );
    }
    if (open.get(key) === mine) open.delete(key);
    if (mine.forget) clearTimeout(mine.forget);
    return got;
  } catch (e) {
    if (e instanceof Refusal) return toolText(`Not done: ${e.message.replace(/\.$/, "")}.`, true);
    throw e;
  }
}
