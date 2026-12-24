/**
 * The orchestrator of a v2 project (docs/architecture/crew-lead.md): a hidden
 * task that runs in a folder of its own and only reads. It is made with the
 * project's first message, follows the project's name and archive, and goes
 * with it. Nothing else starts, archives or deletes it.
 */
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "../../shared/crew.ts";
import { CREW_LEAD_MODE } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { TRUST_SOURCE_RAN_HERE } from "../claude-trust.ts";
import { crews, runs, tasks, trust } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import {
  archiveTask,
  createTask,
  deleteTask,
  isTaskRunLive,
  restartClaudeSession,
  sendInput,
  unarchiveTask,
} from "../orchestrator.ts";
import { hideOpenAsks, showOpenAsks } from "./asks.ts";
import { withLeadLock } from "./keyed-lock.ts";
import { forgetTheOld, tellSoon, tryAgain } from "./news.ts";
import { applyChoice, applyNext, cannotLead, defaultHarness, type LeadChoice, needsNewSession, startSession } from "./session.ts";

export interface LeadMessage extends LeadChoice {
  text: string;
  /** The person typed it in the app or on the phone. */
  typed?: boolean;
}

export type LeadRefusal = { ok: false; status: 400 | 404 | 409; error: string; code?: string };
export type LeadMessageResult = { ok: true; taskId: string; runId: string; pending?: true; unresolvedRefs?: string[] } | LeadRefusal;

const refused = (status: 400 | 404 | 409, error: string, code?: string): LeadRefusal => ({ ok: false, status, error, ...(code ? { code } : {}) });

const folderOf = (crewId: string): string => join(dataDir, "crews", crewId);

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

/** The orchestrator of a project, made now when it has none yet, with `choice` applied. The chat needs it before the first
 *  message, for the draft in the box and what is picked beside it. */
export function openLead(crewId: string, choice: LeadChoice): Promise<{ ok: true; task: Task } | LeadRefusal> {
  return withLeadLock(crewId, async () => {
    const crew = await crews.get(crewId);
    if (!crew) return refused(404, "project not found");
    const lead = await tasks.leadOf(crewId);
    if (crew.archivedAt !== null && (!lead || Object.keys(choice).length > 0)) return refused(409, `project "${crew.name}" is archived`, "archived");
    if (lead) {
      const problem = await applyChoice(crew, lead, choice);
      if (problem) return refused(400, problem);
      tellSoon(crewId);
      return { ok: true, task: (await tasks.get(lead.id))! };
    }
    const made = await createLead(crew, choice);
    return "error" in made ? refused(400, made.error, "no-lead-harness") : { ok: true, task: made.task };
  });
}

/**
 * Send a message to a project's orchestrator. The first one makes it. One that
 * can't go on in the session there is starts another, with the brief and the
 * chat until now in front.
 */
export function messageLead(crewId: string, message: LeadMessage): Promise<LeadMessageResult> {
  return withLeadLock(crewId, async () => {
    const crew = await crews.get(crewId);
    if (!crew) return refused(404, "project not found");
    if (crew.archivedAt !== null) return refused(409, `project "${crew.name}" is archived`, "archived");
    tryAgain(crewId);
    let lead = await tasks.leadOf(crewId);
    if (!lead) {
      const made = await createLead(crew, message);
      if ("error" in made) return refused(400, made.error);
      lead = made.task;
    } else {
      const problem = await applyChoice(crew, lead, message);
      if (problem) return refused(400, problem);
      await applyNext((await crews.get(crewId))!, (await tasks.get(lead.id))!);
      lead = (await tasks.get(lead.id))!;
      const last = await runs.latestForTask(lead.id);
      if (last && ((await isTaskRunLive(lead.id)) || !(await needsNewSession(lead)))) {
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
    }
    if ((await runs.latestForTask(lead.id)) === null) await forgetTheOld(crewId);
    const started = await startSession(lead, message.text);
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
    await hideOpenAsks(after.id);
    return;
  }
  if (before.archivedAt !== null && after.archivedAt === null) {
    await unarchiveTask(lead.id);
    await showOpenAsks(after.id);
    tellSoon(after.id);
  }
  // A Claude session reads the folders it was started with. One at work keeps them, and asks before it reads elsewhere.
  if (before.folders.map((f) => f.path).join("\0") !== after.folders.map((f) => f.path).join("\0")) await restartClaudeSession(lead.id);
}

/** Take the orchestrator away with its project. */
export async function deleteLead(crewId: string): Promise<void> {
  const lead = await tasks.leadOf(crewId);
  if (!lead) return;
  await hideOpenAsks(crewId);
  await deleteTask(lead.id);
  rmSync(folderOf(crewId), { recursive: true, force: true });
}
