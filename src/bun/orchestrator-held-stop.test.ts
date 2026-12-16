// POSIX-only test suite (a real agent host and a bun stub).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Stop on a task whose turn is over while its agent host still runs a background command, when the host cannot be
// stopped or checked (review S53): nothing may be retired as if the host were gone.

setDefaultTimeout(90_000);

const { rmTestRoot, snapshotTestEnv } = await import("./test-data-dir.ts");
const restoreEnv = snapshotTestEnv([
  "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_ARGS",
  "AGETOR_CLAUDE_DRIVER", "AGETOR_HARNESS_AUTO_ENABLE", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS",
]);
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "held-stop-")));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}"); // an account that has been used
delete process.env.AGETOR_CLAUDE_DRIVER;
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.CLAUDE_STUB_LOG = path.join(ROOT, "claude.log");
process.env.CLAUDE_STUB_STEP_MS = "60";
const { claudeStubPath, transcriptPath } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
const WORK = realpathSync(mkdtempSync(path.join(ROOT, "work-")));

const dbm = await import("./db.ts");
const { dataDir } = await import("./db-path.ts");
const orch = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const { hostPaths } = await import("./host/paths.ts");
const { pidAlive } = await import("./host/host-test-util.ts");
const { readHostState } = await import("./host/registry.ts");
const { assertNoLeakedHosts } = await import("../test-host-sweep.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const restoreHarnesses = snapshotHarnessState();
driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  dbm.harnesses.setEnabled("claude-code", true);
  dbm.trust.add([WORK], "test"); // a new folder would wait for the user's answer first (claude-trust)
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  restoreHarnesses();
  assertNoLeakedHosts(dataDir);
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

async function until(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await Bun.sleep(25);
  }
  throw new Error(`${what} not seen within ${timeoutMs}ms`);
}

const columnOf = async (id: string): Promise<string | undefined> => (await dbm.tasks.get(id))?.column;

test.skipIf(AGETOR_WINDOWS_SKIP)("review S53: Stop on a held task whose host cannot be stopped or checked keeps the card held and says why", async () => {
  const created = await orch.createTask({ title: "held stop", prompt: "start a job __stub_bg_120000__", agent: "claude-code", workdir: WORK, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in created) throw new Error(created.error);
  const id = created.task.id;
  const started = await orch.startTask(id);
  if ("error" in started) throw new Error(started.error);
  const runId = started.runId;
  await until(async () => (await dbm.runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
  expect(await columnOf(id)).toBe("running"); // held: the host still runs the command

  // A background agent of the task: its card goes only when it is known to have ended.
  const subId = `agent-held-stop`;
  // Its transcript is where the watcher looks for it: a path elsewhere is refused and its card retired for that.
  const sessionId = ((await dbm.runs.get(runId)) as unknown as { claudeSessionId: string }).claudeSessionId;
  const subDir = path.join(path.dirname(transcriptPath(WORK, sessionId)), sessionId, "subagents");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(path.join(subDir, `${subId}.jsonl`), "");
  await dbm.subagents.insertIfAbsent({ id: subId, taskId: id, runId: null, parentKind: "subagent", agentType: "Explore", description: "still working", spawnDepth: 1, sourcePath: path.join(subDir, `${subId}.jsonl`), status: "running", startedAt: Date.now(), endedAt: null });
  const subStatus = async (): Promise<string | undefined> => (await dbm.subagents.listForTask(id)).find((r) => r.id === subId)?.status;
  const session = driver.__sdkSessionForTest(id)!;
  const hostId = ((await dbm.runs.get(runId)) as unknown as { hostId: string }).hostId;
  const found = readHostState(dataDir, hostId);
  if (found.kind !== "ok") throw new Error("no host state");
  const hostPid = found.state.host.pid;
  const file = hostPaths(dataDir, hostId).state;
  const saved = readFileSync(file, "utf8");
  const client = session.client as unknown as { conn: unknown; endConnection(c: unknown): void; connected: boolean };
  const statusLines = async (): Promise<number> => (await dbm.runs.events(runId)).filter((e) => e.stream === "status" && e.data.includes("may still be working")).length;
  const done: string[] = [];
  const unsubscribe = orch.subscribeGlobal((e) => {
    if (e.kind === "run-status" && e.taskId === id && e.status === "succeeded" && e.reason !== "held") done.push(e.status);
  });
  try {
    writeFileSync(file, "not json", { mode: 0o600 });
    client.endConnection(client.conn);
    await until(() => !client.connected, 2_000, "the connection to drop");
    await orch.cancelRun(runId);
    // What the unfixed code did at once: give it the time to happen.
    await until(async () => (await columnOf(id)) !== "running", 1_500, "a release").catch(() => undefined);
    expect({ column: await columnOf(id), held: await orch.backgroundAgentsHoldTask(id), hostAlive: pidAlive(hostPid), agentCard: await subStatus(), said: await statusLines() })
      .toEqual({ column: "running", held: true, hostAlive: true, agentCard: "running", said: 1 });
  } finally {
    writeFileSync(file, saved, { mode: 0o600 });
  }
  // The host can be asked again: the pending Stop reaches it, it ends, and the card is released.
  await until(async () => !pidAlive(hostPid), 30_000, "the host to end");
  await until(async () => (await columnOf(id)) === "review", 30_000, "the card to be released");
  expect(await subStatus()).not.toBe("running");
  expect(done).toEqual([]); // work the user stopped is never announced as succeeded
  unsubscribe();
  await orch.deleteTask(id);
});
