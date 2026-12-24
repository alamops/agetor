/**
 * The orchestrator of a v2 project (docs/architecture/crew-lead.md): a hidden
 * task that runs in a folder of its own and only reads. It is made with the
 * project's first message, follows the project's name and archive, and goes
 * with it. Nothing else starts, archives or deletes it.
 */
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "../../shared/crew.ts";
import { CREW_LEAD_MODE, isCrewLeadKind } from "../../shared/crew-lead.ts";
import { DEFAULT_MODEL, type Task } from "../../shared/types.ts";
import { TRUST_SOURCE_RAN_HERE } from "../claude-trust.ts";
import { crews, harnesses, runs, tasks, trust } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import {
  archiveTask,
  createTask,
  defaultEffortFor,
  deleteTask,
  hasSessionToContinue,
  isTaskRunLive,
  restartClaudeSession,
  sendInput,
  startTask,
  unarchiveTask,
} from "../orchestrator.ts";

/** Which harness leads a project, with which model and effort. Free to choose until it has run. */
export interface LeadChoice {
  agent?: string;
  model?: string;
  effort?: string | null;
}

export interface LeadMessage extends LeadChoice {
  text: string;
  /** The person typed it in the app or on the phone. */
  typed?: boolean;
}

export type LeadRefusal = { ok: false; status: 400 | 404 | 409; error: string; code?: string };
export type LeadMessageResult = { ok: true; taskId: string; runId: string; pending?: true; unresolvedRefs?: string[] } | LeadRefusal;

const refused = (status: 400 | 404 | 409, error: string, code?: string): LeadRefusal => ({ ok: false, status, error, ...(code ? { code } : {}) });

/** One write at a time for each project, so two first ones can't both make its orchestrator. */
const locks = new Map<string, Promise<unknown>>();

function oneAtATime<T>(crewId: string, run: () => Promise<T>): Promise<T> {
  const next = (locks.get(crewId) ?? Promise.resolve()).then(run, run);
  const tail = next.catch(() => {});
  locks.set(crewId, tail);
  void tail.then(() => {
    if (locks.get(crewId) === tail) locks.delete(crewId);
  });
  return next;
}

const folderOf = (crewId: string): string => join(dataDir, "crews", crewId);

/** The harness a project starts with when nobody chose one: Claude Code, else the first that is on and can lead. */
async function defaultHarness(): Promise<string | null> {
  const usable = (await harnesses.list()).filter((h) => h.enabled && isCrewLeadKind(h.kind));
  return (usable.find((h) => h.id === "claude-code") ?? usable[0])?.id ?? null;
}

/** Null when `agent` can lead a project, else why not. */
async function cannotLead(agent: string): Promise<string | null> {
  const harness = await harnesses.getByIdOrKind(agent);
  if (!harness) return `unknown harness "${agent}"`;
  return isCrewLeadKind(harness.kind) ? null : `${harness.label} can't lead a project yet: choose Claude Code or Codex`;
}

async function createLead(crew: Crew, message: LeadChoice & { text?: string }): Promise<{ task: Task } | { error: string }> {
  const agent = message.agent ?? (await defaultHarness());
  if (!agent) return { error: "turn on Claude Code or Codex in Settings: one of them has to lead the project" };
  const problem = await cannotLead(agent);
  if (problem) return { error: problem };
  const folder = folderOf(crew.id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  // Agetor made this folder and it is empty: nobody has to be asked whether to trust it.
  await trust.add([realpathSync(folder)], TRUST_SOURCE_RAN_HERE);
  return createTask(
    {
      title: crew.name,
      prompt: message.text ?? "",
      workdir: folder,
      isolation: "none",
      agent,
      mode: CREW_LEAD_MODE,
      ...(message.model ? { model: message.model } : {}),
      ...(message.effort ? { effort: message.effort } : {}),
    },
    { leadOf: crew.id },
  );
}

/** What the message asks to change on an orchestrator that exists. Free until it has run; from then on it keeps its harness. */
async function applyChoice(lead: Task, choice: LeadChoice): Promise<LeadRefusal | null> {
  const moves = choice.agent !== undefined && choice.agent !== lead.agent;
  const agent = moves ? choice.agent! : lead.agent;
  const next = { agent, model: lead.model, effort: lead.effort, speed: lead.speed };
  const kind = moves || choice.model !== undefined ? (await harnesses.getByIdOrKind(agent))?.kind : undefined;
  // The ids of one harness mean nothing to another: it starts from its own defaults.
  if (moves && kind) Object.assign(next, { model: DEFAULT_MODEL[kind], speed: "off" });
  if (choice.model !== undefined) next.model = choice.model;
  if (choice.effort !== undefined) next.effort = choice.effort;
  else if (kind && next.model && (moves || next.model !== lead.model)) next.effort = defaultEffortFor(kind, next.model, agent);
  if (!moves && next.model === lead.model && next.effort === lead.effort) return null;
  if ((await runs.latestForTask(lead.id)) !== null) {
    return refused(409, "this orchestrator has started already: its harness stays, and its model and effort are changed on its task", "lead-started");
  }
  const problem = moves ? await cannotLead(agent) : null;
  if (problem) return refused(400, problem);
  await tasks.update(lead.id, next);
  return null;
}

/** The orchestrator of a project, made now when it has none yet, with `choice` applied. The chat needs it before the first
 *  message, for the draft in the box and what is picked beside it. */
export function openLead(crewId: string, choice: LeadChoice): Promise<{ ok: true; task: Task } | LeadRefusal> {
  return oneAtATime(crewId, async () => {
    const crew = await crews.get(crewId);
    if (!crew) return refused(404, "project not found");
    const lead = await tasks.leadOf(crewId);
    if (lead) {
      const problem = await applyChoice(lead, choice);
      return problem ?? { ok: true, task: (await tasks.get(lead.id))! };
    }
    if (crew.archivedAt !== null) return refused(409, `project "${crew.name}" is archived`, "archived");
    const made = await createLead(crew, choice);
    return "error" in made ? refused(400, made.error, "no-lead-harness") : { ok: true, task: made.task };
  });
}

/**
 * Send a message to a project's orchestrator. The first one makes it. One that
 * arrives with no conversation to continue (nothing ran yet, or the first run
 * failed before it had a session) starts one, with the brief in front.
 */
export function messageLead(crewId: string, message: LeadMessage): Promise<LeadMessageResult> {
  return oneAtATime(crewId, async () => {
    const crew = await crews.get(crewId);
    if (!crew) return refused(404, "project not found");
    if (crew.archivedAt !== null) return refused(409, `project "${crew.name}" is archived`, "archived");
    let lead = await tasks.leadOf(crewId);
    if (!lead) {
      const made = await createLead(crew, message);
      if ("error" in made) return refused(400, made.error);
      lead = made.task;
    } else {
      const problem = await applyChoice(lead, message);
      if (problem) return problem;
      const last = await runs.latestForTask(lead.id);
      if (last && ((await isTaskRunLive(lead.id)) || (await hasSessionToContinue(lead)))) {
        const sent = await sendInput(last.id, message.text, { bounded: true, ...(message.typed ? { typed: true } : {}) });
        if (!sent.delivered) return refused(409, sent.reason);
        return {
          ok: true,
          taskId: lead.id,
          runId: sent.runId,
          ...(sent.pending ? { pending: true as const } : {}),
          ...(sent.unresolvedRefs ? { unresolvedRefs: sent.unresolvedRefs } : {}),
        };
      }
      await tasks.update(lead.id, { prompt: message.text });
    }
    const started = await startTask(lead.id);
    if ("error" in started) return refused(409, started.error, started.code);
    return { ok: true, taskId: lead.id, ...started };
  });
}

/** Bring the orchestrator in line with a project that was changed. */
export async function followCrewChange(before: Crew, after: Crew): Promise<void> {
  const lead = await tasks.leadOf(after.id);
  if (!lead) return;
  if (after.name !== before.name) await tasks.update(lead.id, { title: after.name });
  if (before.archivedAt === null && after.archivedAt !== null) {
    const archived = await archiveTask(lead.id, { force: true, stopRun: true });
    if ("error" in archived) console.warn(`[agetor] the orchestrator of project ${after.id} was not archived: ${archived.error}`);
    return;
  }
  if (before.archivedAt !== null && after.archivedAt === null) await unarchiveTask(lead.id);
  // A Claude session reads the folders it was started with. One at work keeps them, and asks before it reads elsewhere.
  if (before.folders.map((f) => f.path).join("\0") !== after.folders.map((f) => f.path).join("\0")) await restartClaudeSession(lead.id);
}

/** Take the orchestrator away with its project. */
export async function deleteLead(crewId: string): Promise<void> {
  const lead = await tasks.leadOf(crewId);
  if (!lead) return;
  await deleteTask(lead.id);
  rmSync(folderOf(crewId), { recursive: true, force: true });
}
