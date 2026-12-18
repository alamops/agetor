import { describe, expect, test } from "bun:test";
import type { GitHubPullMergeability } from "../../../shared/types.ts";
import { pullAgentPullOf } from "./GitHubDialog";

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
