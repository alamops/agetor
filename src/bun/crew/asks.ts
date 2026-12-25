/**
 * The questions of a project's orchestrator to the user
 * (docs/architecture/crew-lead.md#questions). No turn waits for the answer:
 * the card is a row, so it outlives the turn and the app, and the answer goes
 * out as news (`news.ts`).
 */
import { randomUUID } from "node:crypto";
import { joinAnswerNote } from "../../shared/answer-note.ts";
import type { Crew } from "../../shared/crew.ts";
import { ASK_USER_LIMITS as LIMITS } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { crews, op, runs, tasks } from "../db-async.ts";
import type { CrewAsk, CrewAskAnswer } from "../db-core/crews.ts";
import { type AskQuestion, registerAskQuestions, resolveAskQuestions } from "../interactions.ts";
import { announceCrew } from "../orchestrator.ts";
import { tellSoon } from "./news.ts";

export const ASK_USER_ARGS = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: LIMITS.questions,
      items: {
        type: "object",
        properties: {
          question: { type: "string", maxLength: LIMITS.question, description: "The question itself, clear to somebody who has not followed the work." },
          header: { type: "string", maxLength: LIMITS.header, description: "Two or three words that name its subject." },
          options: {
            type: "array",
            maxItems: LIMITS.options,
            items: {
              type: "object",
              properties: {
                label: { type: "string", maxLength: LIMITS.label, description: "The answer, in a few words. Put the one you recommend first." },
                description: { type: "string", maxLength: LIMITS.description, description: "What choosing it means." },
              },
              required: ["label"],
            },
            description: "The answers to choose from. The user can always write another one, so omit them for an open question.",
          },
          multiSelect: { type: "boolean", description: "Several options may be chosen." },
        },
        required: ["question"],
      },
    },
  },
  required: ["questions"],
};
export const CLOSE_QUESTION_ARGS = {
  type: "object",
  properties: { questionId: { type: "string", description: "The id `ask_question` answered with." } },
  required: ["questionId"],
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function field(entry: Record<string, unknown>, name: "question" | "header" | "label" | "description"): string {
  const value = entry[name];
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length > LIMITS[name]) throw new Error(`${name} must be ${LIMITS[name]} characters or fewer`);
  return text;
}

function parseQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > LIMITS.questions) throw new Error(`questions must hold 1 to ${LIMITS.questions} questions`);
  return raw.map((entry): AskQuestion => {
    if (!isRecord(entry)) throw new Error("each question must be an object");
    const question = field(entry, "question");
    if (!question) throw new Error("each question needs its text in `question`");
    const options = (Array.isArray(entry.options) ? entry.options : []).map((o) => {
      const option = isRecord(o) ? o : { label: o };
      const label = field(option, "label");
      if (!label) throw new Error("each option needs a label");
      const description = field(option, "description");
      return { label, ...(description ? { description } : {}) };
    });
    if (options.length > LIMITS.options) throw new Error(`a question can have at most ${LIMITS.options} options`);
    // The card and the answer know an option by its label.
    if (new Set(options.map((o) => o.label)).size < options.length) throw new Error("two options of a question can't have the same label");
    const header = field(entry, "header");
    return { question, ...(header ? { header } : {}), ...(entry.multiSelect === true ? { multiSelect: true } : {}), options };
  });
}

const show = (ask: CrewAsk, leadTaskId: string): void => {
  registerAskQuestions({
    taskId: leadTaskId, runId: ask.runId, questions: ask.questions, fingerprint: ask.id, crewCard: { id: ask.id, createdAt: ask.createdAt },
  });
};

export async function askUser(args: Record<string, unknown>, crew: Crew, lead: Task): Promise<ToolAnswer> {
  let questions: AskQuestion[];
  try {
    questions = parseQuestions(args.questions);
  } catch (err) {
    return toolText((err as Error).message, true);
  }
  const run = await runs.latestForTask(lead.id);
  if (!run) return toolText("there is no conversation to ask in yet", true);
  const id = randomUUID();
  await op("crew.ask", [{ id, crewId: crew.id, runId: run.id, questions }]);
  show((await crews.ask(id))!, lead.id);
  return toolText(`The user sees the question now (id ${id}). The answer comes as a message. Go on with what doesn't depend on it, or end your turn.`);
}

export async function closeQuestion(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  const id = typeof args.questionId === "string" ? args.questionId.trim() : "";
  if ((await crews.ask(id))?.crewId !== crew.id) return toolText("you asked no question with that id", true);
  const closed = await op("crew.closeAsk", [id, null]);
  resolveAskQuestions(id);
  return toolText(closed ? "The card is gone." : "That question was closed already.");
}

/** The user's answer to a card, from the answer route. Null when it was closed meanwhile. */
export async function answerCrewAsk(id: string, answer: CrewAskAnswer): Promise<CrewAsk | null> {
  const ask = await op("crew.closeAsk", [id, answer]);
  resolveAskQuestions(id);
  if (!ask) return ask;
  // After a Stop all, an answer is a word from the user too.
  if (await op("crew.userWrote", [ask.crewId, false])) void announceCrew(ask.crewId);
  tellSoon(ask.crewId);
  return ask;
}

/** Null when `answers` answers every question of the card, else why not. */
export function answersProblem(questions: readonly AskQuestion[], answers: readonly { selected: string[]; custom?: string }[]): string | null {
  if (answers.length !== questions.length) return "answer every question, or skip the card";
  for (const [i, q] of questions.entries()) {
    const { selected, custom } = answers[i]!;
    if (selected.some((s) => !q.options.some((o) => o.label === s))) return `an option that "${q.question}" doesn't have`;
    if (selected.length > 1 && !q.multiSelect) return `only one option can be chosen for "${q.question}"`;
    if (selected.length === 0 && !custom?.trim()) return `"${q.question}" has no answer`;
  }
  return null;
}

/** One answer in words, as the orchestrator reads it. */
export function answerText(q: AskQuestion, a: { selected: string[]; custom?: string }): string {
  const custom = a.custom?.trim() ?? "";
  if (a.selected.length === 0) return custom;
  if (!custom) return a.selected.join(", ");
  return q.multiSelect ? [...a.selected, custom].join(", ") : joinAnswerNote(a.selected[0]!, custom);
}

/** Put the open cards of a project back, or of every project (at boot). */
export async function showOpenAsks(crewId?: string): Promise<void> {
  for (const ask of await crews.openAsks(crewId)) {
    const lead = await tasks.leadOf(ask.crewId);
    if (lead) show(ask, lead.id);
  }
}

/** Take the cards of a project off the screen; their rows stay. */
export async function hideOpenAsks(crewId: string): Promise<void> {
  for (const ask of await crews.openAsks(crewId)) resolveAskQuestions(ask.id);
}
