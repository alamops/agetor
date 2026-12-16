// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Run } from "../shared/types.ts";

// T60b-1: Codex, Gemini, Copilot and OpenCode 1.x run on an agent host. These tests drive the REAL orchestrator, the
// REAL agent host process and the REAL drivers against the one-shot CLI stubs (fixtures/oneshot), on stubs that
// stand in for the real CLIs.

// Every test starts real host processes; a loaded machine needs more than bun's 5 s.
setDefaultTimeout(60_000);

// db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-oneshot-host-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } = await import("./test-data-dir.ts");
const restoreEnv = snapshotTestEnv([
  "AGETOR_CODEX_BIN", "AGETOR_GEMINI_BIN", "AGETOR_COPILOT_BIN", "AGETOR_OPENCODE_BIN",
  "AGETOR_CODEX_DRIVER", "AGETOR_GEMINI_DRIVER", "AGETOR_COPILOT_DRIVER", "AGETOR_OPENCODE_DRIVER",
  "ONESHOT_STUB_LOG", "ONESHOT_STUB_STATE_DIR", "COPILOT_HOME", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME",
]);
for (const k of ["CODEX", "GEMINI", "COPILOT", "OPENCODE"]) delete process.env[`AGETOR_${k}_DRIVER`];
// S40: a real host and a real core read the login files of whoever runs them: every one of them is a folder of this file's.
for (const [k, d] of [["HOME", "home"], ["CLAUDE_CONFIG_DIR", "claude"], ["CODEX_HOME", "codex"]] as const) {
  process.env[k] = path.join(DATA_DIR, "pinned-" + d);
  mkdirSync(process.env[k]!, { recursive: true });
}

const toolDir = mkdtempSync(path.join(tmpdir(), "agetor-oneshot-host-bin-"));
const STUB_LOG = path.join(toolDir, "stub.log");
writeFileSync(STUB_LOG, "");
process.env.ONESHOT_STUB_LOG = STUB_LOG;
process.env.ONESHOT_STUB_STATE_DIR = path.join(toolDir, "stub-state");
process.env.COPILOT_HOME = path.join(toolDir, "copilot-home");

const { writeOneshotShim } = await import("./fixtures/oneshot/index.ts");
process.env.AGETOR_CODEX_BIN = writeOneshotShim(toolDir, "codex");
process.env.AGETOR_GEMINI_BIN = writeOneshotShim(toolDir, "gemini");
process.env.AGETOR_COPILOT_BIN = writeOneshotShim(toolDir, "copilot");
process.env.AGETOR_OPENCODE_BIN = writeOneshotShim(toolDir, "opencode1");

const KINDS = [
  { kind: "codex", stub: "codex", sessionColumn: "codexSessionId" },
  { kind: "gemini", stub: "gemini", sessionColumn: "geminiSessionId" },
  { kind: "copilot", stub: "copilot", sessionColumn: "copilotSessionId" },
  { kind: "opencode", stub: "opencode1", sessionColumn: "opencodeSessionId" },
] as const;

// The messages left waiting here would be read by the boot sweep of a later file in the same process (S60).
let dropNewTasks = () => {};
if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const { db, harnesses } = await import("./db.ts");
  dropNewTasks = snapshotTestTasks(db);
  for (const k of KINDS) harnesses.setEnabled(k.kind, true);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const orch = await import("./orchestrator.ts");
  await orch.stopAllOnQuit({ waitMs: 2000 }).catch(() => undefined);
  dropNewTasks();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
}

async function newTask(agent: string, prompt: string): Promise<string> {
  const { createTask } = await import("./orchestrator.ts");
  const created = await createTask({ title: `${agent} probe`, prompt, agent, workdir: process.cwd(), isolation: "none", taskType: "task" });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

async function startTaskRun(taskId: string): Promise<string> {
  const { startTask } = await import("./orchestrator.ts");
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  if (!("runId" in started)) throw new Error("no runId");
  return started.runId;
}

async function runOf(runId: string): Promise<Run> {
  const { runs } = await import("./db.ts");
  return (await runs.get(runId))!;
}

async function settledRun(runId: string, timeoutMs = 30_000): Promise<Run> {
  await waitFor(async () => (await runOf(runId)).status !== "running", timeoutMs, `run ${runId.slice(0, 6)} settled`);
  return await runOf(runId);
}

async function messagesOf(taskId: string) {
  const { listAllForTask } = await import("./queued-inputs.ts");
  return await listAllForTask(taskId);
}

function stubInvocations(): Array<{ kind: string; argv: string[]; stdin: string }> {
  return readFileSync(STUB_LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: string; argv: string[]; stdin: string });
}
/** Invocations that carried a prompt (a `--version` probe records none). */
function promptsSeen(): string[] {
  return stubInvocations().map((i) => `${i.stdin}\u0000${i.argv.join(" ")}`);
}
/** A hang-turn task: runs on a host until something ends it. */
async function startHung(agent: "codex" | "gemini" | "copilot" | "opencode", tag: string): Promise<{ taskId: string; runId: string; hostId: string }> {
  const taskId = await newTask(agent, `${tag} __stub_hang__`);
  const runId = await startTaskRun(taskId);
  await waitFor(async () => ((await runOf(runId)) as Run & { hostId?: string | null }).hostId != null, 20_000, "the host id on the run row");
  const hostId = ((await runOf(runId)) as Run & { hostId?: string | null }).hostId!;
  await waitFor(() => stubInvocations().some((i) => `${i.stdin} ${i.argv.join(" ")}`.includes(tag)), 20_000, "the stub to start");
  return { taskId, runId, hostId };
}

for (const k of KINDS) {
  test.skipIf(AGETOR_WINDOWS_SKIP)(`${k.kind}: the first prompt is saved before the launch and delivered by the host; the run names a host and no terminal session; a follow-up is a second run through a second host`, async () => {
    const { tasks } = await import("./db.ts");
    const { sendInput } = await import("./orchestrator.ts");
    const taskId = await newTask(k.kind, `${k.kind}-first-marker`);
    const runId = await startTaskRun(taskId);
    const first = await settledRun(runId);
    expect(first.status).toBe("succeeded");
    expect(first.tmuxSession).toBeNull();
    expect((first as Run & { hostId?: string | null }).hostId).toMatch(/^[0-9a-f]{12}$/);
    expect((first as unknown as Record<string, unknown>)[k.sessionColumn]).toBeTruthy();
    expect((await messagesOf(taskId)).map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([["launch", `${k.kind}-first-marker`, "delivered", runId]]);
    expect(promptsSeen().filter((p) => p.includes(`${k.kind}-first-marker`)).length).toBe(1);
    await waitFor(async () => (await tasks.get(taskId))?.column === "review");
    // P18: once the run is saved as settled, its host's files are removed (the host has left).
    const firstHost = (first as Run & { hostId?: string | null }).hostId!;
    await waitFor(async () => (await hostFilesOf(firstHost)).length === 0, 30_000, "the settled run's host files to be removed");

    // Copilot resumes only a session whose folder exists under COPILOT_HOME (the real CLI makes it; the stub does not).
    if (k.kind === "copilot") mkdirSync(path.join(process.env.COPILOT_HOME!, "session-state", String(first.copilotSessionId)), { recursive: true });
    const sent = await sendInput(runId, `${k.kind}-second-marker`);
    expect(sent.delivered).toBe(true);
    const secondId = sent.delivered ? sent.runId : "";
    expect(secondId).not.toBe(runId);
    const second = await settledRun(secondId);
    expect(second.status).toBe("succeeded");
    expect((second as Run & { hostId?: string | null }).hostId).not.toBe((first as Run & { hostId?: string | null }).hostId);
    expect((await messagesOf(taskId)).map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([
      ["launch", `${k.kind}-first-marker`, "delivered", runId],
      ["turn", `${k.kind}-second-marker`, "delivered", secondId],
    ]);
    // The same conversation continues.
    expect((second as unknown as Record<string, unknown>)[k.sessionColumn]).toBe((first as unknown as Record<string, unknown>)[k.sessionColumn]);
  }, 60_000);
}

async function hostIsDead(hostId: string): Promise<boolean> {
  const { hostLiveness } = await import("./host/registry.ts");
  const { dataDir } = await import("./db-path.ts");
  return (await hostLiveness(dataDir, hostId)).kind === "dead";
}
async function hostFilesOf(hostId: string): Promise<string[]> {
  const { hostPaths } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  const p = hostPaths(dataDir, hostId);
  return [p.launch, p.state, p.log, p.sock].filter((f) => existsSync(f));
}

for (const k of KINDS) {
  test.skipIf(AGETOR_WINDOWS_SKIP)(`${k.kind}: Stop ends the host and records the run cancelled`, async () => {
    const { tasks } = await import("./db.ts");
    const { cancelRun } = await import("./orchestrator.ts");
    const { taskId, runId, hostId } = await startHung(k.kind, `${k.kind}-stop-marker`);
    expect(await hostIsDead(hostId)).toBe(false);
    expect(await cancelRun(runId)).toBe(true);
    expect((await settledRun(runId)).status).toBe("cancelled");
    await waitFor(() => hostIsDead(hostId), 20_000, "the host to be gone");
    expect((await tasks.get(taskId))?.column).toBe("ready");
  }, 60_000);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("delete ends the host of a running turn, removes its files with the task", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { deleteTask } = await import("./orchestrator.ts");
  const { taskId, hostId } = await startHung("codex", "delete-marker");
  expect((await hostFilesOf(hostId)).length).toBeGreaterThan(0);
  await deleteTask(taskId);
  expect(await tasks.get(taskId)).toBeNull();
  expect(await runs.listForTask(taskId)).toHaveLength(0);
  expect(await hostIsDead(hostId)).toBe(true);
  await waitFor(async () => (await hostFilesOf(hostId)).length === 0, 20_000, "the host's files to be removed");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("archive with Stop ends the host of a running turn", async () => {
  const { archiveTask } = await import("./orchestrator.ts");
  const { taskId, runId, hostId } = await startHung("gemini", "archive-marker");
  const archived = await archiveTask(taskId, { force: true, stopRun: true, awaitTeardown: true });
  if ("error" in archived) throw new Error(archived.error);
  expect((await settledRun(runId)).status).toBe("cancelled");
  await waitFor(() => hostIsDead(hostId), 20_000, "the host to be gone");
});

// T61 (docs/plans/agent-host-claude-sdk.md 7.2, "Switch harness: ... queue kept"): the waiting message is a `queued_inputs` row
// and a switch keeps it; it becomes the next turn of the new harness, through a host of its own.
test.skipIf(AGETOR_WINDOWS_SKIP)("a same-kind harness switch ends the host of a running turn and keeps the queue for the new harness", async () => {
  const { harnesses, tasks } = await import("./db.ts");
  const { reconcileTaskSession, sendInput } = await import("./orchestrator.ts");
  harnesses.insert({ id: "oneshot-host-codex-alt", kind: "codex", label: "Codex (alt)" });
  harnesses.setEnabled("oneshot-host-codex-alt", true);
  const { taskId, runId, hostId } = await startHung("codex", "switch-marker");
  const queued = await sendInput(runId, "queued for the old harness");
  expect(queued.delivered).toBe(true);
  const before = (await tasks.get(taskId))!;
  const after = (await tasks.update(taskId, { agent: "oneshot-host-codex-alt" }))!;
  await reconcileTaskSession(taskId, before, after);
  await waitFor(() => hostIsDead(hostId), 20_000, "the host to be gone");
  await settledRun(runId);
  const { runs } = await import("./db.ts");
  await waitFor(async () => (await runs.listForTask(taskId)).length === 2, 30_000, "the queued message's turn on the new harness");
  const next = (await runs.listForTask(taskId)).find((r) => r.id !== runId)!;
  expect(next.agent).toBe("oneshot-host-codex-alt");
  expect((await settledRun(next.id)).status).toBe("succeeded");
  expect(promptsSeen().filter((p) => p.includes("queued for the old harness"))).toHaveLength(1);
  expect((await messagesOf(taskId)).filter((m) => m.raw === "queued for the old harness").map((m) => [m.state, m.deliveredRunId])).toEqual([["delivered", next.id]]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a follow-up sent while a turn runs waits for the turn, is saved first, and goes out as the next run", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const taskId = await newTask("codex", "busy-first-marker");
  const runId = await startTaskRun(taskId);
  const sent = await sendInput(runId, "busy-second-marker");
  expect(sent.delivered).toBe(true);
  await waitFor(async () => (await messagesOf(taskId)).filter((m) => m.state === "delivered").length === 2, 40_000, "both messages delivered");
  const { runs } = await import("./db.ts");
  const list = (await runs.listForTask(taskId)).slice().reverse();
  expect(list).toHaveLength(2);
  expect((await messagesOf(taskId)).map((m) => [m.raw, m.deliveredRunId])).toEqual([["busy-first-marker", list[0]!.id], ["busy-second-marker", list[1]!.id]]);
  await settledRun(list[1]!.id);
});

/* ────────────────────────────────────────────────────────────────────────── *
 * Boot (§3.3): these call reconcileOrphans, which scans every `running` run of
 * the database, so they come after the tests above.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * A `running` run of a task that never got as far as a host: the run row and the message in `sending` are one write
 * (`startRunForMessage`), exactly what a core leaves when it ends between that write and the host.
 */
async function seedRunOfMessage(agent: string, raw: string): Promise<{ taskId: string; runId: string; messageId: string }> {
  const { runs } = await import("./db.ts");
  const { enqueueMessage, startRunForMessage } = await import("./queued-inputs.ts");
  const taskId = await newTask(agent, raw);
  const runId = crypto.randomUUID();
  const msg = await enqueueMessage({ taskId, harnessId: agent, source: "launch", raw });
  if (!msg) throw new Error("enqueue failed");
  const started = await startRunForMessage(msg.id, {
    taskId,
    taskPatch: { column: "running", runId },
    run: {
      id: runId, taskId, agent, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
      claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
    },
  });
  expect(started.started).toBe(true);
  expect((await runs.get(runId))?.status).toBe("running");
  return { taskId, runId, messageId: msg.id };
}

async function statusLinesOf(runId: string): Promise<string[]> {
  const { runs } = await import("./db.ts");
  return (await runs.events(runId)).filter((e) => e.stream === "status").map((e) => e.data);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("boot: a run whose host is alive is reattached by its host id (row 3), and Stop then ends it", async () => {
  const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
  const { taskId, runId, hostId } = await startHung("codex", "reattach-marker");
  // The core "ends": it lets go of its host connections and forgets its runs; the host and its agent go on.
  expect(detachOneshotHostsOnQuit()).toBeGreaterThanOrEqual(1);
  __testing.dropActiveRunForTest(runId);
  expect(await hostIsDead(hostId)).toBe(false);
  const invocationsBefore = stubInvocations().length;

  await reconcileOrphans();
  expect((await runOf(runId)).status).toBe("running");
  expect(await statusLinesOf(runId)).toContain("reconnected to the agent host after agetor restart");
  // Reattaching starts no second agent.
  expect(stubInvocations().length).toBe(invocationsBefore);

  expect(await cancelRun(runId)).toBe(true);
  expect((await settledRun(runId)).status).toBe("cancelled");
  await waitFor(() => hostIsDead(hostId), 20_000, "the host to be gone");
  expect(taskId).toBeTruthy();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("boot: a run whose host never started its agent (rows 5/6) is started again once with the same message, which is then delivered", async () => {
  const { reconcileOrphans } = await import("./orchestrator.ts");
  const { runs } = await import("./db.ts");
  const { runId, messageId, taskId } = await seedRunOfMessage("gemini", "replay-marker");
  expect((await messagesOf(taskId)).find((m) => m.id === messageId)?.state).toBe("sending");
  expect(promptsSeen().filter((p) => p.includes("replay-marker"))).toHaveLength(0);

  await reconcileOrphans();
  const settled = await settledRun(runId);
  expect(settled.status).toBe("succeeded");
  expect((settled as Run & { hostId?: string | null }).hostId).toMatch(/^[0-9a-f]{12}$/);
  const message = (await messagesOf(taskId)).find((m) => m.id === messageId)!;
  expect([message.state, message.deliveredRunId]).toEqual(["delivered", runId]);
  expect(promptsSeen().filter((p) => p.includes("replay-marker"))).toHaveLength(1);
  expect(await runs.listForTask(taskId)).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("boot: a host that left only its `.launch` and is gone (no `starting` in its log) is cleaned up and the run is started again once with the same message", async () => {
  const { reconcileOrphans } = await import("./orchestrator.ts");
  const { hostPaths, newHostId, ensureHostsDir } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  const { runId, messageId, taskId } = await seedRunOfMessage("copilot", "dead-launch-marker");
  const hostId = newHostId();
  ensureHostsDir(dataDir);
  const paths = hostPaths(dataDir, hostId);
  writeFileSync(paths.launch, JSON.stringify({ v: 1, id: hostId, key: `key-${"k".repeat(24)}`, mode: "oneshot", taskId, runId, argv: [], cwd: process.cwd(), env: {}, disclaim: { on: false, bin: null }, driver: { v: 1 }, idleMs: null }), { mode: 0o600 });
  const old = new Date(Date.now() - 120_000);
  utimesSync(paths.launch, old, old);

  await reconcileOrphans();
  expect((await settledRun(runId)).status).toBe("succeeded");
  const message = (await messagesOf(taskId)).find((m) => m.id === messageId)!;
  expect([message.state, message.deliveredRunId]).toEqual(["delivered", runId]);
  await waitFor(() => promptsSeen().some((p) => p.includes("dead-launch-marker")), 20_000, "the stub to receive the message");
  expect(promptsSeen().filter((p) => p.includes("dead-launch-marker"))).toHaveLength(1);
  expect(existsSync(paths.launch)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("boot: a host that logged `starting` and is gone before `launched` orphans the run and leaves its message uncertain, never sent again", async () => {
  const { reconcileOrphans } = await import("./orchestrator.ts");
  const { openHostLog } = await import("./host/log.ts");
  const { hostPaths, newHostId, ensureHostsDir } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  const { runId, messageId, taskId } = await seedRunOfMessage("codex", "uncertain-marker");
  // A host that wrote `starting` and died: its log, its `.launch` (names the run), and no state file (§3.3 row 8).
  const hostId = newHostId();
  ensureHostsDir(dataDir);
  const paths = hostPaths(dataDir, hostId);
  writeFileSync(paths.launch, JSON.stringify({ v: 1, id: hostId, key: `key-${"k".repeat(24)}`, mode: "oneshot", taskId, runId, argv: [], cwd: process.cwd(), env: {}, disclaim: { on: false, bin: null }, driver: { v: 1 }, idleMs: null }), { mode: 0o600 });
  const log = openHostLog(paths.log);
  log.append({ k: "starting" });
  log.close();
  // Older than the registry's 30 s start-up grace: nothing is starting it any more.
  const old = new Date(Date.now() - 120_000);
  utimesSync(paths.launch, old, old);
  utimesSync(paths.log, old, old);

  await reconcileOrphans();
  await waitFor(async () => (await runOf(runId)).status !== "running", 30_000, "the run to be orphaned");
  expect((await runOf(runId)).status).toBe("orphaned");
  // The message was marked `uncertain` (the agent may have read it) and stays so, for the "May not have been delivered" row
  // with Send again and Dismiss (S24): orphaning the run does not move it to the tray, and nothing sends it by itself.
  const { tasks, runs } = await import("./db.ts");
  const message = (await messagesOf(taskId)).find((m) => m.id === messageId)!;
  expect(message.state).toBe("uncertain");
  expect(JSON.stringify((await tasks.get(taskId))?.backlog ?? [])).not.toContain("uncertain-marker");
  expect((await runs.events(runId)).some((e) => e.stream === "status" && e.data.includes("may not have been delivered"))).toBe(true);
  expect(promptsSeen().filter((p) => p.includes("uncertain-marker"))).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("boot row 9: a run an earlier build left in a terminal session is handed to the follower for every one-shot kind, stays running while followed, and settles with the old process", async () => {
  const { reconcileOrphans, __testing } = await import("./orchestrator.ts");
  const { runs, tasks } = await import("./db.ts");
  const handed: Array<{ kind: string; runId: string; hasCopilot: boolean; hasOpencode: boolean }> = [];
  const finishers = new Map<string, (code: number) => void>();
  const restore = __testing.setLegacyForTest({
    follow: (async (run: { kind: string; runId: string; copilot?: unknown; opencode?: unknown }) => {
      handed.push({ kind: run.kind, runId: run.runId, hasCopilot: run.copilot !== undefined, hasOpencode: run.opencode !== undefined });
      const done = new Promise<number>((res) => finishers.set(run.runId, res));
      return { kind: "follow", note: null, agent: { kill: () => finishers.get(run.runId)?.(1), done } };
    }) as never,
  });
  try {
    const seeded: Record<string, { taskId: string; runId: string }> = {};
    for (const k of KINDS) {
      const taskId = await newTask(k.kind, `old-${k.kind}`);
      const runId = crypto.randomUUID();
      await runs.insert({
        id: runId, taskId, agent: k.kind, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: "agetor-old-terminal",
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
        ...(k.kind === "copilot" ? { copilotSessionId: "11111111-2222-3333-4444-555555555555" } : {}),
        ...(k.kind === "opencode" ? { opencodeSessionId: "ses_oldsession0001" } : {}),
      });
      await tasks.update(taskId, { column: "running", runId });
      seeded[k.kind] = { taskId, runId };
    }
    await reconcileOrphans();
    for (const k of KINDS) {
      const h = handed.find((x) => x.runId === seeded[k.kind]!.runId);
      expect(h?.kind).toBe(k.kind);
      expect((await runOf(seeded[k.kind]!.runId)).status).toBe("running");
      expect((await runOf(seeded[k.kind]!.runId) as Run & { hostId?: string | null }).hostId ?? null).toBeNull();
    }
    // Copilot and OpenCode hand the follower what their old reattach took.
    expect(handed.find((x) => x.kind === "copilot")?.hasCopilot).toBe(true);
    expect(handed.find((x) => x.kind === "opencode")?.hasOpencode).toBe(true);
    // The old process ends: the run settles with it, and its card moves on.
    for (const k of KINDS) finishers.get(seeded[k.kind]!.runId)!(0);
    for (const k of KINDS) {
      expect((await settledRun(seeded[k.kind]!.runId)).status).toBe("succeeded");
      await waitFor(async () => (await tasks.get(seeded[k.kind]!.taskId))?.column === "review");
    }
  } finally {
    for (const finish of finishers.values()) finish(0);
    restore();
  }
}, 90_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a message for a task whose earlier-build session still works is saved with its raw text and waits; an idle-only send is refused; it goes out through a host once that session is gone", async () => {
  const { sendInput, __testing } = await import("./orchestrator.ts");
  const taskId = await newTask("codex", "legacy-queue-first");
  const runId = await startTaskRun(taskId);
  await settledRun(runId);
  let release!: () => void;
  const gone = new Promise<void>((res) => { release = res; });
  let busy = true;
  const restore = __testing.setLegacyForTest({ busy: () => busy, whenGone: () => gone });
  try {
    const runsBefore = (await (await import("./db.ts")).runs.listForTask(taskId)).length;
    const launchesBefore = stubInvocations().length;
    const idleOnly = await sendInput(runId, "idle only", { onlyIfIdle: true });
    expect(idleOnly).toMatchObject({ delivered: false, busy: true });
    expect((await messagesOf(taskId)).filter((m) => m.state === "queued")).toEqual([]);

    const sent = await sendInput(runId, "legacy-wait-marker");
    expect(sent).toMatchObject({ delivered: true, pending: true });
    const waiting = (await messagesOf(taskId)).filter((m) => m.state === "queued");
    expect(waiting.map((m) => m.raw)).toEqual(["legacy-wait-marker"]);
    await Bun.sleep(300);
    expect((await (await import("./db.ts")).runs.listForTask(taskId)).length).toBe(runsBefore);
    expect(stubInvocations().length).toBe(launchesBefore);

    busy = false;
    release();
    await waitFor(async () => (await messagesOf(taskId)).some((m) => m.id === waiting[0]!.id && m.state === "delivered"), 30_000, "the waiting message to be delivered");
    // `launched` is logged when the agent is spawned; the stub records its invocation a moment later.
    await waitFor(() => promptsSeen().some((p) => p.includes("legacy-wait-marker")), 20_000, "the stub to receive the message");
    expect(promptsSeen().filter((p) => p.includes("legacy-wait-marker"))).toHaveLength(1);
    const delivered = (await messagesOf(taskId)).find((m) => m.id === waiting[0]!.id)!;
    expect((await runOf(delivered.deliveredRunId!)).tmuxSession).toBeNull();
    await settledRun(delivered.deliveredRunId!);
  } finally {
    busy = false;
    release();
    restore();
  }
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("boot second pass: a leftover one-shot host of a task whose run is over is ended and its files removed; an OpenCode server's host is left to its own module", async () => {
  const { reconcileOrphans } = await import("./orchestrator.ts");
  const { launchHost } = await import("./host/launcher.ts");
  const { readHostState, hostLiveness, listHosts } = await import("./host/registry.ts");
  const { dataDir } = await import("./db-path.ts");
  const { fakeAgentArgv } = await import("./host/host-test-util.ts");
  const taskId = await newTask("codex", "second-pass");
  const common = { dataDir, cwd: process.cwd(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, idleMs: null, disclaim: { on: false, bin: null } };
  // A one-shot host whose run row does not exist (its core ended and the run was settled some other way): a leftover.
  const leftover = await launchHost({ ...common, mode: "oneshot", taskId, runId: crypto.randomUUID(), argv: fakeAgentArgv("sleep"), driver: { v: 1 } } as never);
  // An OpenCode server's host: another module adopts and ends it.
  const server = await launchHost({ ...common, mode: "server", taskId: null, runId: null, argv: fakeAgentArgv("sleep"), driver: { kind: "opencode-server" } } as never);
  const leftoverId = (leftover as { id: string }).id;
  const serverId = (server as { id: string }).id;
  try {
    expect((await hostLiveness(dataDir, leftoverId)).kind).toBe("alive");
    expect((await hostLiveness(dataDir, serverId)).kind).toBe("alive");
    await reconcileOrphans();
    await waitFor(async () => (await hostLiveness(dataDir, leftoverId)).kind === "dead", 30_000, "the leftover host to be ended");
    expect((await hostLiveness(dataDir, serverId)).kind).toBe("alive");
    expect(readHostState(dataDir, serverId).kind).toBe("ok");
    expect((await listHosts(dataDir)).some((h) => h.id === serverId)).toBe(true);
  } finally {
    const { stopHost } = await import("./host/registry.ts");
    await stopHost(dataDir, serverId, { force: true }).catch(() => undefined);
    await stopHost(dataDir, leftoverId, { force: true }).catch(() => undefined);
  }
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a launch that throws (the agent cannot be started) fails the run, returns the card to ready, and leaves the first prompt in no queue state that would send it again", async () => {
  const { startTask } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-oneshot-vanish-"));
  const bin = path.join(dir, "codex");
  // Answers the version probes, then takes itself away: the host that starts it finds nothing to run.
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.166.0"; exit 0; fi\nexit 127\n`);
  chmodSync(bin, 0o755);
  const prev = process.env.AGETOR_CODEX_BIN;
  process.env.AGETOR_CODEX_BIN = bin;
  try {
    const taskId = await newTask("codex", "vanish-marker");
    const started = await startTask(taskId);
    const runId = "runId" in started ? started.runId : null;
    if (runId) await settledRun(runId);
    const run = runId ? await runOf(runId) : null;
    if (run) expect(["failed", "orphaned"]).toContain(run.status);
    expect((await tasks.get(taskId))?.column).not.toBe("running");
    // The prompt is delivered (the agent was started and read it), or handed back to the user: never `sending`.
    expect((await messagesOf(taskId)).some((m) => m.state === "sending")).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.AGETOR_CODEX_BIN;
    else process.env.AGETOR_CODEX_BIN = prev;
  }
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a launch the registry keeps refusing (a host of the task is still alive) stays pending with no end of its own; Stop ends the wait, cancels the run and takes the unsent first prompt out of the queue", async () => {
  const { startTask, cancelRun } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const { launchHost, stopHost } = await import("./host/launcher.ts").then(async (l) => ({ launchHost: l.launchHost, stopHost: (await import("./host/registry.ts")).stopHost }));
  const { dataDir } = await import("./db-path.ts");
  const { fakeAgentArgv } = await import("./host/host-test-util.ts");
  const { LAUNCH_FREE_WAIT_MS } = await import("./oneshot-turn.ts");
  const taskId = await newTask("codex", "refused-marker");
  // A host of this task that does not go away: the launcher refuses a second one beside it.
  const blocker = await launchHost({
    dataDir, mode: "oneshot", taskId, runId: crypto.randomUUID(), argv: fakeAgentArgv("sleep"), cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, idleMs: null, disclaim: { on: false, bin: null }, driver: { v: 1 },
  } as never);
  const blockerId = (blocker as { id: string }).id;
  try {
    const started = await startTask(taskId);
    const runId = "runId" in started ? started.runId : null;
    expect(runId).not.toBeNull();
    // Waiting for a host is never a failure (§7.8): well past the old 15 s bound the run is still pending, the card is
    // still Running, and nothing was started beside the host that is in the way.
    await Bun.sleep(LAUNCH_FREE_WAIT_MS + 3_000);
    const pending = (await (await import("./db.ts")).runs.get(runId!))!;
    expect(pending.status).toBe("running");
    expect((await tasks.get(taskId))?.column).toBe("running");
    expect(promptsSeen().some((p) => p.includes("refused-marker"))).toBe(false);
    // Stop ends the wait.
    expect(await cancelRun(runId!)).toBe(true);
    const run = await settledRun(runId!, 20_000);
    expect(run.status).toBe("cancelled");
    expect((await tasks.get(taskId))?.column).toBe("ready");
    // The prompt was never read by any agent: it is not left `sending` or `queued` for a run that is gone.
    expect((await messagesOf(taskId)).filter((m) => m.state !== "delivered")).toEqual([]);
    expect(promptsSeen().some((p) => p.includes("refused-marker"))).toBe(false);
  } finally {
    await stopHost(dataDir, blockerId, { force: true }).catch(() => undefined);
  }
}, 70_000);

for (const kind of ["gemini", "copilot", "opencode"] as const) {
  test.skipIf(AGETOR_WINDOWS_SKIP)(`T60 review S3: the host of a limited ${kind} run is ended and confirmed by the swap's drop, not only Claude's and Codex's`, async () => {
    const { __testing } = await import("./orchestrator.ts");
    const { dataDir } = await import("./db-path.ts");
    const { hostLiveness } = await import("./host/registry.ts");
    const { taskId, hostId } = await startHung(kind, `swap-drop-${kind}`);
    expect((await hostLiveness(dataDir, hostId)).kind).toBe("alive");
    await __testing.dropHostOfSwap(kind, taskId);
    expect((await hostLiveness(dataDir, hostId)).kind).toBe("dead");
  }, 60_000);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("T60 review S9: a Stop that lands while the host is being launched ends the host and confirms it before the run is cancelled, and no message is left sending", async () => {
  const { startTask, cancelLiveRunOfTask } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const { dataDir } = await import("./db-path.ts");
  const { findHostsOfTask, hostLiveness } = await import("./host/registry.ts");
  const taskId = await newTask("codex", "stop-in-spawn-marker __stub_hang__");
  const startP = startTask(taskId);
  // The Stop comes while the task's start holds its claim: no run row yet, or the run row with its host still launching.
  await waitFor(async () => (await (await import("./orchestrator.ts")).isAnyRunOfTaskLive(taskId)), 10_000, "the start's claim");
  expect(await cancelLiveRunOfTask(taskId)).toBe(true);
  const started = await startP;
  if (!("runId" in started)) throw new Error("no runId");
  const run = await settledRun(started.runId, 30_000);
  expect(run.status).toBe("cancelled");
  // At the moment the run is cancelled no host of the task is left running: the Stop confirmed it, it did not just signal it.
  const { owned } = await findHostsOfTask(dataDir, taskId);
  for (const id of owned) expect((await hostLiveness(dataDir, id)).kind).toBe("dead");
  expect((await tasks.get(taskId))?.column).toBe("ready");
  // Nothing is left `sending` for a run that never registered; whatever the agent did not read is in the tray, not the queue.
  expect((await messagesOf(taskId)).filter((m) => m.state === "sending" || m.state === "queued")).toEqual([]);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a launch the registry refuses only because the previous host has not left yet is tried again, and then goes through", async () => {
  const { startTask } = await import("./orchestrator.ts");
  const { launchHost } = await import("./host/launcher.ts");
  const { stopHost } = await import("./host/registry.ts");
  const { dataDir } = await import("./db-path.ts");
  const { fakeAgentArgv } = await import("./host/host-test-util.ts");
  const taskId = await newTask("codex", "retry-marker");
  const blocker = await launchHost({
    dataDir, mode: "oneshot", taskId, runId: crypto.randomUUID(), argv: fakeAgentArgv("sleep"), cwd: process.cwd(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, idleMs: null, disclaim: { on: false, bin: null }, driver: { v: 1 },
  } as never);
  const blockerId = (blocker as { id: string }).id;
  try {
    const started = await startTask(taskId);
    const runId = "runId" in started ? started.runId : null;
    expect(runId).not.toBeNull();
    // The previous host leaves while the launch is waiting for it.
    await Bun.sleep(800);
    expect(promptsSeen().some((p) => p.includes("retry-marker"))).toBe(false);
    await stopHost(dataDir, blockerId, { force: true });
    const run = await settledRun(runId!, 45_000);
    expect(run.status).toBe("succeeded");
    expect((await messagesOf(taskId)).map((m) => [m.raw, m.state, m.deliveredRunId])).toEqual([["retry-marker", "delivered", runId]]);
  } finally {
    await stopHost(dataDir, blockerId, { force: true }).catch(() => undefined);
  }
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("delete ends a host this core is not following (its connections were dropped): the teardown finds it by its task and ends it", async () => {
  const { deleteTask, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const { taskId, runId, hostId } = await startHung("codex", "unfollowed-delete-marker");
  expect(detachOneshotHostsOnQuit()).toBeGreaterThanOrEqual(1);
  __testing.dropActiveRunForTest(runId);
  expect(await hostIsDead(hostId)).toBe(false);
  await deleteTask(taskId);
  expect(await tasks.get(taskId)).toBeNull();
  expect(await hostIsDead(hostId)).toBe(true);
  await waitFor(async () => (await hostFilesOf(hostId)).length === 0, 20_000, "the host's files to be removed");
}, 60_000);

// -- review fix round: what a launch that has to wait may not hold --------------------------------------------------------

/**
 * A host of the task (or, with `taskId: null`, of nobody this core can name) that is not verified dead: its file, and a
 * process of this test with its id in the command line. A launch for the task waits for as long as both are there.
 */
async function unverifiedHost(taskId: string | null): Promise<{ id: string; end: () => Promise<void> }> {
  const { ensureHostsDir, hostPaths, newHostId } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  ensureHostsDir(dataDir);
  const id = newHostId();
  const file = taskId === null ? hostPaths(dataDir, id).state : hostPaths(dataDir, id).launch;
  writeFileSync(file, taskId === null ? "not a state file" : JSON.stringify({ taskId, runId: "a-run-of-before" }), { mode: 0o600 });
  const child = Bun.spawn(["sh", "-c", "sleep 60; :", id], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  return {
    id,
    end: async () => {
      rmSync(file, { force: true });
      child.kill(); // ours, by its own handle
      await child.exited;
    },
  };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | "still waiting"> => Promise.race([p, Bun.sleep(ms).then(() => "still waiting" as const)]);

test.skipIf(AGETOR_WINDOWS_SKIP)("review S50: a queued follow-up whose launch is refused does not hold the boot: boot waits for the settle only", async () => {
  const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
  const { enqueueMessage } = await import("./queued-inputs.ts");
  const { runs } = await import("./db.ts");
  const taskId = await newTask("codex", "drain-held-marker");
  const runId = await startTaskRun(taskId);
  // The core lets go as soon as the run names its host: the turn ends with nobody listening.
  while (((await runOf(runId)) as Run & { hostId?: string | null }).hostId == null) await Bun.sleep(1);
  detachOneshotHostsOnQuit();
  __testing.dropActiveRunForTest(runId);
  const hostId = ((await runOf(runId)) as Run & { hostId?: string | null }).hostId!;
  await waitFor(() => hostIsDead(hostId), 30_000, "the host to end after its turn");
  expect((await runOf(runId)).status).toBe("running");
  await enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "queued behind the ended turn", expanded: "queued behind the ended turn" });
  const blocker = await unverifiedHost(taskId);
  const boot = reconcileOrphans();
  try {
    expect(await within(boot.then(() => "booted"), 10_000)).toBe("booted");
    expect((await runOf(runId)).status).toBe("succeeded");
    expect((await runs.listForTask(taskId)).filter((r) => r.status === "succeeded")).toHaveLength(1);
  } finally {
    await blocker.end();
    await boot;
  }
  // Once the other host is gone the message goes out, as the next run.
  await waitFor(async () => (await messagesOf(taskId)).some((m) => m.raw === "queued behind the ended turn" && m.state === "delivered"), 30_000, "the queued message to be delivered");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("review N13: a Stop while the boot's relaunch waits behind another host ends the wait: the run is cancelled with that host still there, and nothing is launched", async () => {
  const { reconcileOrphans, cancelRun } = await import("./orchestrator.ts");
  const { getDbRpc } = await import("./db-rpc.ts");
  const { runId } = await seedRunOfMessage("codex", "relaunch-wait-marker");
  const rpc = getDbRpc() as { op: (name: string, args: unknown) => Promise<unknown> };
  const original = rpc.op;
  let blocker: Awaited<ReturnType<typeof unverifiedHost>> | null = null;
  // The other host appears after boot looked for one: between the message being taken for the relaunch and the launch.
  rpc.op = async (name, args) => {
    const out = await original.call(rpc, name, args);
    if (blocker === null && name === "queuedInputs.markSending") blocker = await unverifiedHost(null);
    return out;
  };
  const boot = reconcileOrphans();
  try {
    await waitFor(() => blocker !== null, 20_000, "the relaunch to be under way");
    await Bun.sleep(300); // it is waiting now
    expect((await runOf(runId)).status).toBe("running");
    expect(await cancelRun(runId)).toBe(true);
    // The launcher waits `LAUNCH_WAIT_MS` for a host it can't attribute before it refuses; the Stop is read then.
    await waitFor(async () => (await runOf(runId)).status !== "running", 25_000, "the Stop to be applied").catch(() => undefined);
    expect((await runOf(runId)).status).toBe("cancelled");
    expect(promptsSeen().filter((p) => p.includes("relaunch-wait-marker"))).toHaveLength(0);
  } finally {
    rpc.op = original;
    await (blocker as Awaited<ReturnType<typeof unverifiedHost>> | null)?.end();
    await boot;
  }
}, 60_000);
