import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AgetorClient } from "../api-client.ts";
import { getClient, type Flags } from "../context.ts";
import { c, errln, out, printJson, table } from "../output.ts";
import { flagValue } from "../args.ts";
import { usageError } from "../usage.ts";
import { cmdFolders } from "./folders.ts";
import { parseRepoSpec } from "./add.ts";
import { labeledLines } from "./bundle.ts";
import { cmdAnswer } from "./answer.ts";
import { cmdLogs } from "./logs.ts";
import { discoveredExtensionNames, filterUnresolvedRefs, warnUnresolvedRefs } from "../at-warn.ts";
import { resolveRefs, splitRefFlags, warnMissingRefs } from "../refs.ts";
import { asProfileError, matchAgentProfileRef, normalizeSkillName } from "../../shared/agent-profile.ts";
import { CREW_AUTONOMY, EARLIER_TASKS_NAME, matchCrewRef, type Crew, type CrewAutonomy, type CrewLeadPick, type CrewNote, type CrewPatch } from "../../shared/crew.ts";
import { actionText, askerText } from "../../shared/crew-lead.ts";
import { CONNECTION_LEVEL_LABEL } from "../../shared/connections.ts";
import { GIT_GRANT_TEXT, GIT_GRANTS, GIT_LEVEL_LABEL } from "../../shared/crew-git.ts";
import { matchPipelineRef } from "../../shared/pipeline.ts";
import type { Task } from "../../shared/types.ts";
import { appendReferences } from "../../shared/refs.ts";
import { escapeControlChars, escapeFreeText } from "../../shared/terminal-text.ts";

/** Whether an argument is written as a path, so `add .` and `rm ~/shop` still
 *  read as the saved folders `agetor projects` was about before v2. */
export function looksLikePath(arg: string): boolean {
  if (/^(\.{1,2}|~)([/\\]|$)/.test(arg) || path.isAbsolute(arg)) return true;
  return /[/\\]/.test(arg) && existsSync(path.resolve(arg));
}

/** v2 projects ("crews" in code, docs/architecture/crews.md). */
export async function cmdProjects(args: string[], flags: Flags): Promise<void> {
  const sub = args[0] ?? "ls";
  const ref = args[1];

  // What `agetor projects` did before v2. Adding a folder and listing its
  // branches still work here; taking one away doesn't, because the same words
  // now mean deleting a project.
  if (sub === "branches" || (sub === "add" && ref !== undefined && looksLikePath(ref))) {
    errln(c.yellow(`note: this moved to 'agetor folders ${sub}'`));
    return cmdFolders(args, flags);
  }

  switch (sub) {
    case "ls":
    case "list": {
      const all = args.includes("--all");
      const crews = (await (await getClient(flags)).listCrews()).filter((crew) => all || crew.archivedAt === null);
      if (flags.json) return printJson(crews);
      if (crews.length === 0) return out(c.dim("no projects yet: agetor projects add <name> --folder <path>"));
      out(table(
        ["id", "name", "folders", "pipelines", "profiles", "skills"],
        crews.map((crew) => [
          c.dim(crew.id.slice(0, 8)),
          c.bold(safe(crew.name)) + (crew.archivedAt === null ? "" : c.dim(" (archived)")),
          ...[crew.folders, crew.pipelines, crew.agents, crew.skills].map((list) => String(list.length)),
        ]),
      ));
      return;
    }
    case "show": {
      if (!ref) throw usageError("projects");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, ref);
      if (flags.json) return printJson(crew);
      for (const line of await showLines(client, crew)) out(line);
      return;
    }
    case "add": {
      if (!ref || ref.startsWith("-")) throw usageError("projects add");
      const change = parseChange(args.slice(2), "projects add");
      if (change.name !== undefined || Object.values(change.remove).some((list) => list.length > 0)) throw usageError("projects add");
      const client = await getClient(flags);
      const crew = await client.createCrew({ name: ref, ...(await applyChange(client, null, change)) });
      if (flags.json) return printJson(crew);
      out(`${c.green("✓")} created project ${c.bold(safe(crew.name))} ${c.dim(crew.id.slice(0, 8))}`);
      if (crew.folders.length === 0) {
        // Before v2 this added a folder, which was often named without a path.
        const here = existsSync(path.resolve(ref)) ? escapeControlChars(`.${path.sep}${ref}`) : "<path>";
        out(c.dim(`  give it a folder: agetor projects edit ${crew.id.slice(0, 8)} --folder ${/\s/.test(here) ? `"${here}"` : here}`));
      }
      return;
    }
    case "edit": {
      if (!ref || ref.startsWith("-") || args.length < 3) throw usageError("projects edit");
      const change = parseChange(args.slice(2), "projects edit");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, ref);
      const updated = await client.updateCrew(crew.id, await applyChange(client, crew, change));
      if (flags.json) return printJson(updated);
      out(`${c.green("✓")} updated project ${c.bold(safe(updated.name))}`);
      return;
    }
    case "say": {
      const { refPaths, rest } = splitRefFlags(args.slice(1));
      const message = rest.slice(1).join(" ").trim();
      if (!rest[0] || (!message && refPaths.length === 0)) throw usageError("projects say");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, rest[0]);
      const refs = resolveRefs(refPaths);
      warnMissingRefs(refs);
      const sent = await client.sendCrewMessage(crew.id, refs.length > 0 ? appendReferences(message, refs) : message);
      if (flags.json) return printJson(sent);
      if (sent.unresolvedRefs?.length) {
        const extensionNames = await discoveredExtensionNames(client, await client.getTask(sent.taskId));
        warnUnresolvedRefs(filterUnresolvedRefs(sent.unresolvedRefs, { extensionNames }));
      }
      out(`${c.green("→")} sent to the orchestrator of ${c.bold(safe(crew.name))}`);
      out(c.dim(`  read the answer: agetor projects chat ${crew.id.slice(0, 8)}`));
      return;
    }
    case "chat": {
      if (!ref || ref.startsWith("-")) throw usageError("projects chat");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, ref);
      const lead = await leadOf(client, crew);
      await cmdLogs([lead.id, ...args.slice(2)], flags);
      if (!flags.json && lead.pendingInteractionCount > 0) out(c.yellow(`? it asked you something: agetor projects answer ${crew.id.slice(0, 8)}`));
      return;
    }
    case "answer": {
      if (!ref || ref.startsWith("-")) throw usageError("projects answer");
      const client = await getClient(flags);
      return cmdAnswer([(await leadOf(client, await resolveCrew(client, ref))).id, ...args.slice(2)], flags);
    }
    case "lead": {
      if (!ref || ref.startsWith("-")) throw usageError("projects lead");
      const choice: { agent?: string; model?: string; effort?: string } = {};
      for (let i = 2; i < args.length; i++) {
        const name = (["agent", "model", "effort"] as const).find((flag) => args[i] === `--${flag}`);
        if (!name) throw usageError("projects lead");
        choice[name] = flagValue(args, ++i, `--${name}`);
      }
      const client = await getClient(flags);
      const { id } = await resolveCrew(client, ref);
      const chosen = Object.keys(choice).length > 0;
      const lead = chosen ? await client.chooseCrewLead(id, choice) : await leadOf(client, await resolveCrew(client, id));
      const { leadNext } = await resolveCrew(client, id);
      const next = leadNext?.agent === lead.agent ? null : leadNext;
      if (flags.json) return printJson({ agent: lead.agent, model: lead.model, effort: lead.effort, next });
      const who = (p: CrewLeadPick): string => safe([p.agent, p.model, p.effort].filter(Boolean).join(" · "));
      out(`${chosen ? `${c.green("✓")} ` : ""}${who(lead)}${next ? c.dim(`, and ${who(next)} once this turn has ended`) : ""}`);
      return;
    }
    case "notes": {
      if (!ref || ref.startsWith("-")) throw usageError("projects notes");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, ref);
      const [what, ...rest] = args.slice(2);
      if (what === undefined) {
        if (flags.json) return printJson(crew.notes);
        if (crew.notes.length === 0) return out(c.dim("no notes yet"));
        for (const note of crew.notes) out(noteLine(note));
        return;
      }
      const words = rest.join(" ").trim();
      if (what === "add" && words) {
        const note = await client.writeCrewNote(crew.id, crypto.randomUUID().slice(0, 8), words);
        if (flags.json) return printJson(note);
        return out(`${c.green("✓")} noted ${c.dim(note.id)}`);
      }
      const known = crew.notes.find((note) => note.id === rest[0]);
      if ((what === "edit" && rest.length > 1) || (what === "rm" && rest.length === 1)) {
        if (!known) throw new Error(`"${safe(rest[0]!)}" is no note of "${safe(crew.name)}": agetor projects notes ${crew.id.slice(0, 8)}`);
        if (what === "rm") {
          await client.deleteCrewNote(crew.id, known.id);
          if (flags.json) return printJson({ removed: known.id });
          return out(`${c.red("✗")} took the note away`);
        }
        const note = await client.writeCrewNote(crew.id, known.id, rest.slice(1).join(" "));
        if (flags.json) return printJson(note);
        return out(`${c.green("✓")} changed the note`);
      }
      throw usageError("projects notes");
    }
    case "stop": {
      if (!ref || ref.startsWith("-") || args.length > 2) throw usageError("projects stop");
      const client = await getClient(flags);
      const crew = await resolveCrew(client, ref);
      const { stopped } = await client.stopCrew(crew.id);
      if (flags.json) return printJson({ stopped });
      out(`${c.green("✓")} stopped ${stopped} task${stopped === 1 ? "" : "s"} of ${c.bold(safe(crew.name))}`);
      if (!crew.leadOff && crew.archivedAt === null) out(c.dim("  its orchestrator does nothing until you write to it"));
      return;
    }
    case "archive":
    case "unarchive": {
      if (!ref) throw usageError("projects");
      const client = await getClient(flags);
      const crew = await client.updateCrew((await resolveCrew(client, ref)).id, { archived: sub === "archive" });
      if (flags.json) return printJson(crew);
      out(`${c.green("✓")} ${sub}d project ${c.bold(safe(crew.name))}`);
      return;
    }
    case "rm":
    case "remove":
    case "delete": {
      const target = args.slice(1).find((a) => !a.startsWith("-"));
      if (!target) throw usageError("projects");
      if (looksLikePath(target)) {
        throw new Error(`'agetor projects rm' now deletes a project. To take a folder off the list: agetor folders rm ${target}`);
      }
      const client = await getClient(flags);
      const crew = await resolveCrew(client, target);
      if (!flags.json && !args.includes("--yes") && !args.includes("-y")) {
        out(c.yellow(`refusing to delete without --yes. Would delete project "${safe(crew.name)}". Its tasks go to ${EARLIER_TASKS_NAME}.`));
        process.exitCode = 1;
        return;
      }
      await client.deleteCrew(crew.id);
      if (flags.json) return printJson({ removed: crew.id });
      out(`${c.red("✗")} deleted project ${c.bold(safe(crew.name))}. Its tasks go to ${EARLIER_TASKS_NAME}.`);
      return;
    }
    default:
      throw new Error(`unknown projects subcommand: ${sub} (use ls | show | say | chat | answer | lead | notes | stop | add | edit | archive | unarchive | rm)`);
  }
}

async function leadOf(client: AgetorClient, crew: Crew): Promise<Task> {
  const lead = (await client.listTasks()).find((task) => task.crewLeadOf === crew.id);
  if (!lead) throw new Error(`nothing was said in "${safe(crew.name)}" yet: agetor projects say ${crew.id.slice(0, 8)} <message>`);
  return lead;
}

/** A note behind its id, which `edit` and `rm` take. */
const noteLine = (note: CrewNote): string => `${c.dim(note.id)}  ${escapeFreeText(note.text)}${note.byLead ? c.dim("  (the orchestrator)") : ""}`;

const safe = (s: string): string => escapeControlChars(s);

export async function resolveCrew(client: AgetorClient, ref: string): Promise<Crew> {
  const crews = await client.listCrews();
  const match = matchCrewRef(crews, ref);
  if ("crew" in match) return match.crew;
  // The short id `ls` prints.
  const byPrefix = ref.trim().length >= 4 ? crews.filter((crew) => crew.id.startsWith(ref.trim())) : [];
  if (byPrefix.length === 1) return byPrefix[0]!;
  const names = crews.map((crew) => safe(crew.name)).join(", ");
  throw new Error(`${safe(match.error)}${names ? ` (projects: ${names})` : ""}`);
}

const LISTS = ["folder", "skill", "pipeline", "profile"] as const;
type ListFlag = (typeof LISTS)[number];
const emptyLists = (): Record<ListFlag, string[]> => ({ folder: [], skill: [], pipeline: [], profile: [] });

interface Change {
  name?: string;
  instructions?: string;
  leadOff?: boolean;
  autonomy?: CrewAutonomy;
  add: Record<ListFlag, string[]>;
  remove: Record<ListFlag, string[]>;
}

/** An unknown flag stops the command: a typo would otherwise save a project
 *  without what was meant. */
function parseChange(args: string[], usage: string): Change {
  const change: Change = { add: emptyLists(), remove: emptyLists() };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const list = LISTS.find((name) => flag === `--${name}` || flag === `--no-${name}`);
    if (list) (flag.startsWith("--no-") ? change.remove : change.add)[list].push(flagValue(args, ++i, flag));
    else if (flag === "--name") change.name = flagValue(args, ++i, flag);
    else if (flag === "--instructions") change.instructions = flagValue(args, ++i, flag);
    else if (flag === "--orchestrator") {
      const state = flagValue(args, ++i, flag);
      if (state !== "on" && state !== "off") throw usageError(usage);
      change.leadOff = state === "off";
    } else if (flag === "--autonomy") {
      const state = flagValue(args, ++i, flag);
      const autonomy = CREW_AUTONOMY.find((a) => a === state);
      if (!autonomy) throw usageError(usage);
      change.autonomy = autonomy;
    } else if (flag === "--instructions-file") {
      const file = flagValue(args, ++i, flag, true);
      change.instructions = readFileSync(file === "-" ? 0 : file, "utf8");
    } else throw usageError(usage);
  }
  return change;
}

/** The new lists: what the project has, without what is taken out, and with
 *  what is added at the end. A folder that is named again only gets its new
 *  branch, and a pipeline or profile keeps the text it has in this project. */
async function applyChange(client: AgetorClient, crew: Crew | null, { name, instructions, leadOff, autonomy, add, remove }: Change): Promise<CrewPatch> {
  const patch: CrewPatch = {
    ...(name !== undefined ? { name } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(leadOff !== undefined ? { leadOff } : {}),
    ...(autonomy !== undefined ? { autonomy } : {}),
  };
  const changes = (list: ListFlag): boolean => add[list].length + remove[list].length > 0;
  const missing = (what: string, which: string): Error => new Error(`${what} "${safe(which)}" is not in this project`);

  if (changes("folder")) {
    const folders = new Map((crew?.folders ?? []).map((f) => [f.path, f]));
    for (const typed of remove.folder) if (!folders.delete(path.resolve(typed))) throw missing("folder", typed);
    for (const typed of add.folder) {
      const { path: dir, baseRef } = parseRepoSpec(typed);
      const abs = path.resolve(dir);
      folders.set(abs, { path: abs, base: baseRef ?? folders.get(abs)?.base ?? null });
    }
    patch.folders = [...folders.values()];
  }
  if (changes("skill")) {
    const skills = new Set(crew?.skills);
    for (const typed of remove.skill) if (!skills.delete(normalizeSkillName(typed))) throw missing("skill", typed);
    for (const typed of add.skill) skills.add(normalizeSkillName(typed) || typed);
    patch.skills = [...skills];
  }
  if (changes("pipeline")) {
    const all = await client.listPipelines();
    const idOf = (ref: string): string => {
      const match = matchPipelineRef(all, ref);
      if (!match.ok) throw new Error(match.error);
      return match.pipeline.id;
    };
    const pipelines = new Map((crew?.pipelines ?? []).map((p) => [p.pipelineId, p]));
    for (const typed of remove.pipeline) if (!pipelines.delete(idOf(typed))) throw missing("pipeline", typed);
    for (const pipelineId of add.pipeline.map(idOf)) if (!pipelines.has(pipelineId)) pipelines.set(pipelineId, { pipelineId, purpose: null, leadReviews: false });
    patch.pipelines = [...pipelines.values()];
  }
  if (changes("profile")) {
    const all = await client.listAgentProfiles();
    const idOf = (ref: string): string => {
      const match = matchAgentProfileRef(all, ref);
      if ("error" in match) throw new Error(asProfileError(match.error));
      return match.profile.id;
    };
    const agents = new Map((crew?.agents ?? []).map((a) => [a.profileId, a]));
    for (const typed of remove.profile) if (!agents.delete(idOf(typed))) throw missing("profile", typed);
    for (const profileId of add.profile.map(idOf)) if (!agents.has(profileId)) agents.set(profileId, { profileId, purpose: null });
    patch.agents = [...agents.values()];
  }
  return patch;
}

const CUSTOM_LINE: Record<Crew["customPipelines"], string> = {
  allowed: "its orchestrator can put them together",
  ask: "its orchestrator can put them together, and you start the task",
  off: "off",
};

const FOLLOW_LINE: Record<Crew["follow"], string> = {
  act: "its tasks go on when something happens there",
  tell: "you are told when something happens there",
  off: "nobody looks at them",
};

async function showLines(client: AgetorClient, crew: Crew): Promise<string[]> {
  const [pipelines, profiles, connections] = await Promise.all([client.listPipelines(), client.listAgentProfiles(), crew.connections.length > 0 ? client.listConnections() : []]);
  const attached = (name: string | undefined, id: string, own: string | undefined, here: string | null): string => {
    const purpose = (here ?? own ?? "").trim().split(/[\r\n]/)[0]!;
    return safe(name ?? id) + (purpose ? c.dim(`: ${safe(purpose)}`) : "");
  };
  const list = (label: string, rows: string[]): string[] =>
    rows.length === 0 ? [`  ${c.dim(`${label}:`)} ${c.dim("none")}`] : [`  ${c.dim(`${label}:`)}`, ...rows.map((row) => `    ${row}`)];
  return [
    `${c.bold(safe(crew.name))}  ${c.dim(crew.id)}${crew.archivedAt === null ? "" : c.yellow("  archived")}`,
    ...labeledLines("instructions", crew.instructions),
    ...list("folders", crew.folders.map((f) => safe(f.path) + (f.base ? c.dim(` from ${safe(f.base)}`) : ""))),
    ...list("skills", crew.skills.map(safe)),
    ...(crew.connections.length === 0 ? [] : list("MCP servers", crew.connections.map((entry) => {
      const connection = connections.find((x) => x.id === entry.connectionId);
      return safe(connection?.name ?? entry.connectionId) + c.dim(` (reading ${CONNECTION_LEVEL_LABEL[entry.read].toLowerCase()}, changing ${CONNECTION_LEVEL_LABEL[entry.change].toLowerCase()})`)
        + (!connection || connection.state === "ready" ? "" : c.yellow(connection.state === "sign-in" ? " not signed in" : connection.state === "failed" ? " can't be reached" : ""));
    }))),
    ...list("pipelines", crew.pipelines.map((entry) => {
      const pipeline = pipelines.find((p) => p.id === entry.pipelineId);
      return attached(pipeline?.name, entry.pipelineId, pipeline?.purpose, entry.purpose) + (entry.leadReviews ? c.dim(" (its orchestrator decides the reviews)") : "");
    })),
    ...list("profiles", crew.agents.map((entry) => {
      const profile = profiles.find((p) => p.id === entry.profileId);
      return attached(profile?.name, entry.profileId, profile?.purpose, entry.purpose);
    })),
    ...list("notes", crew.notes.map(noteLine)),
    `  ${c.dim("orchestrator:")} ${crew.leadOff ? "off, its tasks are on a board" : "on"}`,
    `  ${c.dim("tasks it makes:")} ${crew.autonomy === "run" ? "start by themselves" : "wait for you to start them"}`,
    `  ${c.dim("custom pipelines:")} ${CUSTOM_LINE[crew.customPipelines]}`,
    `  ${c.dim("tasks at once:")} ${crew.maxParallel ?? "no limit"}`,
    `  ${c.dim("started since you wrote:")} ${crew.leadStarts}${crew.maxStarts === null ? "" : ` of ${crew.maxStarts}`}`,
    ...(crew.maxRetries === null ? [] : [`  ${c.dim("tries of one task:")} ${crew.maxRetries} without a message from you`]),
    ...(crew.maxAgents === null ? [] : [`  ${c.dim("Agents in one task:")} ${crew.maxAgents}`]),
    ...(crew.quotaReserve === null ? [] : [`  ${c.dim("quota kept free:")} ${crew.quotaReserve}%`]),
    `  ${c.dim("Git:")} ${GIT_GRANTS.map((g) => `${GIT_GRANT_TEXT[g].label.toLowerCase()} ${c.dim(GIT_LEVEL_LABEL[crew.git[g]].toLowerCase())}`).join(", ")}`,
    `  ${c.dim("pull requests:")} ${crew.git.read === "off" ? "nobody looks at them, reading is off" : FOLLOW_LINE[crew.follow]}`,
    ...(crew.follow !== "act" || crew.maxRounds === null ? [] : [`  ${c.dim("rounds with a bot:")} ${crew.maxRounds} without a word from a person`]),
    ...(crew.trustedAuthors.length === 0 ? [] : [`  ${c.dim("people you always trust:")} ${crew.trustedAuthors.map((a) => safe(a.name)).join(", ")}`]),
    ...(crew.pausedAt === null ? [] : [c.yellow(`  stopped: its orchestrator waits for you to write to it`)]),
    ...(crew.outside.length === 0 ? [] : [
      c.yellow("  read from outside, and not trusted yet (only the app can do that):"),
      ...crew.outside.map((o) => `    ${safe(o.label)}${o.url ? c.dim(` ${safe(o.url)}`) : ""}`),
    ]),
    ...(crew.actions.length === 0 ? [] : [
      c.yellow("  this waits for your OK (only the app can give it):"),
      ...crew.actions.map((a) => `    ${safe(`${askerText(a)} wants to ${actionText(a)}`)}`),
    ]),
  ];
}
