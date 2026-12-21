import { describe, expect, test } from "bun:test";
import {
  buildPullAgentPrompt,
  canAgentAct,
  canAgentPost,
  pullAgentBaseRef,
  pullAgentTaskTitle,
  pullRef,
  purposeChangesCode,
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

describe("fix-checks prompt", () => {
  const checks = [{ name: "unit tests (windows)", url: "https://github.com/acme/widgets/runs/1" }];

  test("lists the failed checks, how to read their logs, and never loosens a test", () => {
    const p = buildPullAgentPrompt({ purpose: "fix-checks", pull: pull(), failedChecks: checks, post: true });
    expect(p).toContain("unit tests (windows) (https://github.com/acme/widgets/runs/1)");
    expect(p).toContain("gh run view <run-id>");
    expect(p).toContain("never skip, disable or loosen a test");
    expect(p).toContain("git push <remote> HEAD:'feature/resize'");
    expect(p).toContain("git remote get-url --push --all <remote>");
    expect(p).toContain("rebase your commits onto \`FETCH_HEAD\`");
    expect(p).toContain("Never force-push");
  });

  test("without push it commits and leaves the push to the user", () => {
    const p = buildPullAgentPrompt({ purpose: "fix-checks", pull: pull(), failedChecks: checks, post: false });
    expect(p).toContain("don't push: the user decides");
  });

  test("a fork's branch is never pushed to, even when asked", () => {
    const fork = pull({ crossRepo: true, headRepo: "fork/widgets" });
    expect(canAgentAct("fix-checks", fork)).toBe(false);
    const p = buildPullAgentPrompt({ purpose: "fix-checks", pull: fork, failedChecks: checks, post: true });
    expect(p).not.toContain("Never force-push");
    expect(p).toContain("the fork's branch");
  });

  test("an empty list asks the agent to find the failures itself", () => {
    expect(buildPullAgentPrompt({ purpose: "fix-checks", pull: pull(), failedChecks: [], post: false })).toContain("find the failing checks yourself");
  });
});

describe("address-reviews prompt", () => {
  test("numbers each thread and replies to its root on GitHub after a push", () => {
    const p = buildPullAgentPrompt({ purpose: "address-reviews", pull: pull(), threads: [inline], post: true });
    expect(p).toContain("1. octocat on `src/resize.ts:10–12`");
    expect(p).toContain("comments/<thread's comment id>/replies");
    expect(p).toContain("1 → 880");
    expect(p).toContain("don't resolve threads");
  });

  test("no thread replies on another provider or without a push", () => {
    expect(buildPullAgentPrompt({ purpose: "address-reviews", pull: pull({ provider: "gitlab" }), threads: [inline], post: true })).not.toContain("/replies");
    expect(buildPullAgentPrompt({ purpose: "address-reviews", pull: pull(), threads: [inline], post: false })).not.toContain("/replies");
  });

  test("the code purposes have their own titles and change code", () => {
    expect(pullAgentTaskTitle({ purpose: "fix-checks", pull: pull() })).toBe("Fix failing checks on PR #42: Add widget resizing");
    expect(pullAgentTaskTitle({ purpose: "address-reviews", pull: pull() })).toBe("Address review comments on PR #42: Add widget resizing");
    expect(purposeChangesCode("fix-checks")).toBe(true);
    expect(purposeChangesCode("address-reviews")).toBe(true);
    expect(purposeChangesCode("review")).toBe(false);
    expect(purposeChangesCode("reply")).toBe(false);
  });

  test("no prompt names the product", () => {
    for (const purpose of ["fix-checks", "address-reviews"] as const) {
      expect(buildPullAgentPrompt({ purpose, pull: pull(), threads: [inline], failedChecks: [], post: true }).toLowerCase()).not.toContain("agetor");
    }
  });
});

describe("buildPullAgentPrompt for an existing task", () => {
  const base: PullAgentPull = {
    provider: "github",
    repo: "acme/w",
    number: 42,
    title: "Add resizing",
    url: null,
    headRef: "feature/resize",
    baseRef: "main",
    headSha: "abc1234",
    crossRepo: false,
    headRepo: "acme/w",
  };

  test("a new task's prompt is unchanged without existingTask", () => {
    expect(buildPullAgentPrompt({ purpose: "review", pull: base, post: false, existingTask: null }))
      .toBe(buildPullAgentPrompt({ purpose: "review", pull: base, post: false }));
  });

  test("a review reads the fetched head without checking it out", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: base, post: false, existingTask: { onHeadBranch: false, repoPath: "/src/w" } });
    expect(p).toContain("its local clone is `/src/w`");
    expect(p).toContain("never stash, reset or discard it");
    expect(p).toContain("git diff 'origin/main...origin/feature/resize'");
    expect(p).not.toContain("fresh checkout");
    expect(p).not.toContain("this task is only the review");
  });

  test("a code change goes in a separate worktree", () => {
    const p = buildPullAgentPrompt({ purpose: "fix-checks", pull: base, post: true, failedChecks: [], existingTask: { onHeadBranch: false, repoPath: "/src/w" } });
    expect(p).toContain("git worktree add --detach <new directory> 'origin/feature/resize'");
    expect(p).toContain("HEAD:'feature/resize'");
  });

  test("a fork reads FETCH_HEAD after fetching the base first", () => {
    const fork = { ...base, crossRepo: true, headRepo: "someone/w" };
    const p = buildPullAgentPrompt({ purpose: "review", pull: fork, post: false, existingTask: { onHeadBranch: false, repoPath: "/src/w" } });
    expect(p).toContain("run `git fetch origin 'main'`, then fetch the PR's head with `git fetch origin pull/42/head`");
    expect(p).toContain("git rev-parse FETCH_HEAD");
    expect(p).toContain("git diff 'origin/main'...<head commit>");
  });

  test("a task already on the head branch fast-forwards it, keeping its own work out", () => {
    const p = buildPullAgentPrompt({ purpose: "address-reviews", pull: base, post: true, threads: [], existingTask: { onHeadBranch: true, repoPath: "/src/w" } });
    expect(p).toContain("Your working directory is on the PR's head branch `feature/resize`");
    expect(p).toContain("git merge --ff-only 'origin/feature/resize'");
    expect(p).toContain("never stash, reset or discard it");
    // Uncommitted edits or commits the PR doesn't have never ride along on a push.
    expect(p).toContain("git log 'origin/feature/resize..HEAD'");
    expect(p).toContain("git status --porcelain");
    expect(p).toContain("git branch --show-current");
    expect(p).toContain("make your changes in a separate worktree instead");
    expect(p).toContain("stop and say so rather than clearing it away");
  });

  test("refs from the provider are quoted wherever they go into a command", () => {
    const nasty = { ...base, headRef: "x;touch${IFS}pwned", baseRef: "main`id`" };
    for (const existingTask of [{ onHeadBranch: true, repoPath: "/src/w" }, { onHeadBranch: false, repoPath: "/src/w" }]) {
      for (const purpose of ["review", "fix-checks"] as const) {
        const p = buildPullAgentPrompt({ purpose, pull: nasty, post: false, failedChecks: [], existingTask });
        // A single-quoted span may hold a backtick; match it as a whole.
        const commands = [...p.matchAll(/`(git (?:'[^']*'|[^`'])*)`/g)].map((m) => m[1]!);
        expect(commands.length).toBeGreaterThan(0);
        // The refs do reach commands, so the check below has something to check.
        expect(commands.some((c) => c.includes("x;touch${IFS}pwned"))).toBe(true);
        if (purpose === "review") expect(commands.some((c) => c.includes("'origin/main`id`"))).toBe(true);
        for (const cmd of commands) {
          // Outside single quotes, no shell metacharacter from a ref is left.
          const unquoted = cmd.replace(/'[^']*'/g, "");
          expect(unquoted).not.toMatch(/[;$`]/);
        }
      }
    }
  });

  test("a review on the head branch reads the remote head, never local commits", () => {
    const p = buildPullAgentPrompt({ purpose: "review", pull: base, post: false, existingTask: { onHeadBranch: true, repoPath: "/src/w" } });
    expect(p).toContain("git diff 'origin/main...origin/feature/resize'");
    expect(p).not.toContain("git merge --ff-only");
    expect(p).not.toContain("...HEAD");
  });
});
