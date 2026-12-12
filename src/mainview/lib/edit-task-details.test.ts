import { describe, expect, test } from "bun:test";
import { taskDetailsDraftValid, taskDetailsPatch } from "./edit-task-details.ts";

const task = { title: "Original title", prompt: "Original prompt", taskType: "task" as const };

describe("taskDetailsPatch", () => {
  test("an unchanged draft sends nothing", () => {
    expect(taskDetailsPatch(task, { ...task })).toEqual({});
  });

  test("only the changed fields are sent — never the whole task", () => {
    expect(taskDetailsPatch(task, { ...task, title: "New title" })).toEqual({ title: "New title" });
    expect(taskDetailsPatch(task, { ...task, prompt: "New prompt" })).toEqual({ prompt: "New prompt" });
    expect(taskDetailsPatch(task, { ...task, taskType: "bug" })).toEqual({ taskType: "bug" });
    expect(taskDetailsPatch(task, { title: "Both", prompt: "Both prompt", taskType: "spike" })).toEqual({
      title: "Both",
      prompt: "Both prompt",
      taskType: "spike",
    });
  });

  test("the title is trimmed; the prompt is stored verbatim", () => {
    expect(taskDetailsPatch(task, { ...task, title: "  Padded title  " })).toEqual({ title: "Padded title" });
    // A title that only gained surrounding spaces is still the same title.
    expect(taskDetailsPatch(task, { ...task, title: ` ${task.title} ` })).toEqual({});
    // A prompt edit is prose: its own indentation/newlines must survive.
    expect(taskDetailsPatch(task, { ...task, prompt: "\n  keep\nthis\n  " })).toEqual({
      prompt: "\n  keep\nthis\n  ",
    });
  });

  test("a whitespace-only prompt still produces its exact draft; validity is checked separately", () => {
    const draft = { ...task, prompt: "   " };
    expect(taskDetailsPatch(task, draft)).toEqual({ prompt: "   " });
    expect(taskDetailsDraftValid(draft)).toBe(false);
  });
});

describe("taskDetailsDraftValid", () => {
  test("requires non-whitespace title and prompt", () => {
    expect(taskDetailsDraftValid({ title: "T", prompt: "P" })).toBe(true);
    expect(taskDetailsDraftValid({ title: "   ", prompt: "P" })).toBe(false);
    expect(taskDetailsDraftValid({ title: "T", prompt: "\n\t" })).toBe(false);
    expect(taskDetailsDraftValid({ title: "", prompt: "" })).toBe(false);
  });
});
