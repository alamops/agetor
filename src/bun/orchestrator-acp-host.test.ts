// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Run } from "../shared/types.ts";

// T60b-2: Cursor, Antigravity and fx run on an agent host. These tests drive the REAL orchestrator, the REAL agent host
// process and the REAL drivers against the ACP stubs (fixtures/cursor, fixtures/fx, fixtures/antigravity), on stubs
// that stand in for the real CLIs.

setDefaultTimeout(150_000);

// db.ts captures AGETOR_DATA_DIR at first import. HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are pinned too, and given back
// at the end: the files that share this process must not read this file's folders.
const { rmTestDataDir, snapshotTestEnv } = await import("./test-data-dir.ts");
const restoreEnv = snapshotTestEnv([
  "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR",
  "AGETOR_CURSOR_BIN", "AGETOR_FX_BIN", "AGETOR_ANTIGRAVITY_BIN",
  "AGETOR_CURSOR_DRIVER", "AGETOR_FX_DRIVER", "AGETOR_ANTIGRAVITY_DRIVER",
  "CURSOR_FAKE_SCENARIO", "CURSOR_FAKE_CAPTURE", "FX_FAKE_SCENARIO", "FX_FAKE_CAPTURE_FILE", "FX_FAKE_GATE_FILE", "AGY_STUB_LOG", "AGY_STUB_SCENARIO", "AGY_STUB_VERSION",
  "AGETOR_HOST_STATE_CHECK_MS",
]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-acp-host-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) mkdirSync(d, { recursive: true });
const DATA_DIR = process.env.AGETOR_DATA_DIR;
for (const k of ["CURSOR", "FX", "ANTIGRAVITY"]) delete process.env[`AGETOR_${k}_DRIVER`];
// A host whose `<id>.json` is gone ends itself at its next check (§3.1 rule 5): the tests that take the file away for a moment
// (a host that is still starting) must not race that check.
process.env.AGETOR_HOST_STATE_CHECK_MS = "600000";

const toolDir = mkdtempSync(path.join(tmpdir(), "agetor-acp-host-bin-"));
const WORK = mkdtempSync(path.join(tmpdir(), "agetor-acp-host-work-"));

/** A CLI shim: answers the version and help probes, runs the ACP stub for `acp`, and fails anything else. */
function writeShim(name: string, stub: string, help: string, version = "2026.05.01"): string {
  const file = path.join(toolDir, name);
  writeFileSync(
    file,
    `#!/bin/sh\ncase "$1" in\n  --version) echo "${version}"; exit 0;;\n  --help) echo "${help}"; exit 0;;\nesac\nfor a in "$@"; do\n  if [ "$a" = "acp" ]; then exec "${process.execPath}" "${stub}" "$@"; fi\ndone\nexit 1\n`,
  );
  chmodSync(file, 0o755);
  return file;
}
process.env.AGETOR_CURSOR_BIN = writeShim("cursor-agent", path.resolve(import.meta.dir, "fixtures/cursor/acp-stub.ts"), "cursor agent");
process.env.AGETOR_FX_BIN = writeShim("fx", path.resolve(import.meta.dir, "fixtures/fx/acp-stub.ts"), "coding agent");
const AGY_STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const AGY = path.join(toolDir, "agy");
writeFileSync(AGY, `#!/bin/sh\nexec "${process.execPath}" "${AGY_STUB}" "$@"\n`);
chmodSync(AGY, 0o755);
process.env.AGETOR_ANTIGRAVITY_BIN = AGY;
process.env.AGY_STUB_VERSION = "1.5.22";

type Kind = "cursor" | "fx" | "antigravity";
const KINDS: ReadonlyArray<{
  kind: Kind;
  sessionColumn: "cursorSessionId" | "fxSessionId" | "antigravitySessionId";
  /** The environment variable that names the stub's capture file. */
  capture: string;
  /** A prompt that keeps the turn open until the run is stopped, and the scenario variables that do it. */
  hold: { prompt: string; env: Record<string, string>; mode: string | null };
}> = [
  { kind: "cursor", sessionColumn: "cursorSessionId", capture: "CURSOR_FAKE_CAPTURE", hold: { prompt: "cursor-hold", env: { CURSOR_FAKE_SCENARIO: "hold" }, mode: null } },
  { kind: "fx", sessionColumn: "fxSessionId", capture: "FX_FAKE_CAPTURE_FILE", hold: { prompt: "fx-hold", env: { FX_FAKE_SCENARIO: "kill-cancel" }, mode: null } },
  { kind: "antigravity", sessionColumn: "antigravitySessionId", capture: "AGY_STUB_LOG", hold: { prompt: "agy-hold __stub_permission__ __stub_steerable__[2]", env: {}, mode: "askAll" } },
];
const SCENARIO_VARS = ["CURSOR_FAKE_SCENARIO", "FX_FAKE_SCENARIO", "AGY_STUB_SCENARIO"];

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const { harnesses } = await import("./db.ts");
  for (const k of KINDS) harnesses.setEnabled(k.kind, true);
});

const taskIds: string[] = [];
let captureFile = "";

if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  // A test that leaves a `running` run behind would be adopted by the next test's boot reconcile: end every run and task.
  const orch = await import("./orchestrator.ts");
  const { runs } = await import("./db.ts");
  for (const id of taskIds.splice(0)) {
    for (const r of await runs.listForTask(id)) if (r.status === "running") await orch.cancelRun(r.id).catch(() => undefined);
    await orch.deleteTask(id).catch(() => undefined);
  }
  for (const v of SCENARIO_VARS) delete process.env[v];
  (await import("./interactions.ts")).__testing.reset();
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const orch = await import("./orchestrator.ts");
  await orch.stopAllOnQuit({ waitMs: 2000 }).catch(() => undefined);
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

/** Point the stub's capture at a fresh file and set the scenario variables for the next launch. */
function arm(k: (typeof KINDS)[number], env: Record<string, string> = {}): void {
  captureFile = path.join(toolDir, `capture-${crypto.randomUUID()}.jsonl`);
  writeFileSync(captureFile, "");
  for (const v of SCENARIO_VARS) delete process.env[v];
  process.env[k.capture] = captureFile;
  for (const [n, v] of Object.entries(env)) process.env[n] = v;
}

/** Every prompt the stub received (`session/prompt`), in order. */
function promptsSeen(): string[] {
  const out: string[] = [];
  for (const line of readFileSync(captureFile, "utf8").split("\n").filter(Boolean)) {
    const j = JSON.parse(line) as { label?: string; msg?: Record<string, unknown>; method?: string; params?: { prompt?: Array<{ text?: string }> } };
    // Cursor captures the whole message, fx the params of a `session/prompt` under its label, Antigravity `{method, params}`.
    const m = (j.msg ?? j) as { method?: string; params?: { prompt?: Array<{ text?: string }> }; prompt?: Array<{ text?: string }> };
    const prompt = m.method === "session/prompt" ? m.params?.prompt : j.label === "session/prompt" ? m.prompt : undefined;
    if (prompt) out.push(prompt.map((p) => p.text ?? "").join(""));
  }
  return out;
}

/** What the stub captured, whole (label and message), for assertions on steers and replies. */
function captured(): string {
  return readFileSync(captureFile, "utf8");
}

async function newTask(agent: string, prompt: string, mode?: string | null): Promise<string> {
  const { createTask } = await import("./orchestrator.ts");
  const created = await createTask({
    title: `${agent} acp host`,
    prompt,
    agent,
    workdir: WORK,
    isolation: "none",
    taskType: "task",
    ...(mode !== undefined && mode !== null ? { mode } : {}),
  });
  if ("error" in created) throw new Error(created.error);
  taskIds.push(created.task.id);
  return created.task.id;
}

async function startTaskRun(taskId: string): Promise<string> {
  const { startTask } = await import("./orchestrator.ts");
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  if (!("runId" in started)) throw new Error("no runId");
  return started.runId;
}

async function runOf(runId: string): Promise<Run & { hostId?: string | null }> {
  const { runs } = await import("./db.ts");
  return (await runs.get(runId)) as Run & { hostId?: string | null };
}

async function settledRun(runId: string, timeoutMs = 30_000): Promise<Run & { hostId?: string | null }> {
  await waitFor(async () => (await runOf(runId)).status !== "running", timeoutMs, `run ${runId.slice(0, 6)} settled`);
  return await runOf(runId);
}

async function messagesOf(taskId: string) {
  const { listAllForTask } = await import("./queued-inputs.ts");
  return await listAllForTask(taskId);
}

let lastLiveness = "";

async function hostIsDead(hostId: string): Promise<boolean> {
  const { hostLiveness } = await import("./host/registry.ts");
  const { dataDir } = await import("./db-path.ts");
  const l = await hostLiveness(dataDir, hostId);
  lastLiveness = `${l.kind}/${"reason" in l ? l.reason : ""}`;
  return l.kind === "dead";
}

/** Wait for the host to be verified dead; a timeout names the last verdict (an "unknown" is a process table that could not be read). */
async function waitHostGone(hostId: string, what = "the host to be gone"): Promise<void> {
  try {
    // A verdict of "unknown" (the process table could not be read in time on a loaded machine) is not an end: keep asking.
    await waitFor(() => hostIsDead(hostId), 60_000, what);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)} (last liveness ${lastLiveness})`);
  }
}

async function hostFilesOf(hostId: string): Promise<string[]> {
  const { hostPaths } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  const p = hostPaths(dataDir, hostId);
  return [p.launch, p.state, p.log, p.sock].filter((f) => existsSync(f));
}

async function statusLinesOf(runId: string): Promise<string[]> {
  const { runs } = await import("./db.ts");
  return (await runs.events(runId)).filter((e) => e.stream === "status").map((e) => e.data);
}

/** A turn that stays open on its host until something ends it. */
async function startHeld(k: (typeof KINDS)[number], mode: string | null = k.hold.mode): Promise<{ taskId: string; runId: string; hostId: string }> {
  arm(k, k.hold.env);
  const taskId = await newTask(k.kind, k.hold.prompt, mode);
  const runId = await startTaskRun(taskId);
  await waitFor(async () => (await runOf(runId)).hostId != null, 20_000, "the host id on the run row");
  await waitFor(() => promptsSeen().length > 0, 20_000, "the stub to receive the prompt");
  return { taskId, runId, hostId: (await runOf(runId)).hostId! };
}

for (const k of KINDS) {
  describe.skipIf(AGETOR_WINDOWS_SKIP)(k.kind, () => {
    test("the first prompt is saved before the launch and delivered by the host; the run names a host and no terminal session; a follow-up is a second run through a second host", async () => {
      const { tasks } = await import("./db.ts");
      const { sendInput } = await import("./orchestrator.ts");
      arm(k);
      const taskId = await newTask(k.kind, `${k.kind}-first-marker`);
      const runId = await startTaskRun(taskId);
      const first = await settledRun(runId);
      expect(first.status).toBe("succeeded");
      expect(first.tmuxSession).toBeNull();
      expect(first.hostId).toMatch(/^[0-9a-f]{12}$/);
      expect((first as unknown as Record<string, unknown>)[k.sessionColumn]).toBeTruthy();
      expect((await messagesOf(taskId)).map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([["launch", `${k.kind}-first-marker`, "delivered", runId]]);
      expect(promptsSeen().filter((p) => p.includes(`${k.kind}-first-marker`))).toHaveLength(1);
      await waitFor(async () => (await tasks.get(taskId))?.column === "review");
      // P18: once the run is saved as settled, its host's files are removed (the host has left).
      await waitFor(async () => (await hostFilesOf(first.hostId!)).length === 0, 30_000, "the settled run's host files to be removed");

      const sent = await sendInput(runId, `${k.kind}-second-marker`);
      expect(sent.delivered).toBe(true);
      const secondId = sent.delivered ? sent.runId : "";
      expect(secondId).not.toBe(runId);
      const second = await settledRun(secondId);
      expect(second.status).toBe("succeeded");
      expect(second.hostId).not.toBe(first.hostId);
      expect((await messagesOf(taskId)).map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([
        ["launch", `${k.kind}-first-marker`, "delivered", runId],
        ["turn", `${k.kind}-second-marker`, "delivered", secondId],
      ]);
    });

    test("Stop ends the host and records the run cancelled", async () => {
      const { tasks } = await import("./db.ts");
      const { cancelRun } = await import("./orchestrator.ts");
      const { taskId, runId, hostId } = await startHeld(k);
      expect(await hostIsDead(hostId)).toBe(false);
      expect(await cancelRun(runId)).toBe(true);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
      expect((await tasks.get(taskId))?.column).toBe("ready");
    });

    test("delete ends the host of a running turn, removes its files with the task", async () => {
      const { tasks, runs } = await import("./db.ts");
      const { deleteTask } = await import("./orchestrator.ts");
      const { taskId, hostId } = await startHeld(k);
      expect((await hostFilesOf(hostId)).length).toBeGreaterThan(0);
      await deleteTask(taskId);
      expect(await tasks.get(taskId)).toBeNull();
      expect(await runs.listForTask(taskId)).toHaveLength(0);
      expect(await hostIsDead(hostId)).toBe(true);
      await waitFor(async () => (await hostFilesOf(hostId)).length === 0, 20_000, "the host's files to be removed");
    });

    test("archive with Stop ends the host of a running turn", async () => {
      const { archiveTask } = await import("./orchestrator.ts");
      const { taskId, runId, hostId } = await startHeld(k);
      const archived = await archiveTask(taskId, { force: true, stopRun: true, awaitTeardown: true });
      if ("error" in archived) throw new Error(archived.error);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
    });

    // T61 (docs/plans/agent-host-claude-sdk.md 7.2, "Switch harness: ... queue kept"): the waiting message is a `queued_inputs`
    // row and a switch keeps it, so it becomes the next turn of the task's NEW harness; the old agent never reads it.
    test("a switch to a harness of another kind ends the live turn and its host, and keeps the queue for the new harness", async () => {
      const { tasks, runs } = await import("./db.ts");
      const { reconcileTaskSession, sendInput } = await import("./orchestrator.ts");
      const { taskId, runId, hostId } = await startHeld(k);
      const queued = await sendInput(runId, `${k.kind}-queued-for-the-old-harness`);
      expect(queued.delivered).toBe(true);
      const before = (await tasks.get(taskId))!;
      const after = (await tasks.update(taskId, { agent: "codex" }))!;
      await reconcileTaskSession(taskId, before, after);
      await waitHostGone(hostId);
      await settledRun(runId);
      // Antigravity takes a message into the running turn at once (a steer), so nothing is left waiting. The others hold it, and
      // it is the next turn of the new harness (codex), never a turn of the old agent.
      if (k.kind !== "antigravity") {
        expect(promptsSeen().some((p) => p.includes("queued-for-the-old-harness"))).toBe(false);
        await waitFor(async () => (await runs.listForTask(taskId)).length === 2, 20_000, "the queued message's turn on the new harness");
        const next = (await runs.listForTask(taskId)).find((r) => r.id !== runId)!;
        expect(next.agent).toBe("codex");
        await settledRun(next.id);
      } else {
        expect(await runs.listForTask(taskId)).toHaveLength(1);
      }
      expect((await messagesOf(taskId)).filter((m) => m.state === "queued")).toEqual([]);
    });

    test("boot: a run whose host is alive is reattached by its host id (row 4), no second agent starts, and Stop then ends it", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
      const { runId, hostId } = await startHeld(k);
      // The core "ends": it lets go of its host connections and forgets its runs; the host and its agent go on.
      expect(detachOneshotHostsOnQuit()).toBeGreaterThanOrEqual(1);
      __testing.dropActiveRunForTest(runId);
      expect(await hostIsDead(hostId)).toBe(false);
      const promptsBefore = promptsSeen().length;

      await reconcileOrphans();
      expect((await runOf(runId)).status).toBe("running");
      expect(await statusLinesOf(runId)).toContain("reconnected to the agent host after agetor restart");
      expect(promptsSeen()).toHaveLength(promptsBefore);

      expect(await cancelRun(runId)).toBe(true);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
    });

    test("boot: a run whose host never read its message (rows 5 and 6) is started again once with the same message, which is then delivered", async () => {
      const { reconcileOrphans } = await import("./orchestrator.ts");
      const { runs } = await import("./db.ts");
      arm(k);
      const { runId, messageId, taskId } = await seedRunOfMessage(k.kind, `${k.kind}-replay-marker`);
      expect((await messagesOf(taskId)).find((m) => m.id === messageId)?.state).toBe("sending");
      expect(promptsSeen()).toHaveLength(0);

      await reconcileOrphans();
      const settled = await settledRun(runId);
      expect(settled.status).toBe("succeeded");
      expect(settled.hostId).toMatch(/^[0-9a-f]{12}$/);
      const message = (await messagesOf(taskId)).find((m) => m.id === messageId)!;
      expect([message.state, message.deliveredRunId]).toEqual(["delivered", runId]);
      expect(promptsSeen().filter((p) => p.includes(`${k.kind}-replay-marker`))).toHaveLength(1);
      expect(await runs.listForTask(taskId)).toHaveLength(1);
    });

    test("boot (T60 review M2): a live host whose state file is not there yet is followed, never started over or stopped; it is attached once when its state appears", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
      const { readHostState } = await import("./host/registry.ts");
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const { db } = await import("./db.ts");
      const { runId, taskId, hostId } = await startHeld(k);
      const st = readHostState(dataDir, hostId);
      if (st.kind !== "ok") throw new Error("no host state");
      const hostPid = st.state.host.pid;
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      // The core ended while the host was still starting: only its `.launch` names the run, the run row has no host id yet.
      const p = hostPaths(dataDir, hostId);
      renameSync(p.state, `${p.state}.held`);
      writeFileSync(p.launch, JSON.stringify({ runId, taskId }), { mode: 0o600 });
      db.query("UPDATE runs SET host_id = NULL WHERE id = ?").run(runId);
      const promptsBefore = promptsSeen().length;
      try {
        await reconcileOrphans();
        expect((await runOf(runId)).status).toBe("running");
        await Bun.sleep(1500); // the background follow has asked more than once
        expect((await runOf(runId)).status).toBe("running");
        expect(() => process.kill(hostPid, 0)).not.toThrow(); // the host was not stopped
        expect(promptsSeen()).toHaveLength(promptsBefore); // and no second agent was started beside it
        expect((await statusLinesOf(runId)).filter((l) => l.includes("starting it again"))).toEqual([]);
        expect((await messagesOf(taskId)).map((m) => m.attempts)).toEqual([1]); // the launch was not counted again
      } finally {
        renameSync(`${p.state}.held`, p.state); // the host's state appears
      }
      await waitFor(async () => (await statusLinesOf(runId)).some((l) => l === "reconnected to the agent host after agetor restart"), 20_000, "the run to be attached once its state appeared");
      expect((await statusLinesOf(runId)).filter((l) => l === "reconnected to the agent host after agetor restart")).toHaveLength(1);
      expect((await runOf(runId)).status).toBe("running");
      expect(await cancelRun(runId)).toBe(true);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
    });

    test("boot (review M8): a Stop pressed while boot still follows a host that cannot be attached yet is applied: the host is ended, the run is cancelled, nothing is started again", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
      const { readHostState } = await import("./host/registry.ts");
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const { db } = await import("./db.ts");
      const { runId, taskId, hostId } = await startHeld(k);
      const st = readHostState(dataDir, hostId);
      if (st.kind !== "ok") throw new Error("no host state");
      const hostPid = st.state.host.pid;
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      const p = hostPaths(dataDir, hostId);
      renameSync(p.state, `${p.state}.held`);
      writeFileSync(p.launch, JSON.stringify({ runId, taskId }), { mode: 0o600 });
      db.query("UPDATE runs SET host_id = NULL WHERE id = ?").run(runId);
      const promptsBefore = promptsSeen().length;
      try {
        await reconcileOrphans();
        expect((await runOf(runId)).status).toBe("running");
        // The user presses Stop while the card says "reconnecting": no handle exists, so the Stop is only recorded.
        expect(await cancelRun(runId)).toBe(true);
        expect((await settledRun(runId, 30_000)).status).toBe("cancelled");
        expect(promptsSeen()).toHaveLength(promptsBefore); // never started again
        expect((await statusLinesOf(runId)).filter((l) => l.includes("starting it again"))).toEqual([]);
      } finally {
        try {
          renameSync(`${p.state}.held`, p.state);
        } catch {
          /* the Stop removed it */
        }
      }
      // The launch was taken away (its cancel marker is placed and the launch file is gone), so a host still starting starts no agent.
      expect(existsSync(p.cancel)).toBe(true);
      expect(existsSync(p.launch)).toBe(false);
      // The stub host of this test did write its state (the test hid it), so it is ended by hand.
      const { stopHost } = await import("./host/registry.ts");
      await stopHost(dataDir, hostId, { force: true }).catch(() => undefined);
      expect(() => process.kill(hostPid, 0)).toThrow();
    });

    test.skipIf(k.kind !== "cursor")("boot second pass (review N8): a host that cannot be verified and whose task is gone is ended by force, as a Claude host is", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
      const { readHostState, hostLiveness } = await import("./host/registry.ts");
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const { db } = await import("./db.ts");
      const { runId, taskId, hostId } = await startHeld(k);
      const st = readHostState(dataDir, hostId);
      if (st.kind !== "ok") throw new Error("no host state");
      const hostPid = st.state.host.pid;
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      // Its socket cannot be reached any more, while its process is exactly the one the state file names: unknown, not dead.
      const p = hostPaths(dataDir, hostId);
      writeFileSync(p.state, JSON.stringify({ ...st.state, endpoint: `unix:${path.join(dataDir, "no-such.sock")}` }), { mode: 0o600 });
      expect((await hostLiveness(dataDir, hostId)).kind).toBe("unknown");
      // The task is gone (a crash in the middle of its delete) and its run is over.
      db.query("UPDATE runs SET status = 'cancelled', ended_at = ? WHERE id = ?").run(Date.now(), runId);
      db.query("DELETE FROM queued_inputs WHERE task_id = ?").run(taskId);
      db.query("DELETE FROM tasks WHERE id = ?").run(taskId);
      try {
        await reconcileOrphans();
        await waitFor(() => {
          try {
            process.kill(hostPid, 0);
            return false;
          } catch {
            return true;
          }
        }, 30_000, "the host of the deleted task to be ended");
      } finally {
        const { stopHost } = await import("./host/registry.ts");
        await stopHost(dataDir, hostId, { force: true }).catch(() => undefined);
      }
    });

    test.skipIf(k.kind !== "cursor")("boot second pass (review S5): a read of the run or task that fails is not 'gone': the live host is left alone", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
      const { dataDir } = await import("./db-path.ts");
      const { db } = await import("./db.ts");
      const { getDbRpc } = await import("./db-rpc.ts");
      const { hostLiveness, stopHost } = await import("./host/registry.ts");
      const { runId, hostId } = await startHeld(k);
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      db.query("UPDATE runs SET status = 'cancelled', ended_at = ? WHERE id = ?").run(Date.now(), runId);
      let reads = 0;
      const rpc = getDbRpc();
      const realCall = rpc.call.bind(rpc);
      // The database does not answer a read of a run or a task (it is restarting): the read throws, as a failed call does.
      rpc.call = ((module: string, method: string, args: readonly unknown[]) => {
        if ((module === "runs" || module === "tasks") && method === "get") {
          reads += 1;
          return Promise.reject(new Error("database busy (test)"));
        }
        return realCall(module, method, args);
      }) as typeof rpc.call;
      try {
        await reconcileOrphans().catch(() => undefined);
        await Bun.sleep(500);
        expect(reads).toBeGreaterThan(0);
        expect((await hostLiveness(dataDir, hostId)).kind).toBe("alive"); // not stopped as if its task were gone
      } finally {
        rpc.call = realCall as typeof rpc.call;
        await stopHost(dataDir, hostId, { force: true }).catch(() => undefined);
      }
    });

    test("boot (T60 review M2): a live host whose frozen options this version cannot read keeps its run: not started over, not stopped, followed once the options read", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
      const { readHostState } = await import("./host/registry.ts");
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const { runId, taskId, hostId } = await startHeld(k);
      const st = readHostState(dataDir, hostId);
      if (st.kind !== "ok") throw new Error("no host state");
      const hostPid = st.state.host.pid;
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      const p = hostPaths(dataDir, hostId);
      const original = readFileSync(p.state, "utf8");
      const damaged = { ...JSON.parse(original), driver: { version: "from a newer build" } };
      writeFileSync(`${p.state}.tmp`, JSON.stringify(damaged), { mode: 0o600 });
      renameSync(`${p.state}.tmp`, p.state);
      const promptsBefore = promptsSeen().length;
      try {
        await reconcileOrphans();
        await Bun.sleep(1500);
        expect((await runOf(runId)).status).toBe("running");
        expect(() => process.kill(hostPid, 0)).not.toThrow();
        expect(promptsSeen()).toHaveLength(promptsBefore);
        expect((await statusLinesOf(runId)).filter((l) => l.includes("starting it again"))).toEqual([]);
        expect((await messagesOf(taskId)).map((m) => m.attempts)).toEqual([1]);
      } finally {
        writeFileSync(`${p.state}.tmp`, original, { mode: 0o600 });
        renameSync(`${p.state}.tmp`, p.state);
      }
      await waitFor(async () => (await statusLinesOf(runId)).some((l) => l === "reconnected to the agent host after agetor restart"), 20_000, "the run to be attached once its options read");
      expect(await cancelRun(runId)).toBe(true);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
    });

    test("boot row 8: a host that died with no end in its log orphans the run, the card goes to Ready, and nothing is sent again", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
      const { tasks } = await import("./db.ts");
      const { readHostState } = await import("./host/registry.ts");
      const { dataDir } = await import("./db-path.ts");
      const { runId, taskId, hostId } = await startHeld(k);
      const st = readHostState(dataDir, hostId);
      if (st.kind !== "ok" || !st.state.agent) throw new Error("no host state");
      const hostPid = st.state.host.pid;
      const agentPid = st.state.agent.pid;
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      // The processes this test started, by their recorded pids: the host first, so it cannot write an end.
      process.kill(hostPid, "SIGKILL");
      await waitHostGone(hostId, "the host to be dead");
      try {
        process.kill(agentPid, "SIGKILL");
      } catch {
        /* already gone with its host */
      }
      const promptsBefore = promptsSeen().length;

      await reconcileOrphans();
      await waitFor(async () => (await runOf(runId)).status !== "running", 30_000, "the run to be orphaned");
      expect((await runOf(runId)).status).toBe("orphaned");
      expect((await tasks.get(taskId))?.column).toBe("ready");
      expect(promptsSeen()).toHaveLength(promptsBefore);
      await waitFor(async () => (await hostFilesOf(hostId)).length === 0, 20_000, "the dead host's files to be removed");
    });

    test("quit: Stop all (`stopAllOnQuit`, what POST /app/force-quit {tasks: stop} calls) ends the live turn and its host, and detaching keeps it", async () => {
      const { stopAllOnQuit, detachOneshotHostsOnQuit, reconcileOrphans, __testing } = await import("./orchestrator.ts");
      const { runId, hostId } = await startHeld(k);
      expect(detachOneshotHostsOnQuit()).toBeGreaterThanOrEqual(1);
      expect(await hostIsDead(hostId)).toBe(false); // the quit that keeps the tasks leaves the host and its turn alone
      expect((await runOf(runId)).status).toBe("running");
      __testing.dropActiveRunForTest(runId);
      // A core that follows the run again (boot) is what Stop all stops.
      await reconcileOrphans();
      const result = await stopAllOnQuit({ waitMs: 10_000 });
      expect(result.tasksStopped).toBeGreaterThanOrEqual(1); // the live run was stopped the way the Stop button does it
      await waitHostGone(hostId);
      expect((await settledRun(runId)).status).toBe("cancelled"); // a user's end, never `succeeded` or `orphaned`
    });
  });
}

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
  return { taskId, runId, messageId: msg.id };
}

// Review M15: an fx turn that pauses while Agetor is closed. The host's log holds the pause and the end; the core that opens
// next replays it, and must record the pause (badge, auto-resume) as the core that watched it would have.
describe.skipIf(AGETOR_WINDOWS_SKIP)("fx: a pause that happened while Agetor was closed (review M15)", () => {
  test("boot replays a log that ends in a resumable pause: the run fails and the pause is recorded", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, releaseBootLimitSettlements, __testing } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const fxk = KINDS.find((x) => x.kind === "fx")!;
    const gate = path.join(toolDir, `gate-${crypto.randomUUID()}`);
    const previousBin = process.env.AGETOR_FX_BIN;
    // An fx that can still continue a pause (0.0.15 and later cannot: nothing is recorded for it).
    process.env.AGETOR_FX_BIN = writeShim("fx-continuable", path.resolve(import.meta.dir, "fixtures/fx/acp-stub.ts"), "coding agent", "0.0.14");
    try {
      arm(fxk, { FX_FAKE_SCENARIO: "recovery", FX_FAKE_GATE_FILE: gate });
      const taskId = await newTask("fx", "fx-pause-marker");
      const runId = await startTaskRun(taskId);
      await waitFor(async () => (await runOf(runId)).hostId != null, 20_000, "the host id on the run row");
      await waitFor(() => promptsSeen().length > 0, 20_000, "the stub to receive the prompt");
      const hostId = (await runOf(runId)).hostId!;
      // Agetor closes (the quit that keeps tasks) before the agent pauses.
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      writeFileSync(gate, "go");
      const { forEachLogFromAsync } = await import("./host/client.ts");
      const { dataDir: dd } = await import("./db-path.ts");
      await waitFor(async () => {
        let ended = false;
        await forEachLogFromAsync(dd, hostId, 0, (rec) => {
          if (rec.k === "out" && rec.line.includes('"stopReason":"refused"')) ended = true;
        }).catch(() => undefined);
        return ended;
      }, 30_000, "the refused turn's reply in the host log");
      expect((await runOf(runId)).status).toBe("running"); // nobody settled it
      expect(tasks.get(taskId)?.fxRecovery ?? null).toBeNull();

      await reconcileOrphans();
      // Review S4: the routes open when this returns, so the replay of the dead host's log is settled by now, not a moment later.
      expect((await runOf(runId)).status).toBe("failed");
      expect(tasks.get(taskId)?.fxRecovery?.state).toBe("paused");
      // A limit that replay found would wait for the account switch that follows `markBootReady()`, as a Claude run's does.
      expect(__testing.bootLimitHeldForTest(runId)).toBe(true);
      releaseBootLimitSettlements();
      const settled = await settledRun(runId);
      expect(settled.status).toBe("failed");
      expect(tasks.get(taskId)?.fxRecovery?.runId).toBe(runId);
    } finally {
      if (previousBin !== undefined) process.env.AGETOR_FX_BIN = previousBin;
    }
  });
});

// Review S2: delete, archive and Stop while the task's host is still starting (only its `.launch` file exists).
describe.skipIf(AGETOR_WINDOWS_SKIP)("a host that is still starting is told not to start its agent (review S2)", () => {
  test("delete: the launch is taken away and the cancel marker placed before the worktree goes", async () => {
    const { deleteTask } = await import("./orchestrator.ts");
    const { hostPaths } = await import("./host/paths.ts");
    const { dataDir } = await import("./db-path.ts");
    const { tasks } = await import("./db.ts");
    const taskId = await newTask("cursor", "starting-host-marker");
    const hostId = "5d2a00000001";
    const p = hostPaths(dataDir, hostId);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.launch, JSON.stringify({ runId: crypto.randomUUID(), taskId }), { mode: 0o600 });
    try {
      await deleteTask(taskId);
      expect(tasks.get(taskId)).toBeFalsy();
      // Not left as it was: a host that reads it would have started the agent in a directory that is gone.
      expect(existsSync(p.launch)).toBe(false);
      // A host that is still starting (a young launch) also got the cancel marker; with the test clocks of this file a
      // launch with no process behind it is already dead, and nothing needs cancelling.
      const { hostLiveness } = await import("./host/registry.ts");
      if ((await hostLiveness(dataDir, hostId)).kind === "unknown") expect(existsSync(p.cancel)).toBe(true);
    } finally {
      const { rmSync } = await import("node:fs");
      for (const f of [p.launch, p.cancel, p.state, p.log, p.sock]) rmSync(f, { force: true });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("cards: stable ids that survive a restart", () => {
  test("fx `auto` makes a permission card and `yolo` is answered by the host; the card keeps its id when the core restarts, and its answer reaches the agent", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const fx = KINDS[1]!;

    // yolo: no card, the host answers, the turn ends.
    arm(fx, { FX_FAKE_SCENARIO: "permission" });
    const yoloTask = await newTask("fx", "fx-yolo-marker", "yolo");
    const yoloRun = await startTaskRun(yoloTask);
    expect((await settledRun(yoloRun)).status).toBe("succeeded");
    expect(interactions.listPendingForTask(yoloTask)).toEqual([]);

    // auto: a card, with an id that is a function of the run and the request.
    arm(fx, { FX_FAKE_SCENARIO: "permission" });
    const taskId = await newTask("fx", "fx-card-marker", "auto");
    const runId = await startTaskRun(taskId);
    const card = await (async () => {
      let found: ReturnType<typeof interactions.listPendingForTask>[number] | undefined;
      await waitFor(() => {
        found = interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
        return found !== undefined;
      }, 20_000, "the permission card");
      return found!;
    })();
    const cardId = card.id;

    // The core restarts: its card registry is empty, the host goes on, and the replay makes the card again, the same one.
    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "fx_permission"), 20_000, "the permission card after the restart");
    const after = interactions.listPendingForTask(taskId).filter((r) => r.kind === "fx_permission");
    expect(after.map((r) => r.id)).toEqual([cardId]);

    // Answering it reaches the agent, and the run ends.
    interactions.answerFxPermission(cardId, { optionId: "allow-once" });
    expect((await settledRun(runId)).status).toBe("succeeded");
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    expect(captured()).toContain('"outcome":"selected","optionId":"allow-once"');
  });

  test("an fx card that was answered is not made again by the replay after a restart", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const fx = KINDS[1]!;
    // `permission-stop`: the turn stays open after the reply, so the run is still live when the core restarts.
    arm(fx, { FX_FAKE_SCENARIO: "permission-stop" });
    const taskId = await newTask("fx", "fx-answered-marker", "auto");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the permission card");
    interactions.answerFxPermission(cardId, { optionId: "allow-once" });
    await waitFor(() => captured().includes('"id":"perm-stop"'), 20_000, "the reply to reach the agent");
    expect(interactions.listPendingForTask(taskId)).toEqual([]);

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    expect((await runOf(runId)).status).toBe("running");
    // The replay reads the request and its answer in the log: no card is made, and the agent is sent no second reply.
    await Bun.sleep(500);
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    expect(captured().split("\n").filter((l) => l.includes('"id":"perm-stop"'))).toHaveLength(1);
    expect(await cancelRun(runId)).toBe(true);
    await settledRun(runId);
  });

  test("a Cursor question is one card with a stable id across the restart, made again by the replay as a live question", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const cursor = KINDS[0]!;
    arm(cursor, { CURSOR_FAKE_SCENARIO: "ask" });
    const taskId = await newTask("cursor", "cursor-ask-marker");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "ask_questions");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the question card");

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "ask_questions"), 20_000, "the question card after the restart");
    const cards = interactions.listPendingForTask(taskId).filter((r) => r.kind === "ask_questions");
    expect(cards.map((r) => r.id)).toEqual([cardId]);
    // The replay made it: it is a live question, not the "restart" follow-up the rebuild of a saved row makes.
    const only = cards[0]!;
    if (only.kind === "ask_questions") expect(only.delivery).not.toBe("restart-followup");
  });

  test("an Antigravity question is one card with a stable id across the restart", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const agy = KINDS[2]!;
    arm(agy);
    const taskId = await newTask("antigravity", "agy-ask __stub_elicit__");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "ask_questions");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the question card");

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "ask_questions"), 20_000, "the question card after the restart");
    expect(interactions.listPendingForTask(taskId).filter((r) => r.kind === "ask_questions").map((r) => r.id)).toEqual([cardId]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("steering", () => {
  test("fx: a message sent mid-turn is saved first as a steer, delivered on the running run, and no second run starts", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const fx = KINDS[1]!;
    arm(fx, { FX_FAKE_SCENARIO: "steer-absorbed" });
    const taskId = await newTask("fx", "fx-steer-first");
    const runId = await startTaskRun(taskId);
    await waitFor(() => promptsSeen().length > 0, 20_000, "the first prompt");
    const sent = await sendInput(runId, "fx-steer-text");
    expect(sent).toMatchObject({ delivered: true, runId });
    expect((await settledRun(runId)).status).toBe("succeeded");
    const rows = await messagesOf(taskId);
    expect(rows.map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([
      ["launch", "fx-steer-first", "delivered", runId],
      ["steer", "fx-steer-text", "delivered", runId],
    ]);
    expect(captured()).toContain("fx-steer-text");
    expect(await runs.listForTask(taskId)).toHaveLength(1);
  });

  test("fx: a steer the agent drops goes out as the next turn, from the same saved message", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const fx = KINDS[1]!;
    arm(fx, { FX_FAKE_SCENARIO: "steer-dropped" });
    const taskId = await newTask("fx", "fx-drop-first");
    const runId = await startTaskRun(taskId);
    await waitFor(() => promptsSeen().length > 0, 20_000, "the first prompt");
    const sent = await sendInput(runId, "fx-drop-text");
    expect(sent.delivered).toBe(true);
    await settledRun(runId);
    await waitFor(async () => (await runs.listForTask(taskId)).length === 2, 30_000, "the second run");
    const second = (await runs.listForTask(taskId)).find((r) => r.id !== runId)!;
    await settledRun(second.id);
    const steer = (await messagesOf(taskId)).filter((m) => m.raw === "fx-drop-text");
    expect(steer.map((m) => [m.source, m.state, m.deliveredRunId, m.attempts])).toEqual([["steer", "delivered", second.id, 2]]);
    expect(steer[0]!.state).toBe("delivered");
    expect(steer[0]!.deliveredRunId).toBe(second.id);
    expect(promptsSeen()).toEqual(["fx-drop-first", "fx-drop-text"]);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot second pass", () => {
  test("a leftover ACP host of a task whose run is over is ended and its files removed", async () => {
    const { reconcileOrphans } = await import("./orchestrator.ts");
    const { launchHost } = await import("./host/launcher.ts");
    const { hostLiveness } = await import("./host/registry.ts");
    const { dataDir } = await import("./db-path.ts");
    const { fakeAgentArgv } = await import("./host/host-test-util.ts");
    const taskId = await newTask("cursor", "second-pass");
    const leftover = await launchHost({
      dataDir, cwd: process.cwd(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, idleMs: null, disclaim: { on: false, bin: null },
      mode: "acp", taskId, runId: crypto.randomUUID(), argv: fakeAgentArgv("sleep"), driver: { v: 1 },
      acp: { autoReply: { kind: "none" }, redact: [] },
    } as never);
    const id = (leftover as { id: string }).id;
    try {
      expect((await hostLiveness(dataDir, id)).kind).toBe("alive");
      await reconcileOrphans();
      await waitFor(async () => (await hostLiveness(dataDir, id)).kind === "dead", 30_000, "the leftover host to be ended");
    } finally {
      const { stopHost } = await import("./host/registry.ts");
      await stopHost(dataDir, id, { force: true }).catch(() => undefined);
    }
  });
});
