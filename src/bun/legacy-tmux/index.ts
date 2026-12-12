// Runs an earlier, tmux-based Agetor started, followed and finished by this one (T54, plan §7.5 and §3.3 row 9).
//
// After an update a `runs` row can still say `status = running` with a `tmux_session` and no `host_id`. Its agent
// is a process the old build started below a tmux server, and nothing here starts, asks or signals tmux: the
// process table, the run's own log or transcript files and `endVerified` are all it uses. The module goes away
// a few releases after the update, with the old drivers it reads (T70).
//
// Windows psmux: untested. The Windows paths (matching by `--session-id` or a `run-capture` command line, and
// leaving the server alone) follow the plan and the fake process table, but no psmux was run for them.
//
// The orchestrator's part (T60), in `reconcileOrphans`, for a running row with `tmux_session` set and no `host_id`:
//
//   const out = await followLegacyRun({ runId: row.id, taskId: row.task_id, kind, harnessId: row.agent,
//     cwd, mode: task.mode, onChunk, seenLineUuids: await runs.seenLineUuidsForTask(row.task_id),
//     claudeSessionId: row.claude_session_id, configDir, copilot, opencode });
//   if (out.kind === "orphan") { orphaned.push(...); continue; }
//   registerActiveRun(row.id, row.task_id, task, out.agent);   // out.agent has done, kill
//   attachDoneHandler(row.id, row.task_id, out.agent);
//   reattachedTaskIds.add(row.task_id);
//
// and, once every legacy row has been handed over, `await sweepLegacyTmux()` once (idle Claude sessions that have
// no run row, then an idle tmux server).

import path from "node:path";
import type { ChunkHandler, SpawnedAgent } from "../agent-types.ts";
import { dataDir } from "../db-path.ts";
import { harnesses, runs, subagents, tasks } from "../db-async.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { jsonlPathFor, rememberClaudeCwd } from "../claude-session-path.ts";
import type { AgentKind } from "../../shared/types.ts";
import {
  LEGACY_STARTED_BEFORE_UPDATE_NOTE,
  followClaudeRun,
  followKeptClaude,
  sweepIdleClaude,
  type IdleSweepResult,
  type LegacyClaudeSession,
} from "./claude.ts";
import {
  followOneShot,
  type CopilotFollowDeps,
  type OneShotKind,
  type OpencodeFollowDeps,
} from "./logs.ts";
import {
  endIdleLegacyServers,
  endLegacyProcess,
  findRunProcesses,
  systemProcessDeps,
  type EndOutcome,
  type EndServersResult,
  type ProcessDeps,
} from "./processes.ts";
import type { ProcInfo } from "../host/process-tree.ts";

export { LEGACY_STARTED_BEFORE_UPDATE_NOTE } from "./claude.ts";

/** What the module reads and asks of the rest of the core. Injectable so a test needs no database and no tmux. */
export interface LegacyDeps {
  process: ProcessDeps;
  dataDirPath: string;
  hasRunningSubagents(taskId: string): Promise<boolean>;
  taskIdsForSession(sessionId: string): Promise<string[]>;
  /** Where a Claude session's transcript is, one per task that has it (the task's folder and harness decide). */
  transcriptsOf(sessionId: string, taskIds: string[]): Promise<string[]>;
  /** Line ids saved for one run. */
  runLineUuids(runId: string): Promise<Set<string>>;
}

export function defaultLegacyDeps(): LegacyDeps {
  return {
    process: systemProcessDeps(dataDir),
    dataDirPath: dataDir,
    hasRunningSubagents: (taskId) => subagents.hasRunning(taskId),
    taskIdsForSession: (sessionId) => runs.taskIdsWithSession("claude_session_id", sessionId),
    runLineUuids: (runId) => runs.seenLineUuidsForRun(runId),
    transcriptsOf: async (sessionId, taskIds) => {
      const files = new Set<string>();
      for (const id of taskIds) {
        const task = await tasks.get(id);
        if (!task) continue;
        const harness = await harnesses.getByIdOrKind(task.agent);
        const cwd = task.worktreePath ?? task.workdir;
        await rememberClaudeCwd(cwd); // the folder is named after the real path (resolved disclaimed)
        files.add(jsonlPathFor(cwd, sessionId, harness ? claudeConfigDirFor(harness) : null));
      }
      return [...files];
    },
  };
}

/** One `running` run of the old build, as `reconcileOrphans` reads it. */
export interface LegacyRun {
  runId: string;
  taskId: string;
  kind: AgentKind;
  harnessId: string;
  cwd: string;
  mode: string | null;
  /** The run's chunk handler (`makeChunkHandler`). */
  onChunk: ChunkHandler;
  /** Every line id saved for the task: replaying a log or transcript never saves a row twice. */
  seenLineUuids: Set<string>;
  /** Claude: `row.claude_session_id`, and the harness's config folder (`claudeConfigDirFor`). */
  claudeSessionId?: string | null;
  configDir?: string | null;
  /** Copilot and OpenCode need what their old reattach took (see `reattachCopilotSession`, `reattachOpencodeTurn`). */
  copilot?: CopilotFollowDeps;
  opencode?: OpencodeFollowDeps;
  onSessionId?: (id: string) => void;
}

export type LegacyFollow =
  | {
      kind: "orphan";
      /** `gone-no-end`: the output is loaded, the run ended with no result. `retired-driver`: not a tmux driver any more. */
      reason: "gone-no-end" | "no-transcript" | "unreadable" | "retired-driver";
    }
  | {
      kind: "follow";
      /** What `registerActiveRun` and `attachDoneHandler` take. A new message is queued (`legacyBusy`,
       *  `whenLegacyGone`), never typed into a session nobody can reach. */
      agent: Pick<SpawnedAgent, "kill" | "done">;
      /** The text the run shows while it is followed, or null (`LEGACY_STARTED_BEFORE_UPDATE_NOTE`). */
      note: string | null;
    };

// -- what this core is still holding ----------------------------------------------------------------------------

interface Held {
  runId: string;
  /** End the run's processes now (cancelled); resolves when they are gone. */
  endNow(): Promise<void>;
  alive(): boolean;
  whenGone: Promise<void>;
}

const heldByTask = new Map<string, Set<Held>>();
const notes = new Set<string>();
/** Claude session ids this core follows: the idle sweep leaves them to their run. */
const followedSessions = new Set<string>();

function hold(taskId: string, held: Held): void {
  let set = heldByTask.get(taskId);
  if (!set) heldByTask.set(taskId, (set = new Set()));
  set.add(held);
  void held.whenGone.then(() => {
    const cur = heldByTask.get(taskId);
    cur?.delete(held);
    if (cur && cur.size === 0) heldByTask.delete(taskId);
  });
}

/**
 * An old Claude session with no run to follow that is still working (or that could not be ended): held for every task that
 * has its session id, so a new message waits for it (`legacyBusy`), Stop, delete and archive end it (`dropLegacyTask`), and it is
 * ended by itself once nothing runs (§7.5 rows 7, 9 and 10; M17).
 */
function adoptKeptClaude(
  deps: LegacyDeps,
  found: { proc: ProcInfo; sessionId: string; server: ProcInfo | null },
  taskIds: string[],
  o: { watchOnly: boolean },
): void {
  if (followedSessions.has(found.sessionId)) return;
  const kept = followKeptClaude({
    deps: deps.process,
    proc: found.proc,
    server: found.server,
    sessionId: found.sessionId,
    taskIds,
    hasRunningSubagents: deps.hasRunningSubagents,
    transcriptsOf: () => deps.transcriptsOf(found.sessionId, taskIds),
    watchOnly: o.watchOnly,
    afterSettle: async () => { await endIdleLegacyServers(deps.process); },
  });
  followedSessions.add(found.sessionId);
  void kept.whenGone.then(() => { followedSessions.delete(found.sessionId); });
  for (const taskId of taskIds) {
    hold(taskId, { runId: `kept:${found.sessionId}`, endNow: () => kept.endNow(), alive: () => kept.alive(), whenGone: kept.whenGone });
  }
}

/** True while an old session of this task is still followed or still has its process: queue a new message. */
export function legacyBusy(taskId: string): boolean {
  for (const h of heldByTask.get(taskId) ?? []) if (h.alive()) return true;
  return false;
}

/** Resolves once no old session of the task is left (at once when there is none): then send the queued message. */
export async function whenLegacyGone(taskId: string): Promise<void> {
  for (;;) {
    const pending = [...(heldByTask.get(taskId) ?? [])].filter((h) => h.alive());
    if (pending.length === 0) return;
    await Promise.all(pending.map((h) => h.whenGone));
  }
}

/** The note a followed run shows (`LEGACY_STARTED_BEFORE_UPDATE_NOTE`), or null once it settled or never had one. */
export function legacyNoteFor(runId: string): string | null {
  return notes.has(runId) ? LEGACY_STARTED_BEFORE_UPDATE_NOTE : null;
}

/** Delete, archive, harness switch: end this task's old processes (verified). Safe with none. */
export async function dropLegacyTask(taskId: string): Promise<void> {
  await Promise.all([...(heldByTask.get(taskId) ?? [])].map((h) => h.endNow()));
}

/** Stop all and quit: end every old process this core holds (verified). */
export async function endAllLegacy(): Promise<void> {
  await Promise.all([...heldByTask.keys()].map((t) => dropLegacyTask(t)));
}

/**
 * What a quit or a daemon stop does about the old processes this core follows. §7.5: one is ended only on Stop, delete,
 * archive, a harness switch or an explicit "Stop all and quit"; a plain quit keeps it and the next core follows it
 * again. `stopTasks` is that explicit choice: both quit paths (`index.ts`, `headless.ts`) pass it, and today none
 * offers it, so it is false there (T62 adds the choice and `agetor daemon stop --stop-tasks`). Returns whether the old
 * processes were ended.
 */
export async function endLegacyOnQuit(opts: { stopTasks: boolean }): Promise<boolean> {
  if (!opts.stopTasks) return false;
  await endAllLegacy();
  return true;
}

// -- the entry points ----------------------------------------------------------------------------------------------

const ONE_SHOT: ReadonlySet<AgentKind> = new Set<AgentKind>(["codex", "gemini", "copilot", "opencode"]);

/**
 * Follow one run of the old build to its end (or find that it has none). Never starts tmux, never signals a
 * process it has not verified.
 */
export async function followLegacyRun(run: LegacyRun, deps: LegacyDeps = defaultLegacyDeps()): Promise<LegacyFollow> {
  const afterSettle = async (): Promise<void> => { await endIdleLegacyServers(deps.process); };

  if (run.kind === "claude-code") {
    if (!run.claudeSessionId) return { kind: "orphan", reason: "no-transcript" };
    const out = await followClaudeRun({
      deps: deps.process,
      taskId: run.taskId,
      runId: run.runId,
      cwd: run.cwd,
      sessionId: run.claudeSessionId,
      configDir: run.configDir ?? null,
      mode: run.mode,
      onChunk: run.onChunk,
      seenLineUuids: run.seenLineUuids,
      currentRunLineUuids: await deps.runLineUuids(run.runId),
      hasRunningSubagents: deps.hasRunningSubagents,
      afterSettle,
    });
    if (out.kind === "orphan") {
      // The transcript is not where this core looks but the process is there: it was left alone (S17), and is held so that
      // nothing starts beside it.
      if (out.leftRunning && out.leftRunning.length > 0) {
        adoptKeptClaude(deps, { proc: out.leftRunning[0]!.proc, sessionId: run.claudeSessionId, server: out.leftRunning[0]!.server }, [run.taskId], { watchOnly: false });
      }
      return { kind: "orphan", reason: out.reason };
    }
    notes.add(run.runId);
    const session: LegacyClaudeSession = out.session;
    followedSessions.add(session.sessionId);
    void session.whenGone.then(() => { followedSessions.delete(session.sessionId); });
    hold(run.taskId, { runId: run.runId, endNow: () => session.endNow(), alive: () => session.alive(), whenGone: session.whenGone });
    void out.agent.done.then(() => { notes.delete(run.runId); }, () => { notes.delete(run.runId); });
    return { kind: "follow", agent: out.agent, note: LEGACY_STARTED_BEFORE_UPDATE_NOTE };
  }

  if (ONE_SHOT.has(run.kind)) {
    const out = await followOneShot({
      kind: run.kind as OneShotKind,
      runId: run.runId,
      dataDirPath: deps.dataDirPath,
      deps: deps.process,
      onChunk: run.onChunk,
      seenLineUuids: run.seenLineUuids,
      onSessionId: run.onSessionId,
      copilot: run.copilot,
      opencode: run.opencode,
      afterSettle,
    });
    if (out.kind === "orphan") return out;
    // Busy until the processes are confirmed gone, which can be after the run's `done` (an end that could not be confirmed
    // leaves the process in the table: S16). Stop waits for the run's own end only, never for that.
    let alive = true;
    const whenGone = Promise.all([out.done.then(() => undefined, () => undefined), out.whenGone]).then(() => { alive = false; });
    hold(run.taskId, {
      runId: run.runId,
      endNow: async () => { out.kill(); await out.done.then(() => undefined, () => undefined); },
      alive: () => alive,
      whenGone,
    });
    return {
      kind: "follow",
      agent: { done: out.done, kill: out.kill },
      note: null,
    };
  }

  // Cursor's old tmux driver is retired (its agent runs over ACP now): end what is left of it, verified, by the
  // log it held open, then orphan the run. Antigravity and fx never ran in a tmux session a run can name.
  if (run.kind === "cursor") {
    const log = path.join(deps.dataDirPath, "cursor-logs", `${run.runId}.jsonl`);
    const found = await findRunProcesses(deps.process, { logPaths: [log] });
    for (const m of found.matches) await endLegacyProcess(m.proc, deps.process);
    await afterSettle();
  }
  return { kind: "orphan", reason: "retired-driver" };
}

/**
 * Once every old run has been handed to `followLegacyRun`: end the Claude sessions of the old build that no run
 * follows (idle, no background work, session id in this database), then the tmux server when only `_agetor-ctl`
 * is left in it.
 */
export async function sweepLegacyTmux(
  deps: LegacyDeps = defaultLegacyDeps(),
): Promise<{ claude: IdleSweepResult; servers: EndServersResult }> {
  const claude = await sweepIdleClaude({
    deps: deps.process,
    followed: followedSessions,
    taskIdsForSession: deps.taskIdsForSession,
    hasRunningSubagents: deps.hasRunningSubagents,
    transcriptsOf: deps.transcriptsOf,
    adopt: (found, taskIds, o) => adoptKeptClaude(deps, found, taskIds, o),
  });
  const servers = await endIdleLegacyServers(deps.process);
  return { claude, servers };
}

/** An OpenCode server the old build hosted in tmux, as `opencode-server.ts` adopts it (`kind: "legacy"`). */
export interface LegacyOpencodeServer {
  harnessId: string;
  /** `<dataDir>/opencode-servers/<safeId>.log`: the file the server holds open. */
  logPath: string;
}

/**
 * End an adopted legacy OpenCode server once it is idle (the caller, `opencode-server.ts`, decides that: nothing
 * runs on it any more). The process is found below our tmux server by its log, then ended verified; the tmux
 * server goes with it when only `_agetor-ctl` is left. `gone`: no such process was left.
 */
export async function endLegacyOpencodeServer(
  server: LegacyOpencodeServer,
  deps: LegacyDeps = defaultLegacyDeps(),
): Promise<EndOutcome> {
  const found = await findRunProcesses(deps.process, { logPaths: [server.logPath] });
  let outcome: EndOutcome = "gone";
  for (const m of found.matches) {
    const one = await endLegacyProcess(m.proc, deps.process);
    if (one === "left-alone") outcome = "left-alone";
    else if (outcome === "gone") outcome = one;
  }
  await endIdleLegacyServers(deps.process);
  return outcome;
}
