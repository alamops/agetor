import { expect, test } from "bun:test";
import { projectNews, TOOL_ANSWERS_HEADLINE } from "../../shared/crew-lead.ts";
import type { RunEvent, RunEventStream } from "../../shared/types.ts";
import { dropLeadToolCalls, fetchPageThatShows } from "./lead-tool-calls.ts";

const ev = (stream: RunEventStream, data: unknown): RunEvent => ({
  runId: "r1", taskId: "t1", ts: 0, stream, data: typeof data === "string" ? data : JSON.stringify(data),
});
const use = (id: string, name: string, input: unknown = {}) => ev("tool_use", { id, name, input });
const result = (toolUseId: string, isError = false) => ev("tool_result", { toolUseId, content: "x", isError });

test("leaves out the calls and their results, and keeps the rest as it is", () => {
  const kept = [ev("user", "How is it going?"), ev("assistant", "I look."), ev("status", "crew-task: {}"), ev("stderr", "no network"), ev("thinking", "Hm.")];
  const [asked, says, card, error, thought] = kept as [RunEvent, RunEvent, RunEvent, RunEvent, RunEvent];
  const shown = dropLeadToolCalls([
    asked, use("a", "mcp__project_tools__read_task"), result("a"), says, use("b", "Read"), card, result("b", true), result("from-an-earlier-page"), error, thought,
  ]);
  expect(shown).toHaveLength(kept.length);
  shown.forEach((e, i) => expect(e).toBe(kept[i]!));
});

test("keeps a question, a plan and files for the user, with their results", () => {
  const events = ["AskUserQuestion", "askQuestionToolCall", "ExitPlanMode", "createPlanToolCall", "copilot_plan", "SendUserFile", "Run ask_question"]
    .flatMap((name) => [use(`id\n${name}`, name), result(`id\n${name}`)]);
  expect(dropLeadToolCalls(events)).toEqual(events);
  // A call that only speaks of one is no such call.
  expect(dropLeadToolCalls([use("c", "Grep", { pattern: '"ExitPlanMode"', name: "ExitPlanMode" }), result("c")])).toEqual([]);
});

test("a reply that asks for tools keeps its words, and is the same object each time", () => {
  const block = '<project_tools>\n[{"tool": "list_tasks"}]\n</project_tools>';
  const reply = ev("assistant", `I look at the tasks.\n\n${block}`);
  const [first] = dropLeadToolCalls([reply]);
  expect(first).toEqual({ ...reply, data: "I look at the tasks." });
  expect(dropLeadToolCalls([reply])[0]).toBe(first!);
  expect(dropLeadToolCalls([ev("assistant", block)])).toEqual([]);
  expect(dropLeadToolCalls([ev("assistant", `Now.\n${block}\n${block}`)])[0]!.data).toBe("Now.");
  // Without these nothing would say why no answer comes.
  const stay = ["<project_tools>\n[]\n</project_tools>", "<project_tools>\nlist_tasks\n</project_tools>"].map((data) => ev("assistant", data));
  expect(dropLeadToolCalls(stay)).toEqual(stay);
});

test("the answers to such a reply go too, but not news that tells of something else", () => {
  const answers = `${TOOL_ANSWERS_HEADLINE}list_tasks`;
  expect(dropLeadToolCalls([ev("user", projectNews("n1", [answers], "Answer of list_tasks:\nnone"))])).toEqual([]);
  const mixed = [ev("user", projectNews("n2", [answers, 'Task "A" has finished.'], "…")), ev("user", projectNews("n3", ["The user answered your question."], "…"))];
  expect(dropLeadToolCalls(mixed)).toEqual(mixed);
});

test("goes on to older pages while they hold nothing but calls, five at most", async () => {
  const pages = (from: number, message: number) => {
    const asked: number[] = [];
    const fetchPage = async (beforeId: number) => {
      asked.push(beforeId);
      const id = beforeId - 1;
      return { events: [{ ...(id === message ? ev("assistant", "Done.") : use(`c${id}`, "Read")), id }], earliestId: id, hasMore: id > 1 };
    };
    return fetchPageThatShows(fetchPage, from).then((page) => ({ asked, ids: page.events.map((e) => e.id), hasMore: page.hasMore }));
  };
  expect(await pages(10, 9)).toEqual({ asked: [10], ids: [9], hasMore: true });
  expect(await pages(10, 7)).toEqual({ asked: [10, 9, 8], ids: [7, 8, 9], hasMore: true });
  expect(await pages(3, 0)).toEqual({ asked: [3, 2], ids: [1, 2], hasMore: false });
  expect((await pages(20, 1)).asked).toHaveLength(5);
});
