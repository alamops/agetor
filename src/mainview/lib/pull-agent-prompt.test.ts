import { describe, expect, test } from "bun:test";
import {
  buildPullAgentPrompt,
  canAgentPost,
  pullAgentBaseRef,
  pullAgentTaskTitle,
  pullRef,
  type PullAgentComment,
  type PullAgentPull,
} from "./pull-agent-prompt.ts";

function pull(overrides: Partial<PullAgentPull> = {}): PullAgentPull {
  return {
    provider: "github",
    repo: "acme/widgets",
    number: 42,
    title: "Add widget resizing",
    url: "https://github.com/acme/widgets/pull/42",
    headRef: "feature/resize",
    baseRef: "main",
    headSha: "abc1234",
    crossRepo: false,
    headRepo: "acme/widgets",
    ...overrides,
  };
}

const inline: PullAgentComment = {
  id: 900,
  kind: "review",
  author: "octocat",
  body: "Why clamp here?\n\nIt hides negative sizes.",
  url: "https://github.com/acme/widgets/pull/42#discussion_r900",
  createdAt: "2026-12-01T00:00:00Z",
  path: "src/resize.ts",
  lineLabel: "10–12",
  replyToId: 880,
};

const conversation: PullAgentComment = {
  id: 77,
  kind: "conversation",
  author: "hubot",
  body: "Does this cover the mobile layout?",
  url: null,
  createdAt: null,
};

describe("worktree start ref", () => {
  test("a same-repository PR starts at its head on origin", () => {
    expect(pullAgentBaseRef(pull())).toBe("origin/feature/resize");
  });
  test("a fork PR starts on the base branch", () => {
    expect(pullAgentBaseRef(pull({ crossRepo: true }))).toBe("origin/main");
  });
});

describe("review prompt", () => {
  test("names the PR, its branches and link, and the diff to read", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: pull(), post: false });
    expect(p).toContain('acme/widgets PR #42 — "Add widget resizing"');
    expect(p).toContain("https://github.com/acme/widgets/pull/42");
    expect(p).toContain("git diff origin/main...HEAD");
    expect(p).toContain("`abc1234`");
    expect(p).toContain("Don't change any files, commit or push");
  });

  test("without posting, it ends with the text and posts nothing", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: pull(), post: false });
    expect(p).toContain("Don't post anything");
    expect(p).not.toContain("gh pr review");
  });

  test("posting on GitHub uses a comment review, never an approval", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: pull(), post: true });
    expect(p).toContain("gh pr review 42 --repo 'acme/widgets' --comment --body-file");
    expect(p).toContain("Never approve or request changes");
  });

  test("posting is ignored where the agent can't post", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: pull({ provider: "gitlab" }), post: true });
    expect(p).not.toContain("gh pr");
    expect(p).toContain("MR !42");
  });

  test("a fork PR tells the agent how to fetch the head", () => {
    expect(buildPullAgentPrompt({ purpose: "review", pull: pull({ crossRepo: true, headRepo: "fork/widgets" }), post: false }))
      .toContain("git fetch origin pull/42/head");
    expect(buildPullAgentPrompt({ purpose: "review", pull: pull({ provider: "gitlab", crossRepo: true }), post: false }))
      .toContain("git fetch origin merge-requests/42/head");
    expect(buildPullAgentPrompt({ purpose: "review", pull: pull({ provider: "bitbucket", crossRepo: true, headRepo: "fork/widgets" }), post: false }))
      .toContain("git fetch https://bitbucket.org/fork/widgets.git 'feature/resize'");
  });

  test("never names the product", () => {
    for (const purpose of ["review", "reply"] as const) {
      for (const post of [true, false]) {
        const p = buildPullAgentPrompt({ purpose, pull: pull(), comment: inline, post });
        expect(p.toLowerCase()).not.toContain("agetor");
      }
    }
  });
});

describe("reply prompt", () => {
  test("quotes the comment with its author and location", () => {
    const p = buildPullAgentPrompt({ purpose: "reply", pull: pull(), comment: inline, post: false });
    expect(p).toContain("octocat wrote on `src/resize.ts:10–12`");
    expect(p).toContain("> Why clamp here?\n>\n> It hides negative sizes.");
    expect(p).toContain("Don't post anything");
  });

  test("an inline reply posts into the thread's root comment", () => {
    const p = buildPullAgentPrompt({ purpose: "reply", pull: pull(), comment: inline, post: true });
    expect(p).toContain("repos/acme/widgets/pulls/42/comments/880/replies");
    expect(p).toContain("Post exactly one reply");
  });

  test("a root inline comment replies to itself", () => {
    const p = buildPullAgentPrompt({ purpose: "reply", pull: pull(), comment: { ...inline, replyToId: null }, post: true });
    expect(p).toContain("/comments/900/replies");
  });

  test("a conversation reply posts a PR comment", () => {
    const p = buildPullAgentPrompt({ purpose: "reply", pull: pull(), comment: conversation, post: true });
    expect(p).toContain("gh pr comment 42 --repo 'acme/widgets' --body-file");
    expect(p).toContain("hubot wrote:");
  });

  test("requires a comment", () => {
    expect(() => buildPullAgentPrompt({ purpose: "reply", pull: pull(), post: false })).toThrow();
  });
});

test("task titles", () => {
  expect(pullAgentTaskTitle({ purpose: "review", pull: pull() })).toBe("Review PR #42: Add widget resizing");
  expect(pullAgentTaskTitle({ purpose: "reply", pull: pull({ provider: "gitlab" }), comment: conversation }))
    .toBe("Reply to a comment from hubot on MR !42: Add widget resizing");
});

test("refs and posting support per provider", () => {
  expect(pullRef("github", 3)).toBe("#3");
  expect(pullRef("gitlab", 3)).toBe("!3");
  expect(pullRef("bitbucket", 3)).toBe("#3");
  expect(canAgentPost("github")).toBe(true);
  expect(canAgentPost("gitlab")).toBe(false);
  expect(canAgentPost("bitbucket")).toBe(false);
});
