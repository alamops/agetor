// The pure rules around dictation that live next to the composers (docs/plans/agetor-whisper.md
// §7.4 rule 4 and D10): how a run panel adopts a draft the server appended to, and which
// project names prime the speech model. Complements RunPanel.dictation.test.ts.
import { describe, expect, test } from "bun:test";
import type { Task, TaskDraft, TaskReference } from "../../../shared/types.ts";
import {
  DICTATION_PROJECT_WORDS_MAX,
  dictationProjectWords,
  projectNameOf,
} from "../../components/kanban/PromptComposer.tsx";
import {
  adoptDictatedDraft,
  joinDictatedText,
  runPanelProjectWords,
  worktreeBranchSlug,
} from "../../components/kanban/RunPanel.tsx";

const draft = (text: string): TaskDraft => ({ text, references: [] }) as unknown as TaskDraft;

describe("joinDictatedText (matches the server's drafts.append)", () => {
  test("an empty or blank draft takes the text alone", () => {
    expect(joinDictatedText("", "hi")).toBe("hi");
    expect(joinDictatedText("  \n ", "hi")).toBe("hi");
  });
  test("a draft with text gets a blank line, then the text; nothing is trimmed from the draft", () => {
    expect(joinDictatedText("a", "hi")).toBe("a\n\nhi");
    expect(joinDictatedText("a\n", "hi")).toBe("a\n\n\nhi");
  });
});

describe("adoptDictatedDraft (7.4 rule 4)", () => {
  test("an untouched composer takes the server's draft whole", () => {
    expect(adoptDictatedDraft(true, "", "words", draft("words"))).toEqual({ kind: "server", draft: draft("words") });
    expect(adoptDictatedDraft(true, "", "words", null)).toEqual({ kind: "server", draft: null });
  });

  test("an untouched composer takes the server's draft even when its own text differs", () => {
    expect(adoptDictatedDraft(true, "old", "words", draft("old\n\nwords"))).toEqual({ kind: "server", draft: draft("old\n\nwords") });
  });

  test("an edited composer keeps its text and gets the transcript added after a blank line", () => {
    expect(adoptDictatedDraft(false, "typed", "words", draft("ignored"))).toEqual({ kind: "local", text: "typed\n\nwords" });
  });

  test("an edited but empty composer gets the transcript alone", () => {
    expect(adoptDictatedDraft(false, "", "words", null)).toEqual({ kind: "local", text: "words" });
    expect(adoptDictatedDraft(false, "   ", "words", null)).toEqual({ kind: "local", text: "words" });
  });

  test("a transcript the composer already ends with is not added twice (R-S5: ends with, not merely contains)", () => {
    expect(adoptDictatedDraft(false, "typed\n\nwords", "words", null)).toEqual({ kind: "local", text: "typed\n\nwords" });
    expect(adoptDictatedDraft(false, "words", "words", null)).toEqual({ kind: "local", text: "words" });
    // A draft that only mentions the words somewhere else still gets them.
    expect(adoptDictatedDraft(false, "I said words here", "words", null)).toEqual({
      kind: "local",
      text: "I said words here\n\nwords",
    });
  });

  test("a blank transcript adds nothing", () => {
    expect(adoptDictatedDraft(false, "typed", "  \n", null)).toEqual({ kind: "local", text: "typed" });
    expect(adoptDictatedDraft(false, "typed", "", null)).toEqual({ kind: "local", text: "typed" });
  });
});

describe("projectNameOf", () => {
  test("the last path segment, with or without trailing slashes", () => {
    expect(projectNameOf("/Users/me/code/agetor")).toBe("agetor");
    expect(projectNameOf("/Users/me/code/agetor/")).toBe("agetor");
    expect(projectNameOf("/Users/me/code/agetor///")).toBe("agetor");
    expect(projectNameOf("C:\\code\\agetor")).toBe("agetor");
    expect(projectNameOf("agetor")).toBe("agetor");
  });
  test("nothing for nothing", () => {
    expect(projectNameOf(null)).toBe("");
    expect(projectNameOf(undefined)).toBe("");
    expect(projectNameOf("")).toBe("");
  });
});

describe("dictationProjectWords", () => {
  test("trims, drops blanks and nulls, and keeps the first of a repeat", () => {
    expect(dictationProjectWords(["  agetor ", "", null, undefined, "main", "agetor", "main"])).toEqual(["agetor", "main"]);
  });

  test("drops what nobody says: HEAD, commit hashes, worktree ids, anything over 60 characters", () => {
    expect(
      dictationProjectWords([
        "HEAD",
        "a1b2c3d",
        "A1B2C3D4E5F60718293a4b5c6d7e8f9012345678",
        "1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809",
        "x".repeat(61),
        "keepme",
        "x".repeat(60),
      ]),
    ).toEqual(["keepme", "x".repeat(60)]);
  });

  test("a short hex-looking word is still a word", () => {
    expect(dictationProjectWords(["dead", "fade", "abc123"])).toEqual(["dead", "fade", "abc123"]);
  });

  test("at most DICTATION_PROJECT_WORDS_MAX words", () => {
    const many = Array.from({ length: DICTATION_PROJECT_WORDS_MAX + 25 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}x`);
    const out = dictationProjectWords(many);
    expect(out.length).toBe(DICTATION_PROJECT_WORDS_MAX);
    expect(out[0]).toBe(many[0]!);
  });

  test("an empty list is empty", () => {
    expect(dictationProjectWords([])).toEqual([]);
  });
});

describe("worktreeBranchSlug", () => {
  test("keeps the slug of an agetor worktree branch", () => {
    expect(worktreeBranchSlug("agetor/1a2b3c4d-fix-login")).toBe("fix-login");
    expect(worktreeBranchSlug("agetor/ABCDEF12-Keep-Case")).toBe("Keep-Case");
  });
  test("any other branch passes through, and nothing stays nothing", () => {
    expect(worktreeBranchSlug("feature/foo")).toBe("feature/foo");
    expect(worktreeBranchSlug("agetor/xyz-no-hex-id")).toBe("agetor/xyz-no-hex-id");
    expect(worktreeBranchSlug("agetor/1a2-short")).toBe("agetor/1a2-short");
    expect(worktreeBranchSlug(null)).toBeNull();
    expect(worktreeBranchSlug(undefined)).toBeUndefined();
    expect(worktreeBranchSlug("")).toBe("");
  });
});

describe("runPanelProjectWords", () => {
  const task = (over: Partial<Pick<Task, "workdir" | "branch" | "baseBranch">> = {}) =>
    ({ workdir: "/x/proj", branch: "agetor/1a2b3c4d-fix-login", baseBranch: "main", ...over }) as Pick<Task, "workdir" | "branch" | "baseBranch">;
  const ref = (path: string) => ({ path }) as unknown as TaskReference;

  test("the repository folder, the branch slug, the base branch, then the attached files' names", () => {
    expect(runPanelProjectWords(task(), [ref("/y/notes/spec.md"), ref("/z/docs/")])).toEqual(["proj", "fix-login", "main", "spec.md", "docs"]);
  });

  test("a task with no branch or base contributes only what it has", () => {
    expect(runPanelProjectWords(task({ branch: null, baseBranch: null }), [])).toEqual(["proj"]);
  });

  test("an opaque or repeated name is dropped", () => {
    expect(
      runPanelProjectWords(task({ branch: "a1b2c3d4e5f6a7b8", baseBranch: "proj" }), [ref("/q/proj")]),
    ).toEqual(["proj"]);
  });
});
