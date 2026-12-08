import { afterAll, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";
import { makeScriptedClaudeTmux, type ScriptedConfig, type ScriptedSession } from "./test-scripted-claude-tmux.ts";

export interface Chunk {
  stream: string;
  data: string;
}

export interface Boot {
  taskId: string;
  tmux: ScriptedSession;
  chunks: Chunk[];
  jsonlPath: string;
  sessionId: string;
  fileReady: string[];
  statuses: () => string[];
  stderr: () => string;
  done: Promise<number>;
  stop: () => Promise<void>;
}

const WT = "/Users/me/.agetor/worktrees/4c34cf8f-a6fd-4f75-865c-92d7dbafa101";
export const REPO_E = { kind: "add-dir" as const, repo: "repo-e", path: `${WT}/repo-e` };
export const REPO_F = { kind: "add-dir" as const, repo: "repo-f", path: `${WT}/repo-f` };
export const DIRS = [
  { name: "repo-e", paths: [REPO_E.path] },
  { name: "repo-f", paths: [REPO_F.path] },
];

export async function until(cond: () => boolean, ms: number, label: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

/** A boot still unwinding when its test ends would show up as a launch in
 *  flight to every later file in this process (`launch-settle.test.ts`): keep
 *  the window short and wait for it to finish in `stop()`. */
const DEFAULT_TEST_BOOT_TIMEOUT_MS = 3_000;

export async function setupBootDialogsHarness() {
  const testDataDir = mkdtempSync(path.join(tmpdir(), "agetor-boot-dialogs-data-"));
  // `bun test` runs every file in one process: restored in afterAll.
  const savedDataDir = process.env.AGETOR_DATA_DIR;
  process.env.AGETOR_DATA_DIR = testDataDir;

  const { spawnClaudeViaTmux, dropSession, setBootTimeoutMs, setDeferredPromptTimeoutMs, markTmuxPromptAnswered, sessionNameFor, claudeBootsInFlight, answerTmuxPromptInPane, __forTest } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");
  const { activeTmuxPromptsForTask, answerTmuxPrompt } = await import("./interactions.ts");
  const { tasks, runs } = await import("./db.ts");
  const { makeTask } = await import("../cli/test-fixtures.ts");

  // One scripted tmux for the whole file, installed once: boot pollers from an
  // earlier test can still be unwinding, and they must only ever see their own session.
  const scripted = makeScriptedClaudeTmux();
  const savedTmuxBin = process.env.AGETOR_TMUX_BIN;
  process.env.AGETOR_TMUX_BIN = scripted.bin;
  afterAll(() => {
    // `bun test` runs every file in one process: leave the env as this file found it.
    if (savedTmuxBin === undefined) delete process.env.AGETOR_TMUX_BIN;
    else process.env.AGETOR_TMUX_BIN = savedTmuxBin;
    scripted.cleanup();
    rmTestDataDir(testDataDir);
    if (savedDataDir === undefined) delete process.env.AGETOR_DATA_DIR;
    else process.env.AGETOR_DATA_DIR = savedDataDir;
  });

  const cleanups: Array<() => void> = [];
  afterEach(() => {
    setBootTimeoutMs(null);
    setDeferredPromptTimeoutMs(null);
    for (const c of cleanups.splice(0)) c();
  });

  async function boot(
    cfg: Omit<ScriptedConfig, "jsonlPath">,
    o: {
      autoTrustDirectories?: Array<{ name: string; paths: string[] }>;
      deferredPrompt?: string;
      resume?: boolean;
      withRun?: boolean;
    } = {},
  ): Promise<Boot> {
    // The tmux session name keeps only the first 12 characters of the id.
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const bootsBefore = claudeBootsInFlight();
    const timeoutOverride = setBootTimeoutMs(null);
    setBootTimeoutMs(timeoutOverride ?? DEFAULT_TEST_BOOT_TIMEOUT_MS);
    const cwd = mkdtempSync(path.join(tmpdir(), "agetor-boot-cwd-"));
    const jsonlPath = jsonlPathFor(cwd, sessionId, null);
    // The scratch config dir: keep the session file out of the real ~/.claude.
    const configDir = mkdtempSync(path.join(tmpdir(), "agetor-boot-cfg-"));
    const jsonl = jsonlPathFor(cwd, sessionId, configDir);
    mkdirSync(path.dirname(jsonl), { recursive: true });
    void jsonlPath;
    if (o.resume) writeFileSync(jsonl, "");
    const tmux = scripted.add(sessionNameFor(taskId), { ...cfg, jsonlPath: o.resume ? undefined : jsonl });
    if (o.withRun) {
      // The DB is one process-wide singleton shared by every test file: remove the
      // rows afterwards or a later file's reconcile sees this file's "running" run.
      cleanups.push(() => { try { tasks.delete(taskId); } catch { /* already gone */ } });
      const runId = `run-${taskId}`;
      tasks.insert(makeTask({ id: taskId, runId: null, column: "running" }));
      runs.insert({
        id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
        tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null,
        fxSessionId: null, antigravitySessionId: null,
      } as never);
      tasks.update(taskId, { runId });
    }
    const chunks: Chunk[] = [];
    const fileReady: string[] = [];
    const agent = await spawnClaudeViaTmux({
      taskId,
      // As `buildClaudeArgv` builds it: `--resume` reopens the session file,
      // `--session-id` starts one; a deferred prompt is pasted, never in argv.
      argv: [
        "claude",
        ...(o.resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
        ...(o.deferredPrompt ? [] : ["hello"]),
      ],
      env: {},
      cwd,
      onChunk: (stream, data) => { chunks.push({ stream, data }); },
      sessionId,
      configDir,
      mode: null,
      deferredPrompt: o.deferredPrompt,
      autoTrustDirectories: o.autoTrustDirectories,
      onSessionFileReady: (id) => { fileReady.push(id); },
    });
    const done = agent.done;
    done.catch(() => {});
    const stop = async (): Promise<void> => {
      await dropSession(taskId);
      // The boot wait ends at its (short) timeout once the session is gone.
      await until(() => claudeBootsInFlight() <= bootsBefore, 15_000, "the boot to unwind");
    };
    cleanups.push(() => {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    });
    return {
      taskId, tmux, chunks, jsonlPath: jsonl, sessionId, fileReady,
      statuses: () => chunks.filter((c) => c.stream === "status").map((c) => c.data),
      stderr: () => chunks.filter((c) => c.stream === "stderr").map((c) => c.data).join("\n"),
      done,
      stop,
    };
  }

  /** What the answer route does once `answerTmuxPromptInPane` reports success. */
  function settleLikeTheRoute(taskId: string, card: { id: string; fingerprint: string }, key: string, recarded?: boolean): void {
    markTmuxPromptAnswered(taskId, card.fingerprint);
    if (!recarded) answerTmuxPrompt(card.id, { key });
  }

  return {
    boot,
    settleLikeTheRoute,
    activeTmuxPromptsForTask,
    answerTmuxPrompt,
    answerTmuxPromptInPane,
    markTmuxPromptAnswered,
    setBootTimeoutMs,
    setDeferredPromptTimeoutMs,
    __forTest,
  };
}
