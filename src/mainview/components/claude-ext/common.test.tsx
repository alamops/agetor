import { describe, expect, test } from "bun:test";
import { ClaudeExtApiError } from "@/lib/api";
import { __forTest, answerClaudeExtReplace, getClaudeExtState, runClaudeExtAction } from "@/lib/claude-ext-store";
import { ApiTransitError, ApiUnreachableError } from "@/lib/net-retry";
import {
  changeToast,
  errorText,
  failureTitle,
  freeText,
  keptText,
  leftToDo,
  notMirroredText,
  readErrorText,
  revealPath,
  settingsFileOf,
  subjectText,
  toastFailure,
} from "./common.tsx";

const refusal = (code: "ext-settings-symlink" | "ext-settings-unparsable" | "ext-settings-conflict" | "invalid", path?: string) =>
  new ClaudeExtApiError("no", 409, { error: "no", code, ...(path ? { path } : {}) });

describe("what the tabs say the same way", () => {
  test("what is left after a change: the note first, then when the session takes it", () => {
    expect(leftToDo({ waiting: 0, held: false })).toBeUndefined();
    expect(leftToDo({ waiting: 1, held: false })).toBe("It applies in this session when this turn ends.");
    // Held is the user's to decide, so it is not said to apply by itself.
    expect(leftToDo({ waiting: 1, held: true, note: "Look\u202e" })).toBe("Look\\u202e\nThis session has not taken it yet: choose “Apply now” in Servers or Plugins.");
  });

  test("a change the stack's copy did not bring to every account is said once: in the core's words, or these when it gave none", () => {
    const kept = [
      { harnessId: "h2", label: "Backup\u202e", kind: "rule" as const, text: "deny Bash(rm:*)" },
      { harnessId: "h3", label: "Spare", kind: "hook" as const, text: "./check.sh" },
    ];
    const note = "Backup did not get it.";
    expect(notMirroredText({ mirrored: false, kept, note })).toBeNull();
    expect(notMirroredText({ mirrored: true })).toBeNull();
    // A change no stack copies says nothing of a stack.
    expect(notMirroredText({})).toBeNull();
    expect(notMirroredText({ mirrored: false, kept })).toBe(
      "It was not copied to every account of the stack. Backup\\u202e kept its own rule deny Bash(rm:*); Spare kept its own hook ./check.sh.",
    );
    expect(keptText([])).toBeNull();
    expect(keptText(Array.from({ length: 5 }, (_, i) => ({ ...kept[1]!, label: `A${i}` })))).toBe(
      "A0 kept its own hook ./check.sh; A1 kept its own hook ./check.sh; A2 kept its own hook ./check.sh; and 2 more.",
    );
    expect(leftToDo({ waiting: 1, held: false, mirrored: false, note })).toBe(`${note}\nIt applies in this session when this turn ends.`);
    expect(leftToDo({ waiting: 0, held: false, mirrored: false })).toBe("It was not copied to every account of the stack.");
    // It is a warning, which stays until it is closed.
    expect(changeToast({ waiting: 0, held: false, mirrored: false })).toEqual({ kind: "warning", description: "It was not copied to every account of the stack.", duration: Infinity });
    expect(changeToast({ waiting: 0, held: false, mirrored: true })).toEqual({ kind: "success" });
    expect(changeToast({ waiting: 0, held: false, note })).toEqual({ kind: "warning", description: note, duration: Infinity });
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

  test("a change nobody knows the outcome of names what was being changed", () => {
    const subject = { what: "The allow rule Bash(git *)", done: "added" };
    const lost = new ApiTransitError("lost");
    expect(failureTitle("Not added", lost, subject)).toBe("The allow rule Bash(git *) may or may not have been added.");
    expect(failureTitle("Not added", new ClaudeExtApiError("no", 504, { error: "no", code: "ext-not-confirmed" }), subject)).toBe("The allow rule Bash(git *) may or may not have been added.");
    // A refusal says it was not done, subject or not.
    expect(failureTitle("Not added", new Error("no"), subject)).toBe("Not added");
    const said: string[] = [];
    toastFailure("Not added", lost, { toast: { error: (title: unknown) => (said.push(String(title)), 1) }, reveal: async () => ({ revealed: true }) }, subject);
    expect(said).toEqual(["The allow rule Bash(git *) may or may not have been added."]);
  });

  test("a claude command whose end nobody saw is titled as not known, not as a failure", () => {
    const unseen = new ClaudeExtApiError("The command was stopped before it ended. The change may have been made.", 502, { error: "x", code: "ext-claude-failed" });
    const failed = new ClaudeExtApiError("Plugin not found in marketplace", 502, { error: "x", code: "ext-claude-failed" });
    const subject = { what: "The plugin docs", done: "installed" };
    expect(failureTitle("Couldn't install it", unseen, subject)).toBe("The plugin docs may or may not have been installed.");
    expect(failureTitle("Couldn't install it", unseen)).toBe("Agetor does not know whether this was done");
    expect(failureTitle("Couldn't install it", failed, subject)).toBe("Couldn't install it");
    const said: string[] = [];
    const ports = { toast: { error: (title: unknown) => (said.push(String(title)), 1) }, reveal: async () => ({ revealed: true }) };
    toastFailure("Couldn't install it", unseen, ports, subject);
    toastFailure("Couldn't install it", failed, ports, subject);
    expect(said).toEqual(["The plugin docs may or may not have been installed.", "Couldn't install it"]);
  });

  test("an action called off at the question about the stack's other accounts is not told as a failure", async () => {
    __forTest.reset();
    const body = { error: "This would replace what Backup has.", code: "ext-stack-replaces" as const, replaces: [{ harnessId: "b", label: "Backup", kind: "rule" as const, text: "deny Bash(rm:*)" }], accept: "a1" };
    const action = runClaudeExtAction({ scope: { harness: "h1" }, key: "k", run: async () => { throw new ClaudeExtApiError(body.error, 409, body); } });
    const caught = action.catch((e: unknown) => e);
    const deadline = Date.now() + 5_000;
    while (getClaudeExtState().replace.length === 0) {
      if (Date.now() > deadline) throw new Error("never asked");
      await new Promise((r) => setTimeout(r, 1));
    }
    answerClaudeExtReplace(getClaudeExtState().replace[0]!.id, false);
    const declined = await caught;
    const said: string[] = [];
    const ports = { toast: { error: (title: unknown) => (said.push(String(title)), 1) }, reveal: async () => ({ revealed: true }) };
    toastFailure("Not added", declined, ports);
    expect(said).toEqual([]);
    // The same refusal nobody called off is told.
    toastFailure("Not added", new ClaudeExtApiError(body.error, 409, body), ports);
    expect(said).toEqual(["Not added"]);
    __forTest.reset();
  });

  test("text put in such a sentence is written out and cut", () => {
    expect(subjectText("Bash(a\u202eb)")).toBe("Bash(a\\u202eb)");
    expect(subjectText("x".repeat(100))).toBe(`${"x".repeat(79)}…`);
    expect(subjectText("x".repeat(80))).toBe("x".repeat(80));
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
