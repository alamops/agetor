import { expect, test } from "bun:test";
import { buildResolveConflictsPrompt, type ResolveConflictsPromptInput } from "./resolve-conflicts-prompt.ts";

function input(overrides: Partial<ResolveConflictsPromptInput> = {}): ResolveConflictsPromptInput {
  return {
    repo: "acme/widgets",
    number: 42,
    title: "Add widget resizing",
    headRef: "feature/resize",
    baseRef: "main",
    ...overrides,
  };
}

test("prompt includes the head branch as the checked-out branch", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("`feature/resize`");
});

test("prompt includes the base branch as a merge source via origin/<base>", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("origin/main");
});

test("prompt includes the PR number", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("PR #42");
});

test("prompt includes the repo", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("acme/widgets");
});

test("prompt instructs that both branches' changes matter", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("Both branches' changes matter here");
});

test("prompt explicitly instructs not to push", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("Do not push");
});

test("prompt includes a commit instruction referencing the PR number", () => {
  const prompt = buildResolveConflictsPrompt(input());
  expect(prompt).toContain("Commit the merge locally");
  expect(prompt).toContain("references PR #42");
});

test("different inputs produce correspondingly different output", () => {
  const a = buildResolveConflictsPrompt(input());
  const b = buildResolveConflictsPrompt(
    input({
      repo: "other/repo",
      number: 7,
      title: "Fix login bug",
      headRef: "fix/login",
      baseRef: "develop",
    }),
  );

  expect(a).not.toBe(b);
  expect(b).toContain("other/repo");
  expect(b).toContain("PR #7");
  expect(b).toContain("`fix/login`");
  expect(b).toContain("origin/develop");
  expect(b).not.toContain("acme/widgets");
  expect(b).not.toContain("`feature/resize`");
  expect(b).not.toContain("origin/main");
});

test("special characters in title don't break the prompt and core instructions survive", () => {
  const prompt = buildResolveConflictsPrompt(
    input({ title: `Fix "quotes" & <tags> \` backticks \${injection} 100%` }),
  );

  expect(prompt).toContain('Fix "quotes" & <tags> ` backticks ${injection} 100%');
  expect(prompt).toContain("PR #42");
  expect(prompt).toContain("Both branches' changes matter here");
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("Commit the merge locally");
});

test("a multi-repository checkout names the repository directory and never claims the workspace root is the branch", () => {
  const prompt = buildResolveConflictsPrompt(input({
    repositoryPath: "/data/worktrees/t1/frontend",
    repositoryName: "frontend",
  }));
  // The agent's cwd is the non-git workspace root: every command must run in
  // the named checkout.
  expect(prompt).toContain("workspace root");
  expect(prompt).toContain("not itself a git repository");
  expect(prompt).toContain("`/data/worktrees/t1/frontend`");
  expect(prompt).toContain("workspace subdirectory `frontend`");
  expect(prompt).toContain("cd '/data/worktrees/t1/frontend' && git fetch origin");
  expect(prompt).toContain("origin/main");
  // The old single-repository wording asserted the agent was already on the
  // head branch, which is false at the workspace root.
  expect(prompt).not.toContain("You're already on the PR's head branch");
  expect(prompt).toContain("Both branches' changes matter here");
  expect(prompt).toContain("Do not push");
});

test("a repository path with a quote is shell-quoted safely", () => {
  const prompt = buildResolveConflictsPrompt(input({
    repositoryPath: "/tmp/it's/repo",
  }));
  expect(prompt).toContain("cd '/tmp/it'\\''s/repo' && git fetch origin");
});

test("null title drops the dash/quotes clause but keeps the rest of the template intact", () => {
  const prompt = buildResolveConflictsPrompt(input({ title: null }));
  const firstLine = prompt.split("\n")[0];

  expect(firstLine).toBe("Resolve the merge conflicts blocking acme/widgets PR #42.");
  expect(firstLine).not.toContain("—");
  expect(firstLine).not.toContain('"');
  expect(prompt).toContain("`feature/resize`");
  expect(prompt).toContain("origin/main");
  expect(prompt).toContain("Both branches' changes matter here");
  expect(prompt).toContain("Do not push");
  expect(prompt).toContain("Commit the merge locally");
  expect(prompt).toContain("references PR #42");
});

test("an existing task off the head branch merges in a separate worktree", () => {
  const p = buildResolveConflictsPrompt(input({ existingTask: { onHeadBranch: false, repoPath: "/src/w" } }));
  expect(p).toContain("its local clone is `/src/w`");
  expect(p).toContain("git worktree add --detach <new directory> 'origin/");
  expect(p).not.toContain("You're already on the PR's head branch");
});

test("an existing task on the head branch fast-forwards before merging", () => {
  const p = buildResolveConflictsPrompt(input({ existingTask: { onHeadBranch: true, repoPath: "/src/w" } }));
  expect(p).toContain("git merge --ff-only 'origin/");
  expect(p).toContain("stop and say so");
  expect(p).toContain("never stash, reset or discard it");
  // Uncommitted edits keep the checkout untouched: the merge goes elsewhere.
  expect(p).toContain("git status --porcelain");
  expect(p).toContain("git branch --show-current");
  expect(p).toContain("git log 'origin/feature/resize..HEAD'");
  expect(p).toContain("do the merge in a separate worktree instead");
  expect(p).toContain("rather than clearing it away");
});
