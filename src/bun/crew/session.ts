/**
 * Who leads a project, and in which session
 * (docs/architecture/crew-lead.md#who-leads-it): the harness, model and effort
 * the user picks, when a pick applies, and when the chat goes on in a new
 * session. All of it runs under the project's `withLeadLock`.
 */
import type { Crew, CrewLeadPick } from "../../shared/crew.ts";
import { CREW_LEAD_STATUS } from "../../shared/crew-lead.ts";
import { DEFAULT_MODEL, type Task } from "../../shared/types.ts";
import { harnesses, op, runs, tasks } from "../db-async.ts";
import {
  announceCrew,
  cancelScheduledAccountSwitch,
  isScheduledSwitchUnderway,
  defaultEffortFor,
  isTaskRunLive,
  moveIdleTask,
  reconcileTaskSession,
  restartClaudeSession,
  saveStatusLineQuietly,
  sessionToContinue,
  startTask,
} from "../orchestrator.ts";

/** Which harness leads a project, with which model and effort. What is left out stays, or becomes the default of a new harness. */
export interface LeadChoice {
  agent?: string;
  model?: string;
  effort?: string | null;
}

/**
 * How much a session may hold before the chat goes on in a new one, in
 * characters of what it read and wrote. No harness says the same way how full
 * a session is, so it is counted from what was saved. At about four characters
 * to a token this is seven tenths of the 200,000 tokens the smaller models take.
 */
const SESSION_CHARS = 560_000;
let sessionChars = SESSION_CHARS;

/** The harness a project starts with when nobody chose one: Claude Code, else the first that is on. */
export async function defaultHarness(): Promise<string | null> {
  const usable = (await harnesses.list()).filter((h) => h.enabled);
  return (usable.find((h) => h.id === "claude-code") ?? usable[0])?.id ?? null;
}

/** Null when `agent` can lead a project, else why not. */
export async function cannotLead(agent: string): Promise<string | null> {
  return (await harnesses.getByIdOrKind(agent)) ? null : `unknown harness "${agent}"`;
}

async function picked(current: CrewLeadPick, choice: LeadChoice): Promise<CrewLeadPick> {
  const moves = choice.agent !== undefined && choice.agent !== current.agent;
  const agent = moves ? choice.agent! : current.agent;
  const kind = (await harnesses.getByIdOrKind(agent))?.kind;
  // The ids of one harness mean nothing to another: it starts from its own defaults.
  const model = choice.model ?? (moves && kind ? DEFAULT_MODEL[kind] : current.model);
  let { effort } = current;
  if (choice.effort !== undefined) effort = choice.effort;
  else if (kind && model && (moves || model !== current.model)) effort = defaultEffortFor(kind, model, agent);
  return { agent, model, effort };
}

export async function waitsToLead(crewId: string, next: CrewLeadPick | null): Promise<void> {
  await op("crew.setLeadNext", [crewId, next]);
  void announceCrew(crewId);
}

/** Give an orchestrator with nothing at work another harness. False when it took up work meanwhile. */
async function move(lead: Task, next: CrewLeadPick): Promise<boolean> {
  if (!(await moveIdleTask(lead, { ...next, speed: "off" }))) return false;
  const last = await runs.latestForTask(lead.id);
  const label = (await harnesses.getByIdOrKind(next.agent))?.label ?? next.agent;
  // Between two accounts of one stack the session came along, and the move itself said so.
  if (last && !(await sessionToContinue({ ...lead, ...next }))) await saveStatusLineQuietly(last.id, lead.id, `${CREW_LEAD_STATUS.harness}${label}`);
  return true;
}

/**
 * What the user picked for an orchestrator that exists. Its model and effort
 * change at once, as on any task. Another harness has to wait for the end of
 * a turn that is under way: it is kept on the project until then.
 */
export async function applyChoice(crew: Crew, lead: Task, choice: LeadChoice): Promise<string | null> {
  const now: CrewLeadPick = { agent: lead.agent, model: lead.model, effort: lead.effort };
  // Back to the one that leads now: what waited is forgotten.
  const next = await picked(choice.agent === lead.agent ? now : (crew.leadNext ?? now), choice);
  if (next.agent !== lead.agent) {
    const problem = await cannotLead(next.agent);
    if (problem) return problem;
    if ((await isTaskRunLive(lead.id)) || !(await move(lead, next))) {
      // The later pick counts: not two moves when the turn ends.
      if (!(await isScheduledSwitchUnderway(lead.id))) await cancelScheduledAccountSwitch(lead.id);
      await waitsToLead(crew.id, next);
    } else if (crew.leadNext) await waitsToLead(crew.id, null);
    return null;
  }
  if (crew.leadNext) await waitsToLead(crew.id, null);
  if (next.model === lead.model && next.effort === lead.effort) return null;
  const after = await tasks.update(lead.id, { model: next.model, effort: next.effort });
  if (after) await reconcileTaskSession(lead.id, lead, after);
  return null;
}

/** Give the project the harness that was picked during its last turn. False while it can't have it yet. */
export async function applyNext(crew: Crew, lead: Task): Promise<boolean> {
  const next = crew.leadNext;
  if (!next) return true;
  if (await isTaskRunLive(lead.id)) return false;
  // One that was deleted or can't lead any more: the old one stays.
  if (next.agent !== lead.agent && (await cannotLead(next.agent)) === null && !(await move(lead, next))) return false;
  await waitsToLead(crew.id, null);
  return true;
}

/** Whether the next message has to start a session, because there is none to go on in or because the one there is has grown
 *  long. That one is ended here. Ask it of an orchestrator with nothing at work. */
export async function needsNewSession(lead: Task): Promise<boolean> {
  const session = await sessionToContinue(lead);
  if (!session) return true;
  if ((await runs.sessionChars(lead.id, session.column, session.id)) < sessionChars) return false;
  // Something of its last turn goes on in it: the message after this one is early enough.
  if ((await harnesses.getByIdOrKind(lead.agent))?.kind === "claude-code" && !(await restartClaudeSession(lead.id)).ok) return false;
  const last = await runs.latestForTask(lead.id);
  if (last) await saveStatusLineQuietly(last.id, lead.id, CREW_LEAD_STATUS.renewed);
  return true;
}

/** Send `message` as the first of a new session, with the brief and the chat until now in front. */
export async function startSession(lead: Task, message: string): ReturnType<typeof startTask> {
  await tasks.update(lead.id, { prompt: message });
  return startTask(lead.id);
}

/** Test-only: how much a session may hold; the default when left out. */
export function __setSessionCharsForTest(chars: number = SESSION_CHARS): void {
  sessionChars = chars;
}
