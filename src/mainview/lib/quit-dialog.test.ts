import { describe, expect, test } from "bun:test";
import {
  forceQuitTasksFor,
  quitDialogModel,
  quitTitlesPreview,
  QUIT_COMPLETELY_NOTE,
  QUIT_NO_CORE_NOTE,
  type QuitRequestEvent,
} from "./quit-dialog.ts";

const ev = (over: Partial<QuitRequestEvent> = {}): QuitRequestEvent => ({
  type: "quit_request",
  runningRunCount: 2,
  runningTaskTitles: ["Alpha", "Beta"],
  backgroundArmed: false,
  completely: false,
  ts: 1,
  ...over,
});

describe("quitTitlesPreview", () => {
  test("null when there are no titles", () => {
    expect(quitTitlesPreview([])).toBeNull();
  });
  test("up to three titles are comma-joined without an ellipsis", () => {
    expect(quitTitlesPreview(["a"])).toBe("a");
    expect(quitTitlesPreview(["a", "b", "c"])).toBe("a, b, c");
  });
  test("more than three are truncated to three plus an ellipsis", () => {
    expect(quitTitlesPreview(["a", "b", "c", "d"])).toBe("a, b, c, …");
    expect(quitTitlesPreview(["a", "b", "c", "d", "e", "f"])).toBe("a, b, c, …");
  });
});

describe("forceQuitTasksFor: the button to the /app/force-quit `tasks` value", () => {
  test("keep sends keep, stop sends stop, cancel sends nothing", () => {
    expect(forceQuitTasksFor("keep")).toBe("keep");
    expect(forceQuitTasksFor("stop")).toBe("stop");
    expect(forceQuitTasksFor("cancel")).toBeNull();
  });
});

describe("quitDialogModel: two choices and Cancel, the spec's words", () => {
  test("the buttons are, in order, keep (the default), stop and cancel with the spec's labels", () => {
    const m = quitDialogModel(ev());
    expect(m.actions).toEqual(["keep", "stop", "cancel"]);
    expect(m.labels).toEqual({
      keep: "Quit and keep tasks running",
      stop: "Stop all tasks and quit",
      cancel: "Cancel",
    });
  });

  test("each choice says what it does, as the spec's table words it", () => {
    const m = quitDialogModel(ev());
    expect(m.descriptions.keep).toBe(
      "Agent hosts keep working. On the next start, live turns reconnect and finished ones load their result.",
    );
    expect(m.descriptions.stop).toContain("background work included");
    expect(m.descriptions.stop).toContain("queued messages move to the backlog tray");
    expect(m.descriptions.stop).toContain("pipelines wait for a retry");
  });

  test("the body counts the running tasks, singular and plural", () => {
    expect(quitDialogModel(ev()).body).toBe("2 tasks are still running.");
    expect(quitDialogModel(ev({ runningRunCount: 1 })).body).toBe("1 task is still running.");
  });

  test("title preview is truncated to three plus an ellipsis, or null with none", () => {
    expect(quitDialogModel(ev({ runningTaskTitles: ["a", "b", "c", "d"] })).titlesPreview).toBe("a, b, c, …");
    expect(quitDialogModel(ev({ runningTaskTitles: [] })).titlesPreview).toBeNull();
  });
});

describe("quitDialogModel: the no-background-core note", () => {
  test("without a background core the dialog adds the spec's sentence", () => {
    const m = quitDialogModel(ev({ backgroundArmed: false }));
    expect(QUIT_NO_CORE_NOTE).toBe("Queued messages and next pipeline steps will wait until you reopen Agetor.");
    expect(m.notes).toEqual([QUIT_NO_CORE_NOTE]);
  });

  test("with a background core waiting to take over there is no note", () => {
    expect(quitDialogModel(ev({ backgroundArmed: true })).notes).toEqual([]);
  });
});

describe("quitDialogModel: Quit Agetor Completely", () => {
  test("shows the same choices and Cancel; the only difference is the title and a note that the core stops", () => {
    const plain = quitDialogModel(ev({ backgroundArmed: true }));
    const completely = quitDialogModel(ev({ backgroundArmed: true, completely: true }));
    expect(completely.title).toBe("Quit Agetor completely?");
    expect(plain.title).toBe("Quit Agetor?");
    expect(completely.actions).toEqual(plain.actions);
    expect(completely.labels).toEqual(plain.labels);
    expect(completely.notes).toContain(QUIT_COMPLETELY_NOTE);
    expect(completely.notes).toContain(QUIT_NO_CORE_NOTE);
  });
});
