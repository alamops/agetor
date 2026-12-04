/**
 * Migration 099 (pipeline helper columns) and the stored delegation rounds:
 * docs/architecture/persistence.md, "Migration 099".
 */
import { test, expect, describe, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { DelegationRound, Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-db-helpers-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const { db, tasks } = await import("./db.ts");
const { migrate } = await import("./migrate.ts");
const { migrations } = await import("./migrations/index.ts");
const { parsePipelineRunState, sanitizeStepRecord } = await import("./db-core/task-parsers.ts");

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: randomUUID(),
    title: "t",
    prompt: "p",
    agent: "claude-code",
    workdir: "/tmp/w",
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: null,
    effort: null,
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    references: [],
    backlog: [],
    plans: [],
    draft: null,
    column: "ready",
    runId: null,
    createdAt: 1000,
    updatedAt: 1000,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    ...overrides,
  };
}

const rawHelperColumns = (id: string) =>
  db
    .query<
      { helper_of_task_id: string | null; helper_round: number | null; helper_profile_id: string | null; updated_at: number },
      [string]
    >(`SELECT helper_of_task_id, helper_round, helper_profile_id, updated_at FROM tasks WHERE id = ?`)
    .get(id)!;

describe("migration 099", () => {
  test("adds three nullable columns and a partial index on top of 098, with no backfill, and is a no-op on a rerun", () => {
    const mem = new Database(":memory:");
    const at = migrations.findIndex((m) => m.id === "099_pipeline_helpers");
    expect(migrations[at - 1]?.id).toBe("098_antigravity_acp");
    migrate(mem, migrations.slice(0, at));
    mem.run(
      `INSERT INTO tasks (id, title, prompt, "column", agent, workdir, pipeline_parent_id, pipeline_step_id, created_at, updated_at)
       VALUES ('step', 't', 'p', 'review', 'claude-code', '/w', 'parent', 's1', 1, 4242)`,
    );

    expect(migrate(mem, migrations.slice(0, at + 1))).toEqual(["099_pipeline_helpers"]);

    const cols = mem
      .query<{ name: string; type: string; notnull: number; dflt_value: string | null }, []>(
        `SELECT name, type, "notnull", dflt_value FROM pragma_table_info('tasks') WHERE name LIKE 'helper_%' ORDER BY cid`,
      )
      .all();
    expect(cols).toEqual([
      { name: "helper_of_task_id", type: "TEXT", notnull: 0, dflt_value: null },
      { name: "helper_round", type: "INTEGER", notnull: 0, dflt_value: null },
      { name: "helper_profile_id", type: "TEXT", notnull: 0, dflt_value: null },
    ]);
    expect(
      mem.query(`SELECT helper_of_task_id, helper_round, helper_profile_id, updated_at FROM tasks WHERE id = 'step'`).get(),
    ).toEqual({ helper_of_task_id: null, helper_round: null, helper_profile_id: null, updated_at: 4242 });
    const plan = mem
      .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE helper_of_task_id = ?`)
      .all("step")
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain("idx_tasks_helper_of");
    expect(migrate(mem, migrations.slice(0, at + 1))).toEqual([]);
    mem.close();
  });
});

describe("helper columns", () => {
  test("insert round-trips the three fields through get, list and stepsForParent without touching updated_at", () => {
    const parentId = randomUUID();
    const helper = makeTask({
      pipelineParentId: parentId,
      helperOfTaskId: "step-task",
      helperRound: 2,
      helperProfileId: "profile-1",
    });
    const inserted = tasks.insert(helper);
    const expected = { helperOfTaskId: "step-task", helperRound: 2, helperProfileId: "profile-1", updatedAt: 1000 };

    expect(inserted).toMatchObject(expected);
    expect(tasks.get(helper.id)).toMatchObject(expected);
    expect(tasks.list().find((t) => t.id === helper.id)).toMatchObject(expected);
    expect(tasks.stepsForParent(parentId).map((t) => t.helperOfTaskId)).toEqual(["step-task"]);
    expect(tasks.get(helper.id)!.pipelineStepId).toBeNull();
    expect(rawHelperColumns(helper.id)).toEqual({
      helper_of_task_id: "step-task",
      helper_round: 2,
      helper_profile_id: "profile-1",
      updated_at: 1000,
    });
    tasks.delete(helper.id);
  });

  test("helper round 0 survives the round trip", () => {
    const helper = makeTask({ helperOfTaskId: "step-task", helperRound: 0, helperProfileId: "p" });
    tasks.insert(helper);
    expect(tasks.get(helper.id)!.helperRound).toBe(0);
    tasks.delete(helper.id);
  });

  test("an ordinary task reads the three fields as null", () => {
    const t = makeTask();
    tasks.insert(t);
    expect(tasks.get(t.id)).toMatchObject({ helperOfTaskId: null, helperRound: null, helperProfileId: null });
    tasks.delete(t.id);
  });

  test("the generic tasks.update neither detaches a helper nor turns a task into one", () => {
    const helper = makeTask({ helperOfTaskId: "step-task", helperRound: 1, helperProfileId: "profile-1" });
    const plain = makeTask();
    tasks.insert(helper);
    tasks.insert(plain);

    const detached = tasks.update(helper.id, {
      title: "renamed",
      helperOfTaskId: null,
      helperRound: null,
      helperProfileId: null,
    })!;
    expect(detached).toMatchObject({ title: "renamed", helperOfTaskId: "step-task", helperRound: 1, helperProfileId: "profile-1" });
    const attached = tasks.update(plain.id, { helperOfTaskId: "x", helperRound: 9, helperProfileId: "y" })!;
    expect(attached).toMatchObject({ helperOfTaskId: null, helperRound: null, helperProfileId: null });
    expect(rawHelperColumns(plain.id)).toMatchObject({ helper_of_task_id: null, helper_round: null, helper_profile_id: null });
    tasks.delete(helper.id);
    tasks.delete(plain.id);
  });
});

const record = (extra: Record<string, unknown> = {}) => ({
  seq: 1, stepId: "s1", taskId: "step-task", startedAt: 10, endedAt: null,
  outcome: null, handoff: null, nextStepIds: [], ...extra,
});

const round: DelegationRound = {
  seq: 1,
  requestedAt: 20,
  source: "mcp",
  nonce: "n0nce",
  helpers: [
    {
      taskId: "h1", profileId: "p1", persona: "Reviewer", task: "review", status: "succeeded",
      summary: "ok", artifacts: ["a.txt"], openQuestions: ["why?"],
    },
    { taskId: "h2", profileId: "p2", persona: "Tester", task: "test", status: "failed", error: "interrupted" },
    { taskId: "h3", profileId: "p2", persona: "Tester", task: "test more", status: "running" },
  ],
  rejected: [{ persona: "Nobody", reason: "unknown persona" }, { persona: "", reason: "bad block" }],
  deliveredAt: null,
};

describe("sanitizeStepRecord delegations", () => {
  test("a valid delegations array is kept exactly, delivered or not", () => {
    const rounds: DelegationRound[] = [{ ...round, deliveredAt: 99 }, { ...round, seq: 2, source: "block", helpers: [] }];
    expect(sanitizeStepRecord(record({ delegations: rounds }))!.delegations).toStrictEqual(rounds);
  });

  test("rounds survive the stored pipeline_run JSON", () => {
    const parsed = parsePipelineRunState(JSON.stringify({ pipelineId: "p", history: [record({ delegations: [round] })] }));
    expect(parsed!.history[0]!.delegations).toStrictEqual([round]);
  });

  test("a record that never delegated carries no delegations key", () => {
    for (const delegations of [undefined, null, "x", {}, [], [null, 5]]) {
      expect(Object.keys(sanitizeStepRecord(record({ delegations }))!)).not.toContain("delegations");
    }
  });

  test("a round without a usable seq or nonce is dropped; its valid neighbour stays", () => {
    const bad = [
      null, 7, "round",
      { ...round, seq: "1" },
      { ...round, seq: null },
      { ...round, nonce: "" },
      { ...round, nonce: 5 },
    ];
    expect(sanitizeStepRecord(record({ delegations: [...bad, round] }))!.delegations).toStrictEqual([round]);
  });

  test("bad round fields default one at a time without losing the helpers", () => {
    const [got] = sanitizeStepRecord(record({
      delegations: [{ ...round, requestedAt: "now", source: "carrier-pigeon", deliveredAt: "yes", rejected: "none" }],
    }))!.delegations!;
    expect(got).toStrictEqual({ ...round, requestedAt: 0, source: "block", deliveredAt: null, rejected: [] });
    const [noHelpers] = sanitizeStepRecord(record({ delegations: [{ ...round, helpers: "x" }] }))!.delegations!;
    expect(noHelpers).toStrictEqual({ ...round, helpers: [] });
  });

  test("malformed helpers and rejections are dropped or repaired field by field", () => {
    const [got] = sanitizeStepRecord(record({
      delegations: [{
        ...round,
        helpers: [
          null,
          { profileId: "p", persona: "no task id", task: "t", status: "running" },
          { taskId: "", persona: "empty id", status: "running" },
          {
            taskId: "h9", profileId: 4, persona: null, task: [], status: "queued",
            summary: 3, artifacts: ["a", 1, null], openQuestions: "q", error: {}, extra: "dropped",
          },
        ],
        rejected: [null, { persona: "x" }, { reason: "y" }, { persona: "ok", reason: "cap reached", extra: 1 }],
      }],
    }))!.delegations!;
    expect(got!.helpers).toStrictEqual([
      { taskId: "h9", profileId: "", persona: "", task: "", status: "failed", artifacts: ["a"] },
    ]);
    expect(got!.rejected).toStrictEqual([{ persona: "ok", reason: "cap reached" }]);
  });

  test("the delegate response kind is stored; an unknown one still collapses to null", () => {
    expect(sanitizeStepRecord(record({ responseKind: "delegate" }))!.responseKind).toBe("delegate");
    expect(sanitizeStepRecord(record({ responseKind: "delegated" }))!.responseKind).toBeNull();
  });
});
