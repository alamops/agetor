/**
 * "Chat about it" on a card that waits for the person: what of the card is
 * quoted in the message (docs/architecture/run-panel.md#chat-about-a-card).
 */
import { api, type PendingInteraction } from "@/lib/api";
import { cleanPromptPane } from "@/lib/prompt-noise";
import type { Crew, CrewAction } from "../../shared/crew.ts";
import { gitDetails } from "../../shared/crew-git.ts";
import { actionText, askerText, worksOnOutside } from "../../shared/crew-lead.ts";
import { stepNameById } from "../../shared/pipeline.ts";
import type { PipelineHumanStep, QuotedReply, Task, TaskPlan } from "../../shared/types.ts";

/** A long text on a card is quoted up to here: the quote says which card it is, and the agent can read the rest. */
export const QUOTED_TEXT_MAX = 600;

const excerpt = (text: string): string => {
  const all = text.trim();
  return all.length > QUOTED_TEXT_MAX ? `${all.slice(0, QUOTED_TEXT_MAX).trimEnd()}…` : all;
};

const joined = (lines: readonly (string | null | undefined | false)[]): string => lines.filter((l): l is string => typeof l === "string" && l.trim() !== "").join("\n");

/** The quote of the card `card`, as the message box holds it. One card is quoted once, so its id is the card's. */
export const cardReply = (card: string, quote: string): QuotedReply => ({ id: `card:${card}`, card, quote, text: "" });

/** What an agent asks, as its card shows it. `plan`: the text of the plan, for the card of one. */
export function interactionQuote(req: PendingInteraction, plan: string | null = null): string {
  switch (req.kind) {
    case "ask_questions":
      return excerpt(joined([req.title, ...req.questions.flatMap((q) => [q.question, ...q.options.map((o) => `- ${o.label}`)])]));
    case "tmux_prompt":
      return excerpt(plan ?? cleanPromptPane(req.paneText));
    case "fx_permission": {
      const { title, kind, rawInput } = req.toolCall;
      const input = rawInput === undefined ? "" : typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2);
      return joined([title || kind || "tool call", excerpt(input)]);
    }
  }
}

/** A plan, by the name its agent gave it, or else by how it begins. */
export const planQuote = ({ name, content, editedContent }: Pick<TaskPlan, "name" | "content" | "editedContent">): string =>
  name?.trim() ? `The plan “${name.trim()}”` : excerpt(editedContent ?? content);

/**
 * Something the orchestrator or a task wants to do. While that waits because of a text from outside, only what it is goes
 * along: the words could be a stranger's, and in a message of the person they would pass for theirs
 * (docs/architecture/crew-lead.md#text-from-outside). The same holds for the quotes below. An issue, a pull request or a
 * comment on a Git host is always named by its address, because nobody checked who wrote its title.
 */
export function actionQuote(action: CrewAction): string {
  const { git, next, text } = action;
  const wants = `${askerText(action)} wants to ${actionText(action)}${next.length > 0 ? `, and go on with ${next.join(", ")}` : ""}`;
  if (action.held === "outside") return wants;
  return joined([wants, git?.about?.url, git && excerpt(gitDetails(git).join("\n")), excerpt(git ? (git.text ?? "") : text)]);
}

/** Comments that wait: who wrote what where, and not what they say. */
export const commentsQuote = ({ title, comments = [] }: Pick<CrewAction, "title" | "comments">): string =>
  joined([
    `Should “${title}” work on ${comments.length === 1 ? "this comment" : `these ${comments.length} comments`}?`,
    ...comments.map((c) => `- ${c.by.name} ${c.did}${c.url ? `: ${c.url}` : ""}`),
  ]);

/** The texts from outside that nobody trusted yet. */
export const outsideQuote = (outside: Crew["outside"]): string =>
  joined([
    "The orchestrator read text by people who can't write to the repository:",
    ...outside.map((o) => `- ${o.label}${o.authors.length > 0 ? `, by ${o.authors.map((a) => a.name).join(", ")}` : ""}`),
  ]);

/** What a task of the project asks, for the chat with the orchestrator. */
export const taskAskQuote = (task: Task, step: string | null, asks: string): string =>
  joined([`“${task.title}” asks something${step ? `, at its step ${step}` : ""}`, !worksOnOutside(task) && asks]);

/** A step of a task's pipeline where the person decides. */
export function reviewQuote(task: Task, gate: PipelineHumanStep): string {
  const graph = task.pipelineRun?.snapshot?.graph;
  const last = gate.arrivals.at(-1);
  return joined([
    `“${task.title}” waits for a decision at ${graph ? stepNameById(graph, gate.stepId) : gate.stepId}`,
    graph && last?.handoff && !worksOnOutside(task) && `${stepNameById(graph, last.fromStepId)}: ${excerpt(last.handoff.summary)}`,
  ]);
}

/** A task the orchestrator prepared, which starts when the person says so. */
export const preparedQuote = (task: Task): string => joined([`The task “${task.title}” waits for an OK to start`, !worksOnOutside(task) && task.crewHeld !== "outside" && task.crewReason]);

/**
 * Says no to what an agent asks. Its turn waits for the answer and reads
 * nothing until then, so a message about the card goes along with one. The
 * agent can ask again.
 */
export async function turnDown(req: PendingInteraction): Promise<void> {
  switch (req.kind) {
    case "ask_questions":
      await api.skipAskQuestions(req.id);
      return;
    case "tmux_prompt":
      await api.answerTmuxPrompt(req.id, { reject: true });
      return;
    case "fx_permission":
      // OpenCode's and the browser's cards have a no of their own.
      await api.answerFxPermission(req.id, req.harness === "opencode" || req.harness === "browser" ? { optionId: "reject" } : { cancel: true });
  }
}
