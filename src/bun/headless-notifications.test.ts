// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * The pure policy of src/bun/headless-notifications.ts. The expected titles,
 * bodies and kinds are the ones the webview raises (src/mainview/lib/toasts.ts
 * via App.tsx's global-event handler): "Waiting on you", "Task succeeded",
 * "Task failed" (+ " — agetor restarted while running" for an orphaned run),
 * "API error — retry", "Session ended", "Message not delivered", "N files sent
 * to you". Pinning them here keeps a headless notification reading exactly like
 * an app one.
 *
 * Imports `headless-notifications.ts`, which reaches `db.ts` through its
 * installer's imports, so AGETOR_DATA_DIR is pointed at a scratch dir before
 * the dynamic import (house rule: db.ts opens and migrates on module load).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GlobalEvent, PipelineBlock, PipelineBlockKind, PipelineRunStatus } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

let dataDir = "";
let prevDataDir: string | undefined;
let headlessNotificationFor: typeof import("./headless-notifications.ts").headlessNotificationFor;
let isHeadlessNotificationsEnabled: typeof import("./headless-notifications.ts").isHeadlessNotificationsEnabled;
let shouldPostHeadlessNotifications: typeof import("./headless-notifications.ts").shouldPostHeadlessNotifications;

let createHeadlessNotificationHandler: typeof import("./headless-notifications.ts").createHeadlessNotificationHandler;
let decideOwedPipelineAlert: typeof import("./headless-notifications.ts").decideOwedPipelineAlert;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  prevDataDir = process.env.AGETOR_DATA_DIR;
  dataDir = mkdtempSync(path.join(tmpdir(), "agetor-headless-notif-"));
  process.env.AGETOR_DATA_DIR = dataDir;
  const mod = await import("./headless-notifications.ts");
  headlessNotificationFor = mod.headlessNotificationFor;
  isHeadlessNotificationsEnabled = mod.isHeadlessNotificationsEnabled;
  shouldPostHeadlessNotifications = mod.shouldPostHeadlessNotifications;
  createHeadlessNotificationHandler = mod.createHeadlessNotificationHandler;
  decideOwedPipelineAlert = mod.decideOwedPipelineAlert;
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (prevDataDir === undefined) delete process.env.AGETOR_DATA_DIR;
  else process.env.AGETOR_DATA_DIR = prevDataDir;
  rmTestDataDir(dataDir);
});

const TASKS: Record<string, { title: string; agent?: string; pipelineName?: string; lead?: boolean }> = {
  t1: { title: "Fix bug", agent: "claude-code" },
  bare: { title: "No agent" },
  lead: { title: "Storefront", agent: "claude-code", lead: true },
  p1: { title: "Ship it", pipelineName: "Pipe" },
  s1: { title: "Pipe · Review", agent: "codex" },
  s2: { title: "Unprefixed step", agent: "codex" },
};
const lookup = (id: string) => TASKS[id] ?? null;
const f = (ev: GlobalEvent, ctx?: { prevPipelineStatus?: PipelineRunStatus | null }) =>
  headlessNotificationFor(ev, lookup, ctx);

describe.skipIf(AGETOR_WINDOWS_SKIP)("interaction", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("pending → Waiting on you, naming the task and its harness", () => {
    expect(
      f({ kind: "interaction", taskId: "t1", runId: "r", state: "pending", interactionId: "i", ts: 1 }),
    ).toEqual({ title: "Waiting on you", body: "Fix bug · claude-code", taskId: "t1", kind: "waiting" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task with no agent is named by its title alone", () => {
    expect(
      f({ kind: "interaction", taskId: "bare", runId: "r", state: "pending", interactionId: "i", ts: 1 })?.body,
    ).toBe("No agent");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a resolved interaction posts nothing", () => {
    expect(
      f({ kind: "interaction", taskId: "t1", runId: "r", state: "resolved", interactionId: "i", ts: 1 }),
    ).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hidden step is retargeted at its parent: parent title, step name in the body, parent id", () => {
    expect(
      f({
        kind: "interaction", taskId: "s1", runId: "r", state: "pending", interactionId: "i", ts: 1,
        pipelineParentId: "p1",
      }),
    ).toEqual({ title: "Waiting on you", body: "Ship it · Review", taskId: "p1", kind: "waiting" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a step title without the pipeline-name prefix is used whole", () => {
    expect(
      f({
        kind: "interaction", taskId: "s2", runId: "r", state: "pending", interactionId: "i", ts: 1,
        pipelineParentId: "p1",
      })?.body,
    ).toBe("Ship it · Unprefixed step");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unknown parent falls back to the event's pipelineParentTitle, then a short id", () => {
    const base = {
      kind: "interaction", taskId: "s1", runId: "r", state: "pending", interactionId: "i", ts: 1,
      pipelineParentId: "gone-parent-id",
    } as const;
    expect(f({ ...base, pipelineParentTitle: "Carried title" } as GlobalEvent)?.body).toStartWith("Carried title");
    const fallback = f(base as GlobalEvent);
    expect(fallback?.taskId).toBe("gone-parent-id");
    expect(fallback?.body).toStartWith("Pipeline gone-pa");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unknown task is named by a short id", () => {
    expect(
      f({ kind: "interaction", taskId: "abcdefghij", runId: "r", state: "pending", interactionId: "i", ts: 1 })?.body,
    ).toBe("Task abcdefg");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("run-status", () => {
  const rs = (status: string, extra: object = {}) =>
    f({ kind: "run-status", taskId: "t1", runId: "r", status, ts: 1, ...extra } as GlobalEvent);

  test.skipIf(AGETOR_WINDOWS_SKIP)("succeeded → Task succeeded", () => {
    expect(rs("succeeded")).toEqual({
      title: "Task succeeded", body: "Fix bug · claude-code", taskId: "t1", kind: "succeeded",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a project's orchestrator replies, it does not succeed", () => {
    expect(rs("succeeded", { taskId: "lead" })).toMatchObject({ title: "New reply", body: "Storefront · Orchestrator", kind: "succeeded" });
    expect(rs("failed", { taskId: "lead" })).toMatchObject({ title: "No reply: the run failed", body: "Storefront · Orchestrator", kind: "failed" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("failed → Task failed", () => {
    expect(rs("failed")).toEqual({
      title: "Task failed", body: "Fix bug · claude-code", taskId: "t1", kind: "failed",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("orphaned → Task failed with the restart reason", () => {
    expect(rs("orphaned")).toEqual({
      title: "Task failed",
      body: "Fix bug · claude-code — agetor restarted while running",
      taskId: "t1",
      kind: "failed",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("cancelled is silent (the user asked for it)", () => {
    expect(rs("cancelled")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hidden step's own settle never notifies", () => {
    for (const status of ["succeeded", "failed", "orphaned"]) {
      expect(
        f({ kind: "run-status", taskId: "s1", runId: "r", status, ts: 1, pipelineParentId: "p1" } as GlobalEvent),
      ).toBeNull();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("column", () => {
  const col = (reason: string | undefined, extra: object = {}, column = "blocked") =>
    f({ kind: "column", taskId: "t1", runId: null, column, prev: "running", ts: 1, reason, ...extra } as GlobalEvent);

  test.skipIf(AGETOR_WINDOWS_SKIP)("blocked by reason maps to the webview's heading and kind", () => {
    expect(col("api-error")).toEqual({
      title: "API error — retry", body: "Fix bug · claude-code", taskId: "t1", kind: "api-error",
    });
    expect(col("session-died")).toMatchObject({ title: "Session ended", kind: "session-ended" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("approval and an unset reason are the generic blocked → Waiting on you", () => {
    expect(col("approval")).toMatchObject({ title: "Waiting on you", kind: "blocked" });
    expect(col(undefined)).toMatchObject({ title: "Waiting on you", kind: "blocked" });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pipeline parent's reason:\"pipeline\" block with no question behind it posts \"Pipeline needs you\"", () => {
    expect(col("pipeline", { taskId: "p1" })).toEqual({
      title: "Waiting on you", body: "Ship it · Pipeline needs you", taskId: "p1", kind: "blocked",
    });
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("...and stays silent while a step's question already holds the parent's notification", () => {
    expect(
      headlessNotificationFor(
        { kind: "column", taskId: "p1", runId: null, column: "blocked", prev: "running", ts: 1, reason: "pipeline" } as GlobalEvent,
        lookup,
        { hasPendingQuestion: true },
      ),
    ).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hidden step's own blocked transition is silent", () => {
    expect(col("api-error", { pipelineParentId: "p1" })).toBeNull();
    expect(col(undefined, { pipelineParentId: "p1" })).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("only the blocked column notifies", () => {
    expect(col(undefined, {}, "review")).toBeNull();
    expect(col(undefined, {}, "running")).toBeNull();
    expect(col("api-error", {}, "ready")).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("files-sent", () => {
  const fs = (count: number, caption: string | null, extra: object = {}) =>
    f({ kind: "files-sent", taskId: "t1", runId: "r", count, caption, proactive: false, ts: 1, ...extra } as GlobalEvent);

  test.skipIf(AGETOR_WINDOWS_SKIP)("singular and plural titles", () => {
    expect(fs(1, null)).toEqual({ title: "1 file sent to you", body: "Fix bug · claude-code", taskId: "t1", kind: "files-sent" });
    expect(fs(2, null)?.title).toBe("2 files sent to you");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the caption's first line is appended to the body", () => {
    expect(fs(2, "hi\nthere")?.body).toBe("Fix bug · claude-code — hi");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a blank caption adds nothing", () => {
    expect(fs(2, "  \nsecond")?.body).toBe("Fix bug · claude-code");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a long caption is cut at 120 characters with an ellipsis", () => {
    const body = fs(1, "x".repeat(200))?.body ?? "";
    expect(body).toBe(`Fix bug · claude-code — ${"x".repeat(120)}…`);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a hidden step's files are retargeted at the parent", () => {
    expect(fs(1, null, { taskId: "s1", pipelineParentId: "p1" })).toEqual({
      title: "1 file sent to you", body: "Ship it · Review", taskId: "p1", kind: "files-sent",
    });
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("pipeline", () => {
  const pl = (status: PipelineRunStatus, prev?: PipelineRunStatus | null) =>
    f({ kind: "pipeline", taskId: "p1", status, activeStepIds: [], stepCount: 2, ts: 1 }, { prevPipelineStatus: prev });

  test.skipIf(AGETOR_WINDOWS_SKIP)("done is notified on the transition into it", () => {
    expect(pl("done", "running")).toEqual({
      title: "Task succeeded", body: "Ship it · Pipeline finished", taskId: "p1", kind: "pipeline-finished",
    });
    expect(pl("done", null)?.kind).toBe("pipeline-finished");
    expect(pl("done")?.kind).toBe("pipeline-finished");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a repeat of done is not notified again", () => {
    expect(pl("done", "done")).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("other statuses never notify here", () => {
    for (const s of ["running", "blocked", "cancelled", "idle"] as PipelineRunStatus[]) {
      expect(pl(s, "running")).toBeNull();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("events that never notify", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("update / send-failed / fx-auto-resume", () => {
    expect(f({ kind: "update", taskId: "t1", ts: 1 } as unknown as GlobalEvent)).toBeNull();
    expect(
      f({ kind: "send-failed", taskId: "t1", reason: "x", savedToBacklog: true, ts: 1 } as unknown as GlobalEvent),
    ).toBeNull();
    expect(f({ kind: "fx-auto-resume", taskId: "t1", ts: 1 } as unknown as GlobalEvent)).toBeNull();
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("isHeadlessNotificationsEnabled", () => {
  // macOS and Linux (Windows skips these suites); Linux posts only when a helper resolves.
  const supported = process.platform === "darwin" || process.platform === "linux";

  test.skipIf(AGETOR_WINDOWS_SKIP)("=0 turns it off anywhere", () => {
    expect(isHeadlessNotificationsEnabled({ AGETOR_HEADLESS_NOTIFICATIONS: "0" })).toBe(false);
    expect(isHeadlessNotificationsEnabled({ AGETOR_HEADLESS_NOTIFICATIONS: "0", NODE_ENV: "production" })).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("=1 forces it on (macOS and Linux), even under NODE_ENV=test", () => {
    expect(isHeadlessNotificationsEnabled({ AGETOR_HEADLESS_NOTIFICATIONS: "1", NODE_ENV: "test" })).toBe(supported);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("unset under NODE_ENV=test is off", () => {
    expect(isHeadlessNotificationsEnabled({ NODE_ENV: "test" })).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("unset otherwise is on (macOS and Linux)", () => {
    expect(isHeadlessNotificationsEnabled({})).toBe(supported);
    expect(isHeadlessNotificationsEnabled({ NODE_ENV: "production" })).toBe(supported);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("shouldPostHeadlessNotifications", () => {
  // macOS and Linux (Windows skips these suites); Linux posts only when a helper resolves.
  const supported = process.platform === "darwin" || process.platform === "linux";
  const on = { AGETOR_HEADLESS_NOTIFICATIONS: "1" };

  test.skipIf(AGETOR_WINDOWS_SKIP)("needs a notifier helper that resolves, even when forced on", () => {
    expect(shouldPostHeadlessNotifications(on, () => "/x/notifier")).toBe(supported);
    // No helper → no sink: the route keeps answering 501 and `logs --notify`
    // falls back to the installed app's helper instead of a silent 200.
    expect(shouldPostHeadlessNotifications(on, () => null)).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a helper alone doesn't override the policy", () => {
    expect(shouldPostHeadlessNotifications({ AGETOR_HEADLESS_NOTIFICATIONS: "0" }, () => "/x/notifier")).toBe(false);
    expect(shouldPostHeadlessNotifications({ NODE_ENV: "test" }, () => "/x/notifier")).toBe(false);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the helper isn't resolved when the policy already says no", () => {
    let resolved = 0;
    expect(
      shouldPostHeadlessNotifications({ AGETOR_HEADLESS_NOTIFICATIONS: "0" }, () => {
        resolved += 1;
        return "/x/notifier";
      }),
    ).toBe(false);
    expect(resolved).toBe(0);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("by default it resolves through the env it was given (AGETOR_NOTIFIER_BIN)", () => {
    expect(shouldPostHeadlessNotifications({ ...on, AGETOR_NOTIFIER_BIN: "/x/notifier" })).toBe(supported);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("stateful handler: \"Pipeline needs you\" for a block with no step question", () => {
  type Row = {
    column?: string;
    archivedAt?: number | null;
    pipelineRun?: { status: PipelineRunStatus; blocked: PipelineBlock[] } | null;
  };
  function harness(rows: Record<string, Row> = {}) {
    const posted: Array<{ title: string; body: string; taskId: string; kind?: string }> = [];
    const handle = createHeadlessNotificationHandler({
      lookup,
      readTask: (id) => (rows[id] ?? null) as ReturnType<Parameters<typeof createHeadlessNotificationHandler>[0]["readTask"]>,
      post: (n) => { posted.push(n as (typeof posted)[number]); },
    });
    return { posted, handle, rows };
  }
  const blockedCol = (taskId = "p1"): GlobalEvent =>
    ({ kind: "column", taskId, runId: null, column: "blocked", prev: "running", ts: 1, reason: "pipeline" }) as GlobalEvent;
  const ask = (state: "pending" | "resolved", id: string, step = "s1"): GlobalEvent =>
    ({ kind: "interaction", taskId: step, runId: "r", state, interactionId: id, ts: 1, pipelineParentId: "p1" }) as GlobalEvent;

  test.skipIf(AGETOR_WINDOWS_SKIP)("taskIdsFor names every task the next event can read: its own, its parent, and the owed-alert steps", () => {
    const { handle } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [] } } });
    expect(handle.taskIdsFor(ask("pending", "q1", "s1")).sort()).toEqual(["p1", "s1"]);
    // A pending question on a blocked run owes the parent's alert; answering it records the step.
    handle(ask("pending", "q1", "s1"));
    handle(ask("resolved", "q1", "s1"));
    expect(handle.taskIdsFor({ kind: "run-status", taskId: "s2", runId: "r", status: "succeeded", ts: 1 } as GlobalEvent).sort())
      .toEqual(["p1", "s1", "s2"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a pipeline-reason block with nothing pending posts once; the pipeline event that follows does not re-post", () => {
    const { posted, handle } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: "s1", stepId: "a", kind: "step-failed", message: "x" }] } } });
    handle(blockedCol());
    handle({ kind: "pipeline", taskId: "p1", status: "blocked", activeStepIds: [], stepCount: 1, ts: 2 } as GlobalEvent);
    expect(posted).toEqual([
      { title: "Waiting on you", body: "Ship it · Pipeline needs you", taskId: "p1", kind: "blocked" },
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a block raised while a step's question is pending is owed: silent now, raised once the question is answered and the run is still blocked", () => {
    const { posted, handle, rows } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: null, stepId: "a", kind: "step-cap", message: "cap" }] } } });
    handle(ask("pending", "i1"));
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review"]); // the retargeted question
    handle(blockedCol());
    expect(posted).toHaveLength(1); // silent: the question holds the slot
    handle(ask("resolved", "i1"));
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review", "Ship it · Pipeline needs you"]);
    // not raised twice
    handle({ kind: "pipeline", taskId: "p1", status: "blocked", activeStepIds: [], stepCount: 1, ts: 3 } as GlobalEvent);
    expect(posted).toHaveLength(2);
    expect(rows.p1).toBeDefined();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the owed alert is dropped when the run left blocked by the time the question is answered", () => {
    const { posted, handle, rows } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: "s1", stepId: "a", kind: "step-blocked", message: "waiting" }] } } });
    handle(ask("pending", "i1"));
    handle(blockedCol());
    rows.p1 = { column: "running", pipelineRun: { status: "running", blocked: [] } };
    handle(ask("resolved", "i1"));
    expect(posted).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an answered question's own step-blocked block does not trigger the alert (it lasts until the step runs again)", () => {
    const { posted, handle } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: "s1", stepId: "a", kind: "step-blocked", message: "waiting" }] } } });
    handle(ask("pending", "i1"));
    handle(blockedCol());
    handle(ask("resolved", "i1"));
    expect(posted).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a step question arriving on an already-blocked run owes the alert it displaces", () => {
    const { posted, handle } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: null, stepId: "a", kind: "join-incomplete", message: "j" }] } } });
    handle(ask("pending", "i1"));
    handle(ask("resolved", "i1"));
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review", "Ship it · Pipeline needs you"]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a review transition keeps a sibling's pending question and its owed alert (R-S4)", () => {
    const { posted, handle } = harness({
      p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: "s1", stepId: "a", kind: "step-failed", message: "x" }] } },
    });
    handle(ask("pending", "i1"));
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review"]);
    // A human gate opens on the same run: the review banner is added, but the
    // question is still pending. Like the webview, `review` must not forget it.
    handle({ kind: "pipeline", taskId: "p1", status: "review", activeStepIds: [], stepCount: 2, humanStepSeqs: [2], runStartedAt: 10, ts: 2 } as GlobalEvent);
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review", "Ship it · Pipeline needs your review"]);
    // The run later blocks on something else while the question is unanswered:
    // the question still holds the parent's single notification (no generic cue).
    handle(blockedCol());
    expect(posted).toHaveLength(2);
    // Answering it then raises the owed "Pipeline needs you" — the bookkeeping
    // survived the review transition instead of being dropped with it.
    handle(ask("resolved", "i1"));
    expect(posted.map((p) => p.body)).toEqual([
      "Ship it · Review",
      "Ship it · Pipeline needs your review",
      "Ship it · Pipeline needs you",
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a step running again ends the answered-question exemption for its block", () => {
    const { posted, handle } = harness({ p1: { column: "blocked", pipelineRun: { status: "blocked", blocked: [{ taskId: "s1", stepId: "a", kind: "step-blocked", message: "waiting" }] } } });
    handle(ask("pending", "i1"));
    handle(blockedCol());
    handle(ask("resolved", "i1"));
    expect(posted).toHaveLength(1);
    handle({ kind: "column", taskId: "s1", runId: null, column: "running", prev: "blocked", ts: 4, pipelineParentId: "p1" } as GlobalEvent);
    handle({ kind: "pipeline", taskId: "p1", status: "blocked", activeStepIds: [], stepCount: 1, ts: 5 } as GlobalEvent);
    // The exemption ended, and s1's row is not running: its (still recorded) block now counts.
    expect(posted.map((p) => p.body)).toEqual(["Ship it · Review", "Ship it · Pipeline needs you"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("decideOwedPipelineAlert", () => {
  const blocked = (b: Array<{ taskId: string | null; kind: PipelineBlockKind }>) => ({
    pipelineRun: { status: "blocked" as PipelineRunStatus, blocked: b.map((x) => ({ ...x, stepId: null, message: "" })) },
  });
  const never = () => false;

  test.skipIf(AGETOR_WINDOWS_SKIP)("drop for a missing, archived or no-longer-blocked parent", () => {
    expect(decideOwedPipelineAlert(new Set(), null, never)).toBe("drop");
    expect(decideOwedPipelineAlert(new Set(), { archivedAt: 1, ...blocked([{ taskId: null, kind: "step-cap" }]) }, never)).toBe("drop");
    expect(decideOwedPipelineAlert(new Set(), { pipelineRun: { status: "running", blocked: [] } }, never)).toBe("drop");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("raise for a run-level block or an unanswered task block; wait when only answered/running steps block", () => {
    expect(decideOwedPipelineAlert(new Set(), blocked([{ taskId: null, kind: "step-cap" }]), never)).toBe("raise");
    expect(decideOwedPipelineAlert(new Set(), blocked([{ taskId: "s1", kind: "handoff-missing" }]), never)).toBe("raise");
    expect(decideOwedPipelineAlert(new Set(["s1"]), blocked([{ taskId: "s1", kind: "step-blocked" }]), never)).toBe("wait");
    expect(decideOwedPipelineAlert(new Set(), blocked([{ taskId: "s1", kind: "step-failed" }]), (id) => id === "s1")).toBe("wait");
    // an answered question only exempts a step-blocked block, not a real failure
    expect(decideOwedPipelineAlert(new Set(["s1"]), blocked([{ taskId: "s1", kind: "step-failed" }]), never)).toBe("raise");
  });
});

// ── Human gates ─────────────────────────────────────────────────────────

describe.skipIf(AGETOR_WINDOWS_SKIP)("pipeline human gates", () => {
  function harness() {
    const posted: Array<{ title: string; body: string; taskId: string; kind?: string }> = [];
    const handle = createHeadlessNotificationHandler({
      lookup,
      readTask: () => null,
      post: (n) => { posted.push(n as (typeof posted)[number]); },
    });
    return { posted, handle };
  }
  const review = (seqs: number[], runStartedAt = 10): GlobalEvent =>
    ({ kind: "pipeline", taskId: "p1", status: "review", activeStepIds: [], stepCount: 2, humanStepSeqs: seqs, runStartedAt, ts: 1 }) as GlobalEvent;

  test.skipIf(AGETOR_WINDOWS_SKIP)("a gate the orchestrator of the project decides is announced only once it is the user's", () => {
    const { posted, handle } = harness();
    handle({ ...review([2]), leadReviews: true } as GlobalEvent);
    expect(posted).toEqual([]);
    handle(review([2]));
    expect(posted).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("one review notification per gate announcement; a repeat persist is silent; a later gate notifies once more", () => {
    const { posted, handle } = harness();
    handle(review([2]));
    expect(posted).toEqual([
      { title: "Pipeline needs your review", body: "Ship it · Pipeline needs your review", taskId: "p1", kind: "blocked" },
    ]);
    handle(review([2]));
    expect(posted).toHaveLength(1);
    handle(review([2, 4]));
    expect(posted.map((p) => p.body)).toEqual([
      "Ship it · Pipeline needs your review",
      "Ship it · Pipeline needs your review (2 gates)",
    ]);
    handle(review([2, 4]));
    expect(posted).toHaveLength(2);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two gates opened by one persist raise ONE alert naming both (R-S2)", () => {
    const { posted, handle } = harness();
    handle(review([2, 4]));
    expect(posted).toEqual([
      { title: "Pipeline needs your review", body: "Ship it · Pipeline needs your review (2 gates)", taskId: "p1", kind: "blocked" },
    ]);
    // Both seqs were marked announced by the single alert: a repeat is silent.
    handle(review([2, 4]));
    expect(posted).toHaveLength(1);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a third gate opening while two are pending re-alerts, naming all three", () => {
    const { posted, handle } = harness();
    handle(review([2, 4]));
    handle(review([2, 4, 6]));
    expect(posted.map((p) => p.body)).toEqual([
      "Ship it · Pipeline needs your review (2 gates)",
      "Ship it · Pipeline needs your review (3 gates)",
    ]);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a new run generation announces its gates afresh", () => {
    const { posted, handle } = harness();
    handle(review([2], 10));
    handle(review([2], 20));
    expect(posted).toHaveLength(2);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stopped run (cancelled) sends nothing", () => {
    const { posted, handle } = harness();
    handle({ kind: "pipeline", taskId: "p1", status: "cancelled", activeStepIds: [], stepCount: 1, humanStepSeqs: [], runStartedAt: 10, ts: 1 } as GlobalEvent);
    expect(posted).toHaveLength(0);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("harness stacks", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a succeeded turn held on the agent host's background work is silent (T33 F-D)", () => {
    expect(f({ kind: "run-status", taskId: "t1", runId: "r1", status: "succeeded", reason: "held", ts: 1 })).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an old run's harness-swap/exhausted failure is silent", () => {
    expect(f({ kind: "run-status", taskId: "t1", runId: "r1", status: "failed", reason: "harness-swap", ts: 1 })).toBeNull();
    expect(f({ kind: "run-status", taskId: "t1", runId: "r1", status: "failed", reason: "harness-exhausted", ts: 1 })).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("blocked reasons read as a stack problem, not a generic wait", () => {
    const exhausted = f({
      kind: "column", taskId: "t1", runId: "r1", column: "blocked", prev: "running", reason: "harness-exhausted", ts: 1,
    });
    expect(exhausted?.title).toBe("Stack out of quota");
    const unusable = f({
      kind: "column", taskId: "t1", runId: "r1", column: "blocked", prev: "running", reason: "harness-swap-failed", ts: 1,
    });
    expect(unusable?.title).toBe("No usable backup account");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a swap event posts a quiet account-switched notification", () => {
    const n = f({
      kind: "harness-swap", taskId: "t1", from: "a", to: "b", fromLabel: "Work", toLabel: "Backup",
      reason: "quota", position: 2, count: 3, ts: 1,
    });
    expect(n?.title).toBe("Account switched");
    expect(n?.kind).toBe("harness-swap");
    expect(n?.body).toContain("Work → Backup");
    expect(n?.body).not.toContain("@");
    expect(n?.body).toContain("(2/3)");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a swap notification omits the position for a stack under two accounts", () => {
    const n = f({
      kind: "harness-swap", taskId: "t1", from: "a", to: "b", fromLabel: "Work", toLabel: "Backup",
      reason: "quota", position: 1, count: 1, ts: 1,
    });
    expect(n?.body).toContain("Work → Backup");
    expect(n?.body).not.toContain("(1/1)");
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("headless device notifications", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a device notification reaches the notifier helper under the device id; dispose stops it", async () => {
    const stubDir = mkdtempSync(path.join(tmpdir(), "agetor-headless-device-"));
    const log = path.join(stubDir, "argv.log");
    const bin = path.join(stubDir, "notifier");
    // Records each post's argv (one line) and acks it like the real helper; `--list` prints the header.
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "--list" ]; then echo "${(await import("./notifier.ts")).NOTIFIER_LIST_HEADER}"; exit 0; fi
echo "$@" >> "${log}"
while [ $# -gt 0 ]; do if [ "$1" = "--id" ]; then echo "posted $2"; fi; shift; done
exit 0
`,
    );
    chmodSync(bin, 0o755);
    const prevBin = process.env.AGETOR_NOTIFIER_BIN;
    process.env.AGETOR_NOTIFIER_BIN = bin;
    const { installHeadlessNotifications } = await import("./headless-notifications.ts");
    const { postDeviceNotification } = await import("./notification-policy.ts");
    const installed = installHeadlessNotifications();
    try {
      postDeviceNotification({ deviceId: "dev-1", title: "Ana's iPhone was revoked", body: "From the CLI" });
      const deadline = Date.now() + 5000;
      while (!existsSync(log) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("--id agetor.device.dev-1");
      expect(lines[0]).toContain("--title Ana's iPhone was revoked");
      expect(lines[0]).not.toContain("--url");
      installed.dispose();
      postDeviceNotification({ deviceId: "dev-1", title: "after dispose", body: "" });
      await new Promise((r) => setTimeout(r, 200));
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
    } finally {
      installed.dispose();
      if (prevBin === undefined) delete process.env.AGETOR_NOTIFIER_BIN;
      else process.env.AGETOR_NOTIFIER_BIN = prevBin;
    }
  });
});
