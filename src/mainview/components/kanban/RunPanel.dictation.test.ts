// The pure dictation rules RunPanel exports (docs/plans/agetor-whisper.md §7.4).
import { describe, expect, test } from "bun:test";
import { joinDictatedText, runPanelProjectWords, worktreeBranchSlug } from "./RunPanel.tsx";

describe("worktreeBranchSlug", () => {
  test("drops the agetor/<short-id>- prefix and keeps the slug", () => {
    expect(worktreeBranchSlug("agetor/1a2b3c4d-fix-login")).toBe("fix-login");
  });
  test("leaves any other branch alone", () => {
    expect(worktreeBranchSlug("feature/foo")).toBe("feature/foo");
    expect(worktreeBranchSlug(null)).toBeNull();
  });
});

describe("runPanelProjectWords", () => {
  test("primes with the repo folder, the branch slug and the base branch", () => {
    expect(
      runPanelProjectWords({ workdir: "/x/proj", branch: "agetor/1a2b3c4d-fix-login", baseBranch: "main" }, []),
    ).toEqual(["proj", "fix-login", "main"]);
  });
});

describe("joinDictatedText", () => {
  test("matches the server's drafts.append join", () => {
    expect(joinDictatedText("", "hi")).toBe("hi");
    expect(joinDictatedText("  ", "hi")).toBe("hi");
    expect(joinDictatedText("a", "hi")).toBe("a\n\nhi");
  });
});
