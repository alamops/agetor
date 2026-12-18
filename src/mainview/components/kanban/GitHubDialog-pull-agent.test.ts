import { describe, expect, test } from "bun:test";
import type { GitHubPullLineComment, GitHubPullMergeability, GitHubReviewThread } from "../../../shared/types.ts";
import { openReviewThreadsForAgent, pullAgentPullOf } from "./GitHubDialog";

const item = { kind: "pulls" as const, state: "open" as const, number: 42, title: "Add resizing", htmlUrl: "https://github.com/acme/w/pull/42" };

function mergeability(overrides: Partial<GitHubPullMergeability> = {}): GitHubPullMergeability {
  return {
    repo: "acme/w",
    pullNumber: 42,
    mergeable: true,
    mergeableState: "clean",
    rebaseable: true,
    merged: false,
    draft: false,
    state: "open",
    headRef: "feature/resize",
    baseRef: "main",
    headSha: "abc1234",
    autoMerge: false,
    headRepo: "acme/w",
    crossRepo: false,
    ...overrides,
  };
}

describe("pullAgentPullOf (the Review / Reply with Agetor entry points)", () => {
  test("an open PR with its branches known", () => {
    expect(pullAgentPullOf(item, "github", mergeability())).toEqual({
      provider: "github",
      repo: "acme/w",
      number: 42,
      title: "Add resizing",
      url: "https://github.com/acme/w/pull/42",
      headRef: "feature/resize",
      baseRef: "main",
      headSha: "abc1234",
      crossRepo: false,
      headRepo: "acme/w",
    });
  });

  test("hidden until the branches are known, and off for issues, closed PRs and unresolved providers", () => {
    expect(pullAgentPullOf(item, "github", undefined)).toBeNull();
    expect(pullAgentPullOf(item, "github", mergeability({ pullNumber: 7 }))).toBeNull();
    expect(pullAgentPullOf(item, "github", mergeability({ headRef: "" }))).toBeNull();
    expect(pullAgentPullOf({ ...item, kind: "issues" }, "github", mergeability())).toBeNull();
    expect(pullAgentPullOf({ ...item, state: "closed" }, "github", mergeability())).toBeNull();
    expect(pullAgentPullOf(item, "mixed", mergeability())).toBeNull();
    expect(pullAgentPullOf(item, null, mergeability())).toBeNull();
  });

  test("a fork PR keeps its fork", () => {
    expect(pullAgentPullOf(item, "gitlab", mergeability({ crossRepo: true, headRepo: "fork/w" }))).toMatchObject({ provider: "gitlab", crossRepo: true, headRepo: "fork/w" });
  });
});

describe("openReviewThreadsForAgent (Address review comments with Agetor)", () => {
  const c = (id: number, body: string, extra: Partial<GitHubPullLineComment> = {}): GitHubPullLineComment => ({
    id,
    body,
    htmlUrl: `https://github.com/acme/w/pull/42#discussion_r${id}`,
    author: { login: id === 2 ? "maria" : "lin" } as GitHubPullLineComment["author"],
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    path: "src/sync.ts",
    line: 10,
    side: "RIGHT",
    ...extra,
  });

  test("one entry per unresolved root, with its replies folded in", () => {
    const out = openReviewThreadsForAgent(
      [c(1, "Rename this"), c(2, "Why?", { inReplyToId: 1 }), c(3, "Done already")],
      [{ threadId: "t3", rootCommentId: 3, isResolved: true, isOutdated: false } as GitHubReviewThread],
    );
    expect(out.map((t) => t.id)).toEqual([1]);
    expect(out[0]!.body).toBe("Rename this\n\nmaria replied: Why?");
    expect(out[0]!.replyToId).toBe(1);
  });

  test("where the provider reports threads, a root with no thread entry is unknown, not open", () => {
    const threads = [{ threadId: "t1", rootCommentId: 1, isResolved: false, isOutdated: false } as GitHubReviewThread];
    expect(openReviewThreadsForAgent([c(1, "Rename this"), c(3, "Unknown")], threads, true).map((t) => t.id)).toEqual([1]);
    expect(openReviewThreadsForAgent([c(1, "Rename this")], [], true)).toEqual([]);
  });

  test("no comments, no threads", () => {
    expect(openReviewThreadsForAgent(undefined, [])).toEqual([]);
  });
});
