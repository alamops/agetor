// POSIX-only, as the other assembled fake-driver suites (`orchestrator-harness-swap.test.ts`).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// What an agent says about how its turn ends (a provider limit, an API error, the death of its session) can come before the run
// is registered: after the launch, `startTask` reads the task again, and while that read waits the agent is already talking.
// Here that read takes longer than the fake's whole turn, every time. Nothing here touches a real CLI.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Run, Task } from "../shared/types.ts";

const FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER = "__agetor_fake_claude_limit_clean__";
const FAKE_CLAUDE_API_LIMIT_PROMPT_MARKER = "__agetor_fake_claude_api_limit__";
/** The fake says everything within 10 ms of its launch. */
const SLOW_READ_MS = 60;

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-early-outcome-"));
const ENV_KEYS = ["AGETOR_DATA_DIR", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_CODEX_DRIVER", "AGETOR_CODEX_BIN", "AGETOR_FAKE_CLAUDE_SESSION_DIED"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CODEX_DRIVER = "fake";
process.env.AGETOR_CODEX_BIN = "/bin/echo";

let db: typeof import("./db.ts");
let dbRpc: typeof import("./db-rpc.ts");
let orch: typeof import("./orchestrator.ts");
let stacks: typeof import("./harness-stacks.ts");
let restoreHarnesses: (() => void) | undefined;
let undo: (() => void)[] = [];

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  db = await import("./db.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  dbRpc = await import("./db-rpc.ts");
  orch = await import("./orchestrator.ts");
  stacks = await import("./harness-stacks.ts");
});

afterEach(() => {
  for (const f of undo.reverse()) f();
  undo = [];
});

// On Windows too, where nothing above ran: the variables were set when this file was loaded.
afterAll(async () => {
  if (!AGETOR_WINDOWS_SKIP) {
    (await import("./harness-failover.ts")).stopAllAutoRetryTimers();
    restoreHarnesses?.();
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  (await import("./test-data-dir.ts")).rmTestDataDir(DATA_DIR);
});

function account(kind: "claude-code" | "codex" = "claude-code"): string {
  const id = `early-${randomUUID().slice(0, 8)}`;
  const home = path.join(DATA_DIR, "harnesses", id);
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(path.join(home, kind === "codex" ? ".codex/auth.json" : ".credentials.json"), "{}");
  db.harnesses.insert({ id, kind, label: id, home, env: {} } as never);
  return id;
}

function makeTask(agent: string, prompt: string): Task {
  const id = randomUUID();
  const workdir = path.join(DATA_DIR, "work", id);
  mkdirSync(workdir, { recursive: true });
  db.tasks.insert({
    id, title: "early", prompt, agent, workdir, isolation: "none", taskType: "task", branch: null, branchSource: "created",
    worktreePath: null, baseRef: null, prUrl: null, mode: null, model: "sonnet-4.6", effort: "high", speed: "off", maxMode: false,
    opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, column: "ready", runId: null,
    createdAt: Date.now(), updatedAt: Date.now(), archivedAt: null,
  } as never);
  return db.tasks.get(id)!;
}

/**
 * From the moment the task's run has its chunk handler, every read of the task is slow: the one between the launch and the
 * registration lasts longer than the fake's turn. `saidEarly` is what the agent had said by then, with the run not registered.
 * `meanwhile` runs once, when the agent has named how its turn ended and the run is still not registered.
 */
function slowReadsFrom(taskId: string, meanwhile?: (runId: string) => Promise<void>): { saidEarly: () => string[] } {
  const rpc = dbRpc.getDbRpc();
  const real = rpc.call.bind(rpc);
  let slow = false;
  // Once the run is registered, nothing later counts as said before it.
  let registered = false;
  const early = new Set<string>();
  const prevTap = orch.__setChunkHandlerTapForTest((_runId, tapped) => {
    if (tapped !== taskId || slow) return;
    slow = true;
  });
  const spy = spyOn(rpc, "call").mockImplementation((async (module: string, method: string, args: unknown[]) => {
    if (slow && module === "tasks" && method === "get" && args[0] === taskId) {
      await Bun.sleep(SLOW_READ_MS);
      const run = db.runs.listForTask(taskId)[0];
      if (run && orch.__isRunActiveForTest(run.id)) registered = true;
      if (run && !registered) for (const e of db.runs.events(run.id)) early.add(e.data);
      if (run && meanwhile && [...early].some((d) => d.startsWith("harness-limit: "))) {
        const once = meanwhile;
        meanwhile = undefined;
        await once(run.id);
      }
    }
    return await real(module as never, method as never, args as never);
  }) as never);
  undo.push(() => {
    spy.mockRestore();
    orch.__setChunkHandlerTapForTest(prevTap);
  });
  return { saidEarly: () => [...early] };
}

async function settled(taskId: string, runs: number): Promise<Run[]> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const all = [...db.runs.listForTask(taskId)].sort((a, b) => a.startedAt - b.startedAt);
    const column = db.tasks.get(taskId)!.column;
    if (column !== "running" && all.length >= runs && all.every((r) => r.status !== "running")) return all;
    // A turn taken for a success settles with one run: the caller's assertion says so.
    if (Date.now() > deadline) return all;
    await Bun.sleep(10);
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("what an agent says about its turn before its run is registered", () => {
  test("a provider limit moves the task to the stack's backup account", async () => {
    const [first, backup] = [account(), account()];
    const stack = await stacks.harnessStacks.create({ label: "early limit", kind: "claude-code", members: [first, backup] });
    const task = makeTask(first, `no tools ${FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER}`);
    const reads = slowReadsFrom(task.id);

    expect(await orch.startTask(task.id)).toHaveProperty("runId");
    const runs = await settled(task.id, 2);
    expect(reads.saidEarly().some((d) => d.startsWith("harness-limit: "))).toBe(true);
    expect(runs.map((r) => [r.agent, r.status])).toEqual([[first, "failed"], [backup, "succeeded"]]);
    expect(db.tasks.get(task.id)).toMatchObject({ agent: backup, column: "review" });
    await stacks.harnessStacks.delete(stack.id);
  }, 15_000);

  test("an API error blocks the card and fails the run", async () => {
    const task = makeTask(account(), `work ${FAKE_CLAUDE_API_LIMIT_PROMPT_MARKER}`);
    const reads = slowReadsFrom(task.id);

    expect(await orch.startTask(task.id)).toHaveProperty("runId");
    const runs = await settled(task.id, 1);
    expect(reads.saidEarly().some((d) => d.includes("429 Too Many Requests"))).toBe(true);
    expect(runs.map((r) => r.status)).toEqual(["failed"]);
    expect(db.tasks.get(task.id)!.column).toBe("blocked");
  }, 15_000);

  test("the death of its session blocks the card and fails the run", async () => {
    process.env.AGETOR_FAKE_CLAUDE_SESSION_DIED = "1";
    undo.push(() => void delete process.env.AGETOR_FAKE_CLAUDE_SESSION_DIED);
    const task = makeTask(account(), "work");
    const reads = slowReadsFrom(task.id);

    expect(await orch.startTask(task.id)).toHaveProperty("runId");
    const runs = await settled(task.id, 1);
    expect(reads.saidEarly().some((d) => d.includes("ended unexpectedly"))).toBe(true);
    expect(runs.map((r) => r.status)).toEqual(["failed"]);
    expect(db.tasks.get(task.id)!.column).toBe("blocked");
  }, 15_000);

  test("a Stop in that window wins over a limit: the run is cancelled and the task stays on its account", async () => {
    const [first, backup] = [account(), account()];
    const stack = await stacks.harnessStacks.create({ label: "early stop", kind: "claude-code", members: [first, backup] });
    const task = makeTask(first, `no tools ${FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER}`);
    let stopped = "";
    slowReadsFrom(task.id, async (runId) => {
      stopped = runId;
      await orch.cancelRun(runId);
    });

    expect(await orch.startTask(task.id)).toHaveProperty("runId");
    const runs = await settled(task.id, 1);
    expect(runs.map((r) => [r.id, r.status])).toEqual([[stopped, "cancelled"]]);
    expect(db.tasks.get(task.id)).toMatchObject({ agent: first, column: "ready" });
    await stacks.harnessStacks.delete(stack.id);
  }, 15_000);

  test("a limit in the log of a run an earlier version left is settled at boot, and the account switch waits until boot is over", async () => {
    const [first, backup] = [account("codex"), account("codex")];
    const stack = await stacks.harnessStacks.create({ label: "early legacy", kind: "codex", members: [first, backup] });
    const task = makeTask(first, "work");
    const runId = randomUUID();
    db.tasks.update(task.id, { model: "gpt-5.4" });
    db.runs.insert({
      id: runId, taskId: task.id, agent: first, status: "running", startedAt: Date.now() - 60_000, endedAt: null, exitCode: null,
      tmuxSession: "agetor-old-session", claudeSessionId: null, codexSessionId: null, cursorSessionId: null, fxSessionId: null, antigravitySessionId: null,
    } as never);
    db.tasks.update(task.id, { column: "running", runId });
    // Where this process keeps its data: the first file of the batch to load the database picked it.
    const logs = path.join((await import("./db-path.ts")).dataDir, "codex-logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(path.join(logs, `${runId}.jsonl`), [
      { type: "thread.started", thread_id: randomUUID() },
      { type: "turn.started" },
      { type: "turn.failed", error: { message: "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again later." } },
    ].map((l) => `${JSON.stringify(l)}\n`).join(""));

    await orch.reconcileOrphans();
    const switching = (): boolean => db.runs.events(runId).some((e) => e.data.includes("switching once agetor is ready"));
    for (const until = Date.now() + 5_000; !switching() && Date.now() < until;) await Bun.sleep(10);
    expect(switching()).toBe(true);
    expect(db.runs.listForTask(task.id).map((r) => r.agent)).toEqual([first]);

    orch.releaseBootLimitSettlements();
    expect((await settled(task.id, 2)).map((r) => [r.agent, r.status])).toEqual([[first, "failed"], [backup, "succeeded"]]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test("what a run that never registers said is not kept: one stopped or deleted before it registered, one that spoke after its end", async () => {
    const told = `no tools ${FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER}`;
    const stopped = makeTask(account(), told);
    slowReadsFrom(stopped.id, (runId) => orch.cancelRun(runId).then(() => {}));
    expect(await orch.startTask(stopped.id)).toHaveProperty("runId");
    expect((await settled(stopped.id, 1)).map((r) => r.status)).toEqual(["cancelled"]);
    expect(await orch.__heldOutcomeRunsForTest()).toEqual([]);

    // A line that comes after its run settled, and one of a run whose task is gone.
    const late = makeTask(account(), "work");
    expect(await orch.startTask(late.id)).toHaveProperty("runId");
    const [run] = await settled(late.id, 1);
    const limit = `harness-limit: ${JSON.stringify({ kind: "usage", source: "test" })}`;
    await orch.__dispatchChunkForTest(run!.id, late.id, "claude-code", "status", limit);
    await orch.__dispatchChunkForTest(randomUUID(), randomUUID(), "claude-code", "status", limit).catch(() => {});
    expect(await orch.__heldOutcomeRunsForTest()).toEqual([]);
  }, 15_000);

  test("however many runs wait to register at once, none loses what its agent said", async () => {
    const held: string[] = [];
    for (let i = 0; i < 80; i++) {
      const task = makeTask("claude-code", "work");
      const id = randomUUID();
      db.runs.insert({ id, taskId: task.id, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, fxSessionId: null, antigravitySessionId: null } as never);
      await orch.__dispatchChunkForTest(id, task.id, "claude-code", "status", "session ended: it died");
      held.push(id);
    }
    expect((await orch.__heldOutcomeRunsForTest()).sort()).toEqual([...held].sort());
    for (const id of held) db.runs.update(id, { status: "failed", endedAt: Date.now() });
    expect(await orch.__heldOutcomeRunsForTest()).toEqual([]);
  }, 30_000);

  test("a turn that says nothing of the kind is a success, and the next run of the task starts with nothing held against it", async () => {
    const task = makeTask(account(), "work");
    slowReadsFrom(task.id);
    for (let i = 1; i <= 2; i++) {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      expect((await settled(task.id, i)).map((r) => r.status)).toEqual(Array(i).fill("succeeded"));
      expect(db.tasks.get(task.id)!.column).toBe("review");
    }
  }, 15_000);
});
