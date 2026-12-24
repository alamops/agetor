// Test-only helper (imported only from the orchestrator-acp-host*.test.ts files).
//
// T60b-2: Cursor, Antigravity and fx run on an agent host. These tests drive the REAL orchestrator, the REAL agent host
// process and the REAL drivers against the ACP stubs (fixtures/cursor, fixtures/fx, fixtures/antigravity), on stubs
// that stand in for the real CLIs.
//
// The suite takes minutes on a CI runner, close to what one CI unit may take (`--unit-timeout-ms`), so it has one entry file
// per kind (review S61). Each entry file calls `setupAcpHostSuite()` once, then `describeKind` for its kind.
//
// This file reads rows through db-async.ts (in-process under `bun test`): only a `.test.ts` file may import db.ts, so the
// entry file hands in the raw connection the cases that rewrite rows need.

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_EFFORT, DEFAULT_MODEL, defaultModeFor, type Run } from "../shared/types.ts";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

export const AGETOR_WINDOWS_SKIP = process.platform === "win32";

export type Kind = "cursor" | "fx" | "antigravity" | "rovo";
export const KINDS: ReadonlyArray<{
  kind: Kind;
  sessionColumn: "cursorSessionId" | "fxSessionId" | "antigravitySessionId" | "rovoSessionId";
  /** The environment variable that names the stub's capture file. */
  capture: string;
  /** A prompt that keeps the turn open until the run is stopped, and the scenario variables that do it. */
  hold: { prompt: string; env: Record<string, string>; mode: string | null };
}> = [
  { kind: "cursor", sessionColumn: "cursorSessionId", capture: "CURSOR_FAKE_CAPTURE", hold: { prompt: "cursor-hold", env: { CURSOR_FAKE_SCENARIO: "hold" }, mode: null } },
  { kind: "fx", sessionColumn: "fxSessionId", capture: "FX_FAKE_CAPTURE_FILE", hold: { prompt: "fx-hold", env: { FX_FAKE_SCENARIO: "kill-cancel" }, mode: null } },
  { kind: "antigravity", sessionColumn: "antigravitySessionId", capture: "AGY_STUB_LOG", hold: { prompt: "agy-hold __stub_permission__ __stub_steerable__[2]", env: {}, mode: "askAll" } },
  { kind: "rovo", sessionColumn: "rovoSessionId", capture: "ROVO_STUB_LOG", hold: { prompt: "[hold]", env: {}, mode: "ask" } },
];
const SCENARIO_VARS = ["CURSOR_FAKE_SCENARIO", "FX_FAKE_SCENARIO", "AGY_STUB_SCENARIO", "ROVO_STUB_SCENARIO"];

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 20_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
}

export async function startTaskRun(taskId: string): Promise<string> {
  const { startTask } = await import("./orchestrator.ts");
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  if (!("runId" in started)) throw new Error("no runId");
  return started.runId;
}

export async function runOf(runId: string): Promise<Run & { hostId?: string | null }> {
  const { runs } = await import("./db-async.ts");
  return (await runs.get(runId)) as Run & { hostId?: string | null };
}

export async function settledRun(runId: string, timeoutMs = 30_000): Promise<Run & { hostId?: string | null }> {
  await waitFor(async () => (await runOf(runId)).status !== "running", timeoutMs, `run ${runId.slice(0, 6)} settled`);
  return await runOf(runId);
}

export async function messagesOf(taskId: string) {
  const { listAllForTask } = await import("./queued-inputs.ts");
  return await listAllForTask(taskId);
}

let lastLiveness = "";

export async function hostIsDead(hostId: string): Promise<boolean> {
  const { hostLiveness } = await import("./host/registry.ts");
  const { dataDir } = await import("./db-path.ts");
  const l = await hostLiveness(dataDir, hostId);
  lastLiveness = `${l.kind}/${"reason" in l ? l.reason : ""}`;
  return l.kind === "dead";
}

/** Wait for the host to be verified dead; a timeout names the last verdict (an "unknown" is a process table that could not be read). */
export async function waitHostGone(hostId: string, what = "the host to be gone"): Promise<void> {
  try {
    // A verdict of "unknown" (the process table could not be read in time on a loaded machine) is not an end: keep asking.
    await waitFor(() => hostIsDead(hostId), 60_000, what);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)} (last liveness ${lastLiveness})`);
  }
}

export async function hostFilesOf(hostId: string): Promise<string[]> {
  const { hostPaths } = await import("./host/paths.ts");
  const { dataDir } = await import("./db-path.ts");
  const p = hostPaths(dataDir, hostId);
  return [p.launch, p.state, p.log, p.sock].filter((f) => existsSync(f));
}

export async function statusLinesOf(runId: string): Promise<string[]> {
  const { runs } = await import("./db-async.ts");
  return (await runs.events(runId)).filter((e) => e.stream === "status").map((e) => e.data);
}

/** Pin this test file's folders and stubs and register its hooks. Call once, at the top level of the file. */
export async function setupAcpHostSuite(rawDb: () => Promise<Database>) {
  setDefaultTimeout(150_000);

  // db.ts captures AGETOR_DATA_DIR at first import. HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are pinned too, and given back
  // at the end: the files that share this process must not read this file's folders.
  const restoreEnv = snapshotTestEnv([
    "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR",
    "AGETOR_CURSOR_BIN", "AGETOR_FX_BIN", "AGETOR_ANTIGRAVITY_BIN", "AGETOR_CODEX_BIN",
    "AGETOR_CURSOR_DRIVER", "AGETOR_FX_DRIVER", "AGETOR_ANTIGRAVITY_DRIVER", "AGETOR_CODEX_DRIVER",
    "CURSOR_FAKE_SCENARIO", "CURSOR_FAKE_CAPTURE", "CURSOR_FAKE_GATE_FILE", "FX_FAKE_SCENARIO", "FX_FAKE_CAPTURE_FILE", "FX_FAKE_GATE_FILE", "FX_FAKE_MCP_HTTP", "AGY_STUB_LOG", "AGY_STUB_SCENARIO", "AGY_STUB_VERSION",
    "AGETOR_HOST_STATE_CHECK_MS",
    "AGETOR_ROVO_BIN", "AGETOR_ROVO_DRIVER", "ROVO_STUB_LOG", "ROVO_STUB_SCENARIO",
  ]);
  const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-acp-host-"));
  process.env.HOME = path.join(ROOT, "home");
  process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
  process.env.CODEX_HOME = path.join(ROOT, "codex");
  process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
  for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) mkdirSync(d, { recursive: true });
  const DATA_DIR = process.env.AGETOR_DATA_DIR;
  for (const k of ["CURSOR", "FX", "ANTIGRAVITY", "CODEX", "ROVO"]) delete process.env[`AGETOR_${k}_DRIVER`];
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
  process.env.AGETOR_ROVO_BIN = path.resolve(import.meta.dir, "fixtures/rovo/rovo-acp-stub.ts");
  process.env.AGY_STUB_VERSION = "1.5.22";
  // The harness-switch case hands its waiting message to `codex`: a stub, so no codex CLI of this machine is ever started.
  const codexCallsFile = path.join(toolDir, "codex-calls.log");
  writeFileSync(codexCallsFile, "");
  const codex = path.join(toolDir, "codex");
  writeFileSync(codex, `#!/bin/sh\necho "$@" >> "${codexCallsFile}"\ncase "$1" in\n  --version) echo "codex-cli 999.0.0";;\n  exec) cat >/dev/null;;\nesac\nexit 0\n`);
  chmodSync(codex, 0o755);
  process.env.AGETOR_CODEX_BIN = codex;
  /** The argument lines the codex stub was started with. */
  const codexCalls = (): string[] => readFileSync(codexCallsFile, "utf8").split("\n").filter(Boolean);

  let restoreHarnesses: () => void;
  if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
    const { harnesses } = await import("./db-async.ts");
    restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
    for (const k of KINDS) await harnesses.setEnabled(k.kind, true);
  });

  const taskIds: string[] = [];
  let captureFile = "";

  if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
    // A test that leaves a `running` run behind would be adopted by the next test's boot reconcile: end every run and task.
    const orch = await import("./orchestrator.ts");
    const { runs } = await import("./db-async.ts");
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
    restoreHarnesses?.();
    restoreEnv();
    rmTestDataDir(DATA_DIR);
  });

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

  /** A turn that stays open on its host until something ends it. */
  async function startHeld(k: (typeof KINDS)[number], mode: string | null = k.hold.mode): Promise<{ taskId: string; runId: string; hostId: string }> {
    arm(k, k.hold.env);
    const taskId = await newTask(k.kind, k.hold.prompt, mode);
    const runId = await startTaskRun(taskId);
    await waitFor(async () => (await runOf(runId)).hostId != null, 20_000, "the host id on the run row");
    await waitFor(() => promptsSeen().length > 0, 20_000, "the stub to receive the prompt");
    return { taskId, runId, hostId: (await runOf(runId)).hostId! };
  }

  /**
   * A `running` run of a task that never got as far as a host: the run row and the message in `sending` are one write
   * (`startRunForMessage`), exactly what a core leaves when it ends between that write and the host.
   */
  async function seedRunOfMessage(agent: string, raw: string): Promise<{ taskId: string; runId: string; messageId: string }> {
    const { runs } = await import("./db-async.ts");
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

  const tools = { rawDb, toolDir, writeShim, arm, promptsSeen, captured, newTask, startHeld, seedRunOfMessage, codexCalls };
  return { ...tools, describeKind: (kind: Kind): void => describeKind(KINDS.find((k) => k.kind === kind)!, tools) };
}

type Tools = Omit<Awaited<ReturnType<typeof setupAcpHostSuite>>, "describeKind">;

/** The cases every kind runs, under a `describe` named after the kind. */
function describeKind(k: (typeof KINDS)[number], { rawDb, arm, promptsSeen, newTask, startHeld, seedRunOfMessage, codexCalls }: Tools): void {
  describe.skipIf(AGETOR_WINDOWS_SKIP)(k.kind, () => {
    test("the first prompt is saved before the launch and delivered by the host; the run names a host and no terminal session; a follow-up is a second run through a second host", async () => {
      const { tasks } = await import("./db-async.ts");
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
      const { tasks } = await import("./db-async.ts");
      const { cancelRun } = await import("./orchestrator.ts");
      const { taskId, runId, hostId } = await startHeld(k);
      expect(await hostIsDead(hostId)).toBe(false);
      expect(await cancelRun(runId)).toBe(true);
      expect((await settledRun(runId)).status).toBe("cancelled");
      await waitHostGone(hostId);
      expect((await tasks.get(taskId))?.column).toBe("ready");
    });

    test("delete ends the host of a running turn, removes its files with the task", async () => {
      const { tasks, runs } = await import("./db-async.ts");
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
      const { tasks, runs } = await import("./db-async.ts");
      const { reconcileTaskSession, sendInput } = await import("./orchestrator.ts");
      const { taskId, runId, hostId } = await startHeld(k);
      const queued = await sendInput(runId, `${k.kind}-queued-for-the-old-harness`);
      expect(queued.delivered).toBe(true);
      const before = (await tasks.get(taskId))!;
      // Rovo has no effort to carry over. Supply the destination picks as
      // the RunPanel does when switching across kinds.
      const picks = k.kind === "rovo"
        ? { mode: defaultModeFor("codex"), model: DEFAULT_MODEL.codex, effort: DEFAULT_EFFORT.codex }
        : null;
      const after = (await tasks.update(taskId, { agent: "codex", ...picks }))!;
      await reconcileTaskSession(taskId, before, after, { picksReset: picks !== null });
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
        expect(codexCalls().some((line) => line.startsWith("exec"))).toBe(true); // the stub, never this machine's codex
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
      const { runs } = await import("./db-async.ts");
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
      const db = await rawDb();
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
      const db = await rawDb();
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
        // The launch is taken away (its cancel marker is placed and the launch file is gone), so a host still starting
        // starts no agent. Nothing verified the host ended, so the run is not settled yet (review S53).
        const deadline = Date.now() + 10_000;
        while (!(existsSync(p.cancel) && !existsSync(p.launch)) && Date.now() < deadline) await Bun.sleep(50);
        expect(existsSync(p.cancel)).toBe(true);
        expect(existsSync(p.launch)).toBe(false);
        await Bun.sleep(1_000);
        expect((await runOf(runId)).status).toBe("running");
      } finally {
        try {
          renameSync(`${p.state}.held`, p.state);
        } catch {
          /* the Stop removed it */
        }
      }
      // The host can be checked again: the kept Stop ends it, and only then is the run cancelled.
      expect((await settledRun(runId, 30_000)).status).toBe("cancelled");
      expect(() => process.kill(hostPid, 0)).toThrow();
      expect(promptsSeen()).toHaveLength(promptsBefore); // never started again
      expect((await statusLinesOf(runId)).filter((l) => l.includes("starting it again"))).toEqual([]);
    });

    test.skipIf(k.kind !== "cursor")("boot second pass (review N8): a host that cannot be verified and whose task is gone is ended by force, as a Claude host is", async () => {
      const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
      const { readHostState, hostLiveness } = await import("./host/registry.ts");
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const db = await rawDb();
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
      const db = await rawDb();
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
      const { tasks } = await import("./db-async.ts");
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
