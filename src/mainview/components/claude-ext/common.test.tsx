import { describe, expect, test } from "bun:test";
import { ClaudeExtApiError } from "@/lib/api";
import { ApiTransitError, ApiUnreachableError } from "@/lib/net-retry";
import { errorText, failureTitle, freeText, leftToDo, readErrorText, revealPath, settingsFileOf, toastFailure } from "./common.tsx";

const refusal = (code: "ext-settings-symlink" | "ext-settings-unparsable" | "ext-settings-conflict" | "invalid", path?: string) =>
  new ClaudeExtApiError("no", 409, { error: "no", code, ...(path ? { path } : {}) });

describe("what the tabs say the same way", () => {
  test("what is left after a change: the note first, then when the session takes it", () => {
    expect(leftToDo({ waiting: 0, held: false })).toBeUndefined();
    expect(leftToDo({ waiting: 1, held: false })).toBe("It applies in this session when this turn ends.");
    // Held is the user's to decide, so it is not said to apply by itself.
    expect(leftToDo({ waiting: 1, held: true, note: "Look\u202e" })).toBe("Look\\u202e\nThis session has not taken it yet: choose “Apply now” in Servers or Plugins.");
  });

  test("text of others keeps its lines, and what hides or reorders is written out", () => {
    expect(freeText("one\ntwo\u202e")).toBe("one\ntwo\\u202e");
    expect(errorText(new Error("bad\u0007"))).toBe("bad\\u0007");
    expect(errorText("plain")).toBe("plain");
    expect(readErrorText("plain")).toBe("plain");
    expect(errorText(new Error(""))).toBe("Agetor was given no reason.");
  });

  test("an answer that was lost is not called a failure, and its developer text is not shown", () => {
    const lost = new ApiTransitError("request to http://127.0.0.1:1/x failed in transit");
    expect(failureTitle("Not added", lost)).toContain("does not know");
    expect(failureTitle("Not added", new ClaudeExtApiError("no", 409, { error: "no", code: "ext-not-confirmed" }))).toContain("does not know");
    expect(failureTitle("Not added", new Error("no"))).toBe("Not added");
    // A read changed nothing: there is no list to look at first.
    expect(errorText(lost)).toContain("Look at the list");
    expect(readErrorText(lost)).toBe("The connection was lost before the answer came. Try again.");
    for (const e of [lost, new ApiUnreachableError("cannot reach http://127.0.0.1:1")]) expect(errorText(e)).not.toContain("127.0.0.1");
  });

  test("a failure without a form is told until it is read, with its file where there is one", async () => {
    const said: [string, { duration: number; action?: { label: string; onClick(): void } }][] = [];
    const shown: string[] = [];
    const ports = { toast: { error: (...a: unknown[]) => said.push(a as never) }, reveal: async (p: string) => (shown.push(p), { revealed: true }) };
    toastFailure("Not added", new Error("no"), ports);
    toastFailure("Not added", refusal("ext-settings-symlink", "/a/b"), ports);
    expect(said.map(([title, o]) => [title, o.duration, o.action?.label])).toEqual([["Not added", Infinity, undefined], ["Not added", Infinity, "Show file"]]);
    said[1]![1].action!.onClick();
    expect(shown).toEqual(["/a/b"]);
  });

  test("the file of a refusal is known for the refusals about one", () => {
    for (const code of ["ext-settings-symlink", "ext-settings-unparsable", "ext-settings-conflict"] as const) expect(settingsFileOf(refusal(code, "/a/b"))).toBe("/a/b");
    expect(settingsFileOf(refusal("invalid"))).toBeNull();
    expect(settingsFileOf(new Error("x"))).toBeNull();
  });

  test("a file that could not be shown is named, with the reason", async () => {
    const said: unknown[][] = [];
    const toast = { error: (...args: unknown[]) => (said.push(args), 1) };
    await revealPath("/a/b", { toast, reveal: async () => ({ revealed: true }) });
    expect(said).toEqual([]);
    await revealPath("/a/b", { toast, reveal: async () => ({ revealed: false }) });
    await revealPath("/a/b", { toast, reveal: async () => { throw new Error("Only in the app"); } });
    expect(said).toEqual([
      ["Could not show it", { description: "/a/b: The system did not open its folder." }],
      ["Could not show it", { description: "/a/b: Only in the app" }],
    ]);
  });
});
