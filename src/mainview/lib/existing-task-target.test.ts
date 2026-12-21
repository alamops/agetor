import { describe, expect, test } from "bun:test";
import type { PipelineRunState, Task } from "../../shared/types.ts";
import {
  addMultiProjectPicks,
  existingTaskCandidates,
  existingTaskSearchText,
  existingTaskWhere,
  fileReferenceTokens,
  keepsMultiProjectPicks,
  NO_MULTI_PROJECT_PICKS,
  pruneMultiProjectPicks,
  existingTaskUnavailableReason,
  messageRunId,
  pipelineMessageTarget,
  referencesBlockedReason,
  taskInProject,
  taskOnBranch,
  taskTouchesProject,
} from "./existing-task-target";

function task(overrides: Partial<Task>): Task {
  return {
    id: "t",
    title: "Task",
    column: "review",
    workdir: "/repo",
    branch: null,
    runId: null,
    hasOpenableRun: true,
    archivedAt: null,
    pipelineParentId: null,
    helperOfTaskId: null,
    pipelineRun: null,
    pipelineId: null,
    updatedAt: 0,
    ...overrides,
  } as unknown as Task;
}

function run(overrides: Partial<PipelineRunState>): PipelineRunState {
  return {
    pipelineId: "p",
    pipelineName: "P",
    snapshot: {
      graph: {
        steps: [
          { id: "plan", name: "Plan" },
          { id: "build", name: "Build" },
          { id: "gate", name: "Approve", type: "human" },
        ],
        edges: [],
        startStepId: "plan",
      },
      maxSteps: 10,
      profiles: {},
      capturedAt: 0,
    },
    status: "running",
    active: [],
    joins: {},
    blocked: [],
    history: [],
    stepCount: 0,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  } as unknown as PipelineRunState;
}

function record(seq: number, stepId: string, taskId: string | null, human = false, endedAt: number | null = 1) {
  return { seq, stepId, taskId, startedAt: 0, endedAt, outcome: "succeeded", handoff: null, nextStepIds: [], human: human ? { decision: "approve" } : null };
}

describe("existingTaskCandidates", () => {
  test("leaves out archived tasks, pipeline steps and helpers", () => {
    const list = existingTaskCandidates([
      task({ id: "a" }),
      task({ id: "archived", archivedAt: 1 }),
      task({ id: "step", pipelineParentId: "p" }),
      task({ id: "helper", helperOfTaskId: "a" }),
    ], "/repo");
    expect(list.map((t) => t.id)).toEqual(["a"]);
  });

  test("same project first, then running before review, newest first", () => {
    const list = existingTaskCandidates([
      task({ id: "other-running", workdir: "/other", column: "running", updatedAt: 9 }),
      task({ id: "review-old", column: "review", updatedAt: 1 }),
      task({ id: "review-new", column: "review", updatedAt: 5 }),
      task({ id: "running", column: "running", updatedAt: 0 }),
    ], "/repo");
    expect(list.map((t) => t.id)).toEqual(["running", "review-new", "review-old", "other-running"]);
  });
});

describe("existingTaskUnavailableReason", () => {
  test("a task that never ran can't take a message", () => {
    expect(existingTaskUnavailableReason(task({ hasOpenableRun: false }))).toBe("This task hasn't run yet");
    expect(existingTaskUnavailableReason(task({ hasOpenableRun: false, runId: "r" }))).toBeNull();
    expect(existingTaskUnavailableReason(task({}))).toBeNull();
  });

  test("a pipeline needs a step that ran", () => {
    expect(existingTaskUnavailableReason(task({ pipelineId: "p", pipelineRun: run({}) }))).toBe("No step of this pipeline has run yet");
    expect(existingTaskUnavailableReason(task({ pipelineId: "p", pipelineRun: run({ history: [record(1, "plan", "s1")] as never }) }))).toBeNull();
  });
});

describe("pipelineMessageTarget", () => {
  test("the running agent step wins", () => {
    const r = run({
      active: [{ stepId: "build", taskId: "s2", seq: 2 }] as never,
      history: [record(1, "plan", "s1"), record(2, "build", "s2", false, null)] as never,
    });
    expect(pipelineMessageTarget(r)).toEqual({ taskId: "s2", stepId: "build", stepName: "Build", running: true });
  });

  test("the latest of parallel running steps", () => {
    const r = run({
      active: [{ stepId: "plan", taskId: "s1", seq: 3 }, { stepId: "build", taskId: "s2", seq: 4 }] as never,
      history: [record(3, "plan", "s1", false, null), record(4, "build", "s2", false, null)] as never,
    });
    expect(pipelineMessageTarget(r)?.taskId).toBe("s2");
  });

  test("a failed execution kept in active for Retry is not running", () => {
    const r = run({
      active: [{ stepId: "plan", taskId: "s1", seq: 1 }, { stepId: "build", taskId: "s2", seq: 2 }] as never,
      history: [record(1, "plan", "s1", false, null), record(2, "build", "s2")] as never,
    });
    expect(pipelineMessageTarget(r)).toEqual({ taskId: "s1", stepId: "plan", stepName: "Plan", running: true });
    const allEnded = run({
      active: [{ stepId: "build", taskId: "s2", seq: 2 }] as never,
      history: [record(1, "plan", "s1"), record(2, "build", "s2")] as never,
    });
    expect(pipelineMessageTarget(allEnded)).toEqual({ taskId: "s2", stepId: "build", stepName: "Build", running: false });
  });

  test("a human step is skipped: the last agent step that ran gets it", () => {
    const r = run({
      status: "review",
      history: [record(1, "plan", "s1"), record(2, "build", "s2"), record(3, "gate", null, true)] as never,
    });
    expect(pipelineMessageTarget(r)).toEqual({ taskId: "s2", stepId: "build", stepName: "Build", running: false });
  });

  test("nothing ran yet", () => {
    expect(pipelineMessageTarget(run({}))).toBeNull();
    expect(pipelineMessageTarget(null)).toBeNull();
  });
});

describe("messageRunId", () => {
  test("the live run, else the latest", () => {
    expect(messageRunId({ runId: "live" }, [{ id: "old" }])).toBe("live");
    expect(messageRunId({ runId: null }, [{ id: "newest" }, { id: "older" }])).toBe("newest");
    expect(messageRunId({ runId: null }, [])).toBeNull();
  });
});

describe("taskOnBranch", () => {
  test("a single-repository task of the project on the head branch", () => {
    expect(taskOnBranch(task({ branch: "agetor/x", checkoutBranch: "feat" }), "/repo", "feat")).toBe(true);
    expect(taskOnBranch(task({ checkoutBranch: "other" }), "/repo", "feat")).toBe(false);
    expect(taskOnBranch(task({ checkoutBranch: "feat", workdir: "/elsewhere" }), "/repo", "feat")).toBe(false);
    expect(taskOnBranch(task({ checkoutBranch: "feat", multiRepo: true }), "/repo", "feat")).toBe(false);
  });

  test("no positive observation (never seen, or detached) is not on the branch", () => {
    expect(taskOnBranch(task({ branch: "feat", checkoutBranch: null }), "/repo", "feat")).toBe(false);
    expect(taskOnBranch(task({ branch: "feat" }), "/repo", "feat")).toBe(false);
  });
});

describe("referencesBlockedReason", () => {
  const project = "/repo/app";
  const single = { workdir: project, repositories: null, multiRepo: false } as unknown as Task;
  const other = { workdir: "/repo/other", repositories: null, multiRepo: false } as unknown as Task;
  const multi = {
    workdir: "/workspaces/both",
    multiRepo: true,
    repositories: [
      { path: project, name: "app" },
      { path: "/repo/lib", name: "lib" },
    ],
  } as unknown as Task;

  test("allows references to a single-project task of the same project", () => {
    expect(referencesBlockedReason(single, project, "look at @src/a.ts", 2)).toBeNull();
  });

  test("blocks an @ token sent to a multi-repository task that includes the project", () => {
    expect(taskInProject(multi, project)).toBe(false);
    expect(referencesBlockedReason(multi, project, "look at @src/a.ts", 0)).toMatch(/another folder/);
  });

  test("blocks attached references sent to a multi-repository task", () => {
    expect(referencesBlockedReason(multi, project, "plain prompt", 1)).toMatch(/another folder/);
  });

  test("blocks @ tokens and attached references sent to another project's task", () => {
    expect(referencesBlockedReason(other, project, "see @README.md", 0)).toMatch(/another folder/);
    expect(referencesBlockedReason(other, project, "plain prompt", 3)).toMatch(/another folder/);
  });

  test("allows a prompt with no file references anywhere", () => {
    expect(referencesBlockedReason(multi, project, "plain prompt", 0)).toBeNull();
    expect(referencesBlockedReason(other, project, "plain prompt", 0)).toBeNull();
  });

  test("waits for a destination", () => {
    expect(referencesBlockedReason(null, project, "@a.ts", 1)).toBeNull();
  });
});

describe("multi-project tasks", () => {
  const project = "/repo/app";
  const multi = task({
    id: "m",
    title: "Cross-repo change",
    column: "running",
    workdir: "/data/worktrees/m",
    multiRepo: true,
    repositories: [
      { path: "/repo/lib", name: "lib", branch: "agetor/m-lib", checkoutBranch: "agetor/m-lib" },
      { path: project, name: "app", branch: "agetor/m-app", checkoutBranch: "feat/pr" },
    ] as unknown as Task["repositories"],
  });
  const elsewhere = task({
    id: "e",
    workdir: "/data/worktrees/e",
    multiRepo: true,
    repositories: [
      { path: "/repo/lib", name: "lib", branch: "b1", checkoutBranch: "b1" },
      { path: "/repo/web", name: "web", branch: "b2", checkoutBranch: "b2" },
    ] as unknown as Task["repositories"],
  });

  test("a multi-project task that includes the project counts as this project's", () => {
    expect(taskTouchesProject(multi, project)).toBe(true);
    expect(taskTouchesProject(elsewhere, project)).toBe(false);
  });

  test("lists it among this project's tasks, ahead of other projects", () => {
    const other = task({ id: "o", column: "running", workdir: "/repo/other", updatedAt: 9e12 });
    expect(existingTaskCandidates([other, elsewhere, multi], project).map((t) => t.id)).toEqual(["m", "o", "e"]);
  });

  test("its row names the projects, this one first, and this project's branch", () => {
    expect(existingTaskWhere(multi, project)).toBe("Running · 2 projects: app, lib · feat/pr");
  });

  test("search matches the names of its projects", () => {
    expect(existingTaskSearchText(multi)).toContain("app");
    expect(existingTaskSearchText(multi)).toContain("/repo/lib");
  });
});

describe("referencesBlockedReason: what counts as a file reference", () => {
  const project = "/repo/app";
  const other = { workdir: "/repo/other", repositories: null, multiRepo: false } as unknown as Task;
  const single = { workdir: project, repositories: null, multiRepo: false } as unknown as Task;

  test("an issue author's @login written by the seed is not a file reference", () => {
    const seed = "Work on acme/app#7\nAuthor: @reporter\n\n**@helper** (2026-01-01):\nthanks";
    expect(fileReferenceTokens(seed, seed)).toEqual([]);
    expect(referencesBlockedReason(other, project, seed, 0, { seed })).toBeNull();
  });

  test("an @ token the user added to the seed still counts", () => {
    const seed = "Author: @reporter";
    expect(referencesBlockedReason(other, project, `${seed}\nsee @src/a.ts`, 0, { seed })).toMatch(/another folder/);
  });

  test("a mention the seed wrote once still counts when the user adds it again", () => {
    const seed = "Author: @reporter";
    expect(fileReferenceTokens(`${seed}\nask @reporter`, seed)).toEqual(["@reporter"]);
    expect(referencesBlockedReason(other, project, `${seed}\nask @reporter`, 0, { seed })).toMatch(/another folder/);
  });

  test("a path-like token in provider text counts: the recipient would expand it", () => {
    const seed = "> See @README.md and @src/a.ts\nAuthor: @reporter, @app[bot]";
    expect(fileReferenceTokens(seed, seed)).toEqual(["@README.md", "@src/a.ts"]);
    expect(referencesBlockedReason(other, project, seed, 0, { seed })).toMatch(/another folder/);
    expect(referencesBlockedReason(single, project, seed, 0, { seed })).toBeNull();
  });

  test("references picked across several projects never go to an existing task", () => {
    expect(referencesBlockedReason(single, project, "see @backend/src/api.ts", 0, { sourceMultiRepo: true })).toMatch(/several projects/);
    expect(referencesBlockedReason(single, project, "plain", 1, { sourceMultiRepo: true })).toMatch(/several projects/);
    expect(referencesBlockedReason(single, project, "plain", 0, { sourceMultiRepo: true })).toBeNull();
  });
});

describe("multi-project picks", () => {
  test("only references kept from a multi-project selection count", () => {
    let picks = addMultiProjectPicks(NO_MULTI_PROJECT_PICKS, "see @app/src/a.ts", [{ path: "/w/app/b.ts" }]);
    expect(addMultiProjectPicks(picks, "see @app/src/a.ts", [{ path: "/w/app/b.ts" }])).toBe(picks);
    expect(keepsMultiProjectPicks(picks, "see @app/src/a.ts", "", [])).toBe(true);
    expect(keepsMultiProjectPicks(picks, "plain", "", [{ path: "/w/app/b.ts" }])).toBe(true);
    // Removed, then a single-project reference added afterwards.
    expect(keepsMultiProjectPicks(picks, "see @src/a.ts", "", [{ path: "/repo/app/c.ts" }])).toBe(false);
    // A project picked with nothing referenced leaves nothing behind.
    picks = addMultiProjectPicks(NO_MULTI_PROJECT_PICKS, "plain", []);
    expect(picks).toBe(NO_MULTI_PROJECT_PICKS);
    // Removed, then the same spelling added again from one project's listing.
    picks = addMultiProjectPicks(NO_MULTI_PROJECT_PICKS, "see @src/a.ts", [{ path: "/w/b.ts" }]);
    const kept = pruneMultiProjectPicks(picks, "see @src/a.ts", []);
    expect(kept.tokens.has("@src/a.ts")).toBe(true);
    expect(kept.refs.size).toBe(0);
    expect(pruneMultiProjectPicks(kept, "see @src/a.ts", [])).toBe(kept);
    const gone = pruneMultiProjectPicks(kept, "plain", []);
    expect(keepsMultiProjectPicks(gone, "plain\nsee @src/a.ts", "", [{ path: "/w/b.ts" }])).toBe(false);
    // A mention the seed wrote is never a pick.
    const seed = "Author: @reporter";
    picks = addMultiProjectPicks(NO_MULTI_PROJECT_PICKS, seed, []);
    expect(keepsMultiProjectPicks(picks, seed, seed, [])).toBe(false);
  });
});
