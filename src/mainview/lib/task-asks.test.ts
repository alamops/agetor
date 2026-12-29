import { afterEach, expect, test } from "bun:test";
import type { InboxCard } from "../../shared/interactions-inbox.ts";
import type { Task } from "../../shared/types.ts";
import type { PendingInteraction } from "./api.ts";
import { forgetCardDraft, keepCardDraft, readCardDraft } from "./card-drafts.ts";
import { asksOf } from "./task-asks.ts";

const task = (over: Partial<Task>): Task => ({ id: "t", archivedAt: null, pipelineRun: null, ...over }) as Task;
const card = (id: string, taskId: string, parentTaskId = taskId) =>
  ({ kind: "ask_questions", id, taskId, runId: "r", parentTaskId, questions: [], createdAt: 1 }) as unknown as InboxCard<PendingInteraction>;
const ids = (cards: InboxCard<PendingInteraction>[], tasks: Task[], open: string | null = null) => asksOf(cards, tasks, open).map((a) => a.card.id);

test("a chat has the cards of its project's tasks, but not those of the task that is open or of an archived one", () => {
  const tasks = [task({ id: "a" }), task({ id: "b" }), task({ id: "old", archivedAt: 1 })];
  const cards = [card("1", "b"), card("2", "a"), card("3", "elsewhere"), card("4", "old")];
  expect(ids(cards, tasks)).toEqual(["1", "2"]);
  expect(ids(cards, tasks, "b")).toEqual(["2"]);
});

test("the card of a step stands under its pipeline's task, with the step's name", () => {
  const graph = { steps: [{ id: "s1", name: "Build" }], edges: [], startStepId: "s1" };
  const parent = task({ id: "p", pipelineRun: { active: [{ stepId: "s1", taskId: "step" }], snapshot: { graph } } as unknown as Task["pipelineRun"] });
  expect(asksOf([card("1", "step", "p")], [parent], null)).toMatchObject([{ task: { id: "p" }, step: "Build" }]);
  // A helper's step is not at work under the helper's own id.
  expect(asksOf([card("1", "helper", "p")], [parent], null)).toMatchObject([{ step: null }]);
  expect(ids([card("1", "step", "p")], [parent], "step")).toEqual([]);
});

afterEach(() => forgetCardDraft("c"));

test("what was filled in on a card is kept until the card is gone", () => {
  keepCardDraft("c", "phase", "review");
  keepCardDraft("c", "reason", "too wide");
  expect(readCardDraft<string>("c", "phase")).toBe("review");
  expect(readCardDraft<string>("d", "phase")).toBeUndefined();
  forgetCardDraft("c");
  expect(readCardDraft<string>("c", "reason")).toBeUndefined();
});
