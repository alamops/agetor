import pkg from "../../package.json" with { type: "json" };
import { API_TOKEN, CLI_TOKEN, formatHostForUrl, getApiPort, resolveApiHost } from "./api-config.ts";
import { dataDir } from "./db-path.ts";
import { disposeSdkSessions } from "./claude-sdk-driver.ts";
import {
  freezeLaunches,
  keepAwakeWorkActive,
  launchesInFlight,
  startOpencodeServerDriver,
  stopIdleOpencodeServersOnRealStop,
  stopOpencodeServerDriver,
  reconcileHarnessFailover,
  reconcileOrphans,
  reconcilePendingHarnessSwaps,
  releaseBootLimitSettlements,
  rearmFxAutoResumes,
  stopFxAutoResumeTimers,
  subscribeGlobal,
  subscribeKeepAwakeActivity,
  waitForLaunchesToSettle,
} from "./orchestrator.ts";
import { stopAllAutoRetryTimers } from "./harness-failover.ts";
import { showOpenAsks } from "./crew/asks.ts";
import { initCrewFollow } from "./crew/follow.ts";
import { initCrewNews } from "./crew/news.ts";
import { initCrewQueue } from "./crew/queue.ts";
import { initPipelineRunner, reconcilePipelineRuns } from "./pipeline-runner.ts";
import { adoptOpencodeServers } from "./opencode-server.ts";
import { startLagMonitor, stopLagMonitor } from "./event-loop-lag.ts";
import { scheduleRetention, stopRetentionTimers } from "./retention.ts";
import { requestPreviewTwinSweep } from "./preview-twins.ts";
import { DISCLAIM_PREF_KEY } from "./disclaim.ts";
import { initDisclaimSwitch } from "./disclaim-switch.ts";
import { initKeepAwake, stopKeepAwake } from "./keep-awake.ts";
import { KEEP_AWAKE_PREF, parseKeepAwakePreference } from "../shared/keep-awake.ts";
import { stopBrowser } from "./browser/browsers.ts";
import { closeConnections } from "./connections/client.ts";
import { endLeftDevices, stopDevices } from "./devices/devices.ts";
import { stopAllTests } from "./browser/test-run.ts";
import { startApiServer, attachedClientCount, closeDictation } from "./server.ts";
import { rehydratePath } from "./login-path.ts";
import { refreshAllModels, startPeriodicDiscovery } from "./model-discovery.ts";
import { reapLiveFxProcs } from "./fx-acp.ts";
import { applyQuitTasks, drainQuitCore, QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS } from "./quit-tasks.ts";
import { QUIT_CLAUDE_EXT_MS } from "./quit-budget.ts";
import { claudeExtRecoverAtBoot, claudeExtSettled, claudeExtWorking } from "./claude-ext/index.ts";
import {
  writeCoreCreds,
  removeCoreCreds,
  readCoreCreds,
  probeLiveCore,
} from "./core-creds.ts";
import { daemonLog } from "./daemon-log.ts";
import { startOnFreePort } from "./app-takeover.ts";
import { IS_WINDOWS } from "./platform.ts";
import { warmWindowsCodexBin } from "./windows-codex.ts";
import { bootReadySignal } from "./boot-gate.ts";
import { startTasksChangedPush } from "./task-change-push.ts";
import { installCoreLog, registerLogSecret } from "./core-log.ts";
import { preferences, runs, setTaskDecorations, subagents } from "./db-async.ts";
import { awaitDbReady, type QuitDrainDeps } from "./boot-db.ts";
import { countPendingForTask, pendingCountsByTask, preloadPipelineParents } from "./interactions.ts";
import { countTerminals, terminalCountsByTask } from "./terminals.ts";
import { CORE_EXIT_PARK, HANDOFF_LAUNCH_SETTLE_MS, launchedBy, resolveIdleTimeoutMs } from "./daemon-mode.ts";
import { startRemoteGateway, type RemoteGateway } from "./remote/gateway.ts";
import {
  installHeadlessNotifications,
  shouldPostHeadlessNotifications,
  type HeadlessNotificationSink,
} from "./headless-notifications.ts";
import { USAGE_POLL_SWEEP_MS } from "../shared/types.ts";
import { pollAllUsage } from "./usage/poller.ts";
import { resumeIncompleteImports } from "./claude-session-import.ts";
import { resumeIncompleteOpencodeImports } from "./opencode-session-import.ts";
import { checkAllHarnesses } from "./agent-status.ts";
import { applyHarnessAutoEnable } from "./harness-auto-enable.ts";

/**
 * Headless Agetor core — the same Bun server + orchestrator the desktop app
 * runs, minus Electrobun (no window, menu, updater, or before-quit confirm).
 * The `agetor` CLI auto-spawns this when no live core exists so the CLI works
 * with the app closed; it shares the same `$AGETOR_DATA_DIR` state, so tasks
 * created here also show up in the app.
 *
 * `runDaemon` is exported (not run on import) so the compiled CLI binary can
 * carry the server stack but only boot it under the hidden `__daemon`
 * subcommand — every client command lazy-loads this module, so `bun src/cli`
 * never opens the database just to run `agetor ls`.
 */

const IDLE_CHECK_MS = 30_000;
// The idle-shutdown timeout comes from `resolveIdleTimeoutMs()` (daemon-mode.ts),
// read when `runDaemon` starts: a CLI-spawned daemon exits after 5 min with no
// run, no running background agent/workflow and no attached client; the
// background login-item core never idle-exits; `AGETOR_DAEMON_IDLE_MS`
// overrides both (`0` = never). See docs/plans/always-on-host.md §1 item 2.

/** Ceiling on how long a `running` subagent row alone can hold the daemon up.
 *  Two row classes can never settle on their own: workflow container rows are
 *  deliberately exempt from the `STALE_SUBAGENT_SETTLE_MS` backstop
 *  (claude-subagents.ts) — they're settled only by their completion
 *  notification or user action — and rows created while
 *  `AGETOR_TRACK_SUBAGENTS=0` is set are no-op stubs nothing will ever flip
 *  to `completed`. Without a ceiling either one pins the daemon alive
 *  forever. Past this ceiling the daemon may idle-exit exactly as it did
 *  before this feature existed: the agent's host survives the exit, and the
 *  next boot's `reconcileOrphans` reattaches or orphans it. */
const SUBAGENT_HOLD_MAX_MS = 6 * 60 * 60 * 1000; // 6h

/** Set once a swallowed `hasRunningWork` error has been logged, so a
 *  sustained failure (e.g. SQLITE_BUSY) doesn't spam the log every 30s —
 *  but a daemon that idle-exited during a DB failure window is still
 *  diagnosable from the single line it did emit. */
let loggedHasRunningWorkError = false;

async function hasRunningRuns(): Promise<boolean> {
  try {
    return (await runs.runningTasks()).length > 0;
  } catch {
    return false;
  }
}

/** Daemon-wide "is anything still working?" — running runs OR running
 *  background agents/workflows (subagent rows started within
 *  `SUBAGENT_HOLD_MAX_MS`) OR the Claude extensions manager's work (a change,
 *  a `claude` command, a request to a session, or an open sign-in, which ends
 *  by its own ten-minute limit). Exported for tests. */
export async function hasRunningWork(): Promise<boolean> {
  if (claudeExtWorking()) return true;
  if (await hasRunningRuns()) return true;
  try {
    return await subagents.hasAnyRunning(Date.now() - SUBAGENT_HOLD_MAX_MS);
  } catch (err) {
    if (!loggedHasRunningWorkError) {
      loggedHasRunningWorkError = true;
      daemonLog(
        `hasRunningWork: subagents.hasAnyRunning failed, treating as idle: ${(err as Error)?.message ?? String(err)}`,
      );
    }
    return false;
  }
}

/** What `endAgentsOnShutdown` calls: the quit choice, the OpenCode detach and the close of the agent sessions. */
export interface ShutdownAgentsDeps {
  applyTasks(choice: "stop" | "keep"): Promise<unknown>;
  detachOpencode(): void;
  disposeSessions(): void;
  log(msg: string): void;
}

const realShutdownAgentsDeps: ShutdownAgentsDeps = {
  applyTasks: (choice) => applyQuitTasks(choice),
  detachOpencode: () => stopOpencodeServerDriver(),
  disposeSessions: () => disposeSdkSessions(),
  log: (msg) => daemonLog(msg),
};

/**
 * The agents' part of the shutdown. A keep detaches the OpenCode driver at once (the servers and their turns live on for the
 * next core), applies "keep" and closes the sessions. `--stop-tasks` applies "stop" FIRST and detaches the driver after it:
 * a server run stopped while its driver is detached cannot settle, and Stop all would wait out its whole window for it.
 * Never rejects; the sessions are closed last either way, so the stop still has its connections.
 */
export function endAgentsOnShutdown(stopTasks: boolean, deps: ShutdownAgentsDeps = realShutdownAgentsDeps): Promise<void> {
  const detach = (): void => {
    try {
      deps.detachOpencode();
    } catch (err) {
      deps.log(`detaching the OpenCode driver failed: ${String(err)}`);
    }
  };
  if (!stopTasks) detach();
  return deps
    .applyTasks(stopTasks ? "stop" : "keep")
    .then(
      () => undefined,
      (err: unknown) => deps.log(`applying the choice about the tasks failed: ${String(err)}`),
    )
    .finally(() => {
      if (stopTasks) detach();
      deps.disposeSessions();
    });
}

let shuttingDown = false;
let handingOff = false;
/** Upper bound on waiting for `freezeLaunches`' backlog writes at shutdown. */
const SHUTDOWN_FREEZE_WAIT_MS = 3_000;
/** The shutdown of `agetor daemon stop --stop-tasks` also waits for Stop all (its own bound, `QUIT_STOP_ALL_MAX_MS`, plus the old sessions). */
const SHUTDOWN_STOP_TASKS_WAIT_MS = QUIT_STOP_ALL_MAX_MS + QUIT_LEGACY_MAX_MS;

/**
 * The app asked for the port (`/daemon/shutdown {mode:"handoff"}`). Exiting
 * right away would strand any agent launch this process is still in the middle
 * of — a claude session waiting for its > 4 KB first prompt to be pasted, or
 * for its startup dialog to be confirmed, never writes its JSONL, and the app's
 * restore orphans it after the grace. So stop taking new work first
 * (`freezeLaunches`: a launch started during the wait would only be cut off at
 * its deadline), then wait (bounded) for the in-flight launches to settle, then
 * shut down. The core keeps serving reads meanwhile; a stop request or a
 * signal still exits at once.
 */
async function handOffPort(reason: string, code: number): Promise<void> {
  if (handingOff || shuttingDown) return;
  handingOff = true;
  // No edit of the Claude extensions manager starts now; one under way ends meanwhile (the launch wait below is longer). The
  // shutdown waits for the same end, so the port is still free within the app's wait for it.
  void claudeExtSettled(QUIT_CLAUDE_EXT_MS);
  await freezeLaunches();
  const pending = launchesInFlight();
  if (pending > 0) {
    daemonLog(`handoff requested — waiting for ${pending} agent launch(es) to settle`);
    const settled = await waitForLaunchesToSettle(HANDOFF_LAUNCH_SETTLE_MS);
    if (!settled) {
      daemonLog(
        `handoff: ${launchesInFlight()} launch(es) still pending after ${HANDOFF_LAUNCH_SETTLE_MS / 1000}s — handing off anyway`,
      );
    }
  }
  shutdown(reason, code);
}
/** True once THIS process wrote the creds file. A core that never bound (it
 *  lost the port to a live core, or got a signal mid-boot) must not delete the
 *  winner's creds on its way out. */
let ownsCreds = false;
/** The Companion gateway of this core (null until started, and with the Companion compiled out it is a no-op object). */
let remoteGateway: RemoteGateway | null = null;
/** Set while a shutdown that keeps the tasks is running and a later `--stop-tasks` request asked for the stronger choice (S46). */
let upgradeToStopTasks: Promise<void> | null = null;
/** True once the running shutdown decided to stop the tasks. */
let shutdownStopsTasks = false;
function shutdown(reason: string, code = 0, opts: { realStop?: boolean; stopTasks?: boolean } = {}): void {
  if (shuttingDown) {
    // A second request while a shutdown that keeps the tasks is running: the stronger choice wins, as in the app's quit
    // (`createQuitAgents`). The first sequence waits for it before the process exits (`drainAfterLateStop`).
    if (opts.stopTasks === true && !shutdownStopsTasks && !upgradeToStopTasks) {
      shutdownStopsTasks = true;
      daemonLog(`shutdown already running (${reason}): the request to stop the tasks is applied too`);
      upgradeToStopTasks = realShutdownAgentsDeps
        .applyTasks("stop")
        .then(() => undefined, (err: unknown) => daemonLog(`applying the choice about the tasks failed: ${String(err)}`));
    }
    return;
  }
  shuttingDown = true;
  shutdownStopsTasks = opts.stopTasks === true;
  daemonLog(`shutting down (${reason})`);
  // Take no new work, and keep the follow-ups queued in memory (they would die
  // with the process) in their tasks' backlog trays. Idempotent: a handoff
  // already froze before its launch wait. The freeze stops taking work at the
  // call; its backlog writes are database hops, awaited (bounded) below before
  // the database worker is closed.
  const freezing = freezeLaunches().catch((err: unknown) => {
    daemonLog(`freezing launches failed: ${String(err)}`);
  });
  // An edit of the Claude extensions manager under way gets to its end (bounded; a hand-off started it already), and no new one
  // starts. It runs beside the steps below, so it adds at most what is left of it after their own wait.
  const extSettled = claudeExtSettled(QUIT_CLAUDE_EXT_MS);
  // fx-acp.ts's own SIGINT/SIGTERM/SIGHUP handlers always reap `fx acp`
  // children but only call `process.exit` themselves when they're the sole
  // listener for that signal — since this module registers its own
  // SIGINT/SIGTERM handlers below (making fx-acp's handler NOT the sole
  // listener), fx-acp steps back and this shutdown path is what actually
  // owns the exit sequence. That means this is also the path responsible for
  // reaping any live fx children — do it explicitly, before the rest of
  // teardown, rather than relying on fx-acp's handler to have done it.
  reapLiveFxProcs();
  // The Companion: sessions end and the relay link closes first, so a phone is never left on a half-closed core (its mailbox is free for
  // the app, or the next core, to take). Fire-and-forget: it is synchronous in effect, and the shutdown below is bounded anyway.
  void remoteGateway?.stop().catch(() => undefined);
  // Same reasoning for the auto-resume engine's in-memory timers (Phase 8
  // review #7): `fxAutoResumeTimers` entries are `.unref()`'d so they never
  // block a clean exit on their own, but stopping them explicitly here keeps
  // shutdown from racing a timer that fires mid-teardown (spawning a new fx
  // run against a process that's already tearing everything else down). Does
  // not touch any persisted `fxRecovery` row — `rearmFxAutoResumes()` re-arms
  // them from the DB on the next boot.
  stopFxAutoResumeTimers();
  // Harness-stack all-exhausted retry timers likewise (`freezeLaunches` above
  // already stopped them; this keeps the teardown explicit). The persisted
  // schedules stay; the next boot re-arms them.
  stopAllAutoRetryTimers();
  // Retention: abort a running pass between chunks and clear its timers; stop
  // the lag sampler. Trimmed rows stay trimmed, the next boot resumes.
  stopRetentionTimers();
  stopLagMonitor();
  // Release the sleep assertion now; the helper self-terminates too, but this
  // is the prompt path (a handoff's next core arms its own).
  stopKeepAwake();
  // A real stop (`agetor daemon stop`, the CLI daemon's idle exit) also stops the
  // OpenCode servers nothing is using; a hand-over to the app does not. Before
  // the driver is stopped: its turns and probe results say what is in use.
  if (opts.realStop) {
    try {
      stopIdleOpencodeServersOnRealStop();
    } catch (err) {
      daemonLog(`stopping idle OpenCode servers failed: ${String(err)}`);
    }
  }
  // OpenCode: the turns detach and the hub streams close inside `endAgentsOnShutdown` below (the servers and their turns live
  // on in their own processes for the next core; a handoff is not a quit).
  // The agents. A stop keeps them by default: only the connections to the agent hosts close, every agent goes on in its host,
  // and what an earlier version left in terminal sessions is kept for the next core to follow (§7.5). `agetor daemon stop
  // --stop-tasks` also stops the tasks: every task is stopped, `stop` goes to every host of this data folder (2 s) and the old
  // sessions are ended (verified, never by name). The sessions are closed after, so the stop still has its connections.
  const endingTasks = endAgentsOnShutdown(opts.stopTasks === true);
  // Voice dictation: model downloads stop (their `.partial` files stay), then the helper closes. Awaited with the agents' choice
  // above, inside the same bound, before the process exits.
  const closingDictation = closeDictation().catch(() => undefined);
  stopAllTests();
  const closingBrowser = Promise.all([stopBrowser(), stopDevices(), closeConnections()]);
  // Remove the creds file only when it is still ours: the pid check also
  // covers a successor (the app taking over) that already rewrote it.
  if (ownsCreds && readCoreCreds(dataDir)?.pid === process.pid) {
    try {
      removeCoreCreds(dataDir);
    } catch {
      /* best-effort */
    }
  }
  // Last: drain core.log and close the db worker before the exit, bounded so a
  // stuck worker can never hold the shutdown. `process.exit` is the only way out.
  // The freeze's backlog writes land first (bounded too).
  void Promise.race([
    Promise.all([freezing, endingTasks, closingDictation, closingBrowser]),
    Bun.sleep(opts.stopTasks === true ? SHUTDOWN_STOP_TASKS_WAIT_MS : SHUTDOWN_FREEZE_WAIT_MS),
  ])
    .then(() => extSettled)
    .then(() => drainAfterLateStop(() => upgradeToStopTasks))
    .finally(() => process.exit(code));
}

/**
 * The tail of a shutdown: wait for the "stop the tasks" a later request added, then drain. One that arrives during the
 * drain is waited for too (`drainQuitCore`), so the exit does not cut it off (S46).
 */
export function drainAfterLateStop(upgrade: () => Promise<void> | null, waitMs = SHUTDOWN_STOP_TASKS_WAIT_MS, drain: QuitDrainDeps = {}): Promise<void> {
  const lateStop = async (): Promise<void> => {
    const stopping = upgrade();
    if (!stopping) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    });
    await Promise.race([stopping, bound]).finally(() => clearTimeout(timer));
  };
  return lateStop().then(() => drainQuitCore(lateStop, drain));
}

export async function runDaemon(): Promise<void> {
  // First thing in the process body (importing this module from the CLI must
  // not tee the console or open a log): console output from here on lands in
  // <dataDir>/logs/core.log. The tokens are registered so no line carries them.
  installCoreLog();
  registerLogSecret(API_TOKEN);
  registerLogSecret(CLI_TOKEN);
  // Worker-mode Task results carry the same badge counts the main-thread
  // connection computes (lazy: these registries live in other modules).
  setTaskDecorations({
    countPendingForTask: (taskId) => countPendingForTask(taskId),
    countTerminals: (taskId) => countTerminals(taskId),
    pendingCountsByTask: () => pendingCountsByTask(),
    terminalCountsByTask: () => terminalCountsByTask(),
  });
  process.env.AGETOR_HEADLESS = "1";
  const mode = launchedBy();
  const isLoginItem = mode === "login-item";
  const idleTimeoutMs = resolveIdleTimeoutMs();
  daemonLog(
    `cli-daemon starting — pid ${process.pid}, version ${pkg.version}, launchedBy=${mode}, idle=${idleTimeoutMs > 0 ? idleTimeoutMs : "off"}`,
  );
  // Signal handlers go in first, not after the bind: the login-item supervisor
  // SIGTERMs its core child whenever launchd stops the job, which can land
  // mid-boot. `shutdown()` only removes creds this process wrote.
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Validate AGETOR_API_HOST before any boot work. An unusable value would
  // otherwise only surface at bind time, where Bun reports it as "Is port N in
  // use?" and the catch below would treat it as a port conflict. Logged to
  // stderr as well as daemon.log so a foreground run (e.g. a container's
  // entrypoint) shows it too.
  const apiHost = resolveApiHost();
  if (!apiHost.ok) {
    daemonLog(`refusing to start: ${apiHost.error}`);
    console.error(`[agetor] refusing to start: ${apiHost.error}`);
    process.exit(1);
  }

  // Same PATH hydration + orphan reconciliation the app does at boot, so the
  // daemon can find claude/codex and doesn't leave stale "running" cards.
  // Same order as index.ts's desktop boot path (boot-gate.ts): bind, then
  // restore, then `markBootReady()`. Routes wait on the ready signal, so the
  // API never serves `/tasks`/`/runs` while a `status='running'` row from a
  // previous process is still being reattached or flipped to `orphaned`
  // underneath it (boot reconciliation, step 5 in
  // docs/architecture/task-lifecycle.md). A restore throw is logged and ends
  // the process with exit 1 — no swallow.
  await rehydratePath();
  // Event-loop lag monitor (docs/plans/non-blocking-session-restore.md, decision
  // C): one `.unref()`'d sampler that names whatever held the single main thread
  // for >= 1 s (a labelled `beginLagLabel` span, else a bare "no label" warning).
  // `sampleMs: 100`, not the 500 ms default: lag is measured as actual - expected
  // fire time, so a block that starts mid-interval is under-measured by up to
  // `sampleMs`; at 100 ms a 1.1 s block reliably crosses the 1 s stall bar.
  // Started BEFORE the boot restore below (not after the API is up) so the
  // `boot reattach` / `reattach session` / watcher-seed labels it exists to
  // attribute are actually sampled. Unref'd, so an early boot failure can never
  // be held open by it; every shutdown path calls `stopLagMonitor()`.
  startLagMonitor({ sampleMs: 100 });

  // Bind BEFORE the boot restore (boot-gate.ts): the bind is the ownership
  // claim. A core that loses the port exits before it reattaches a session or
  // touches a run the owner is driving (at login the app and this core can
  // race for the port).
  const { ready: bootReady, markReady: markBootReady } = bootReadySignal();

  // Headless OS notifications (docs/plans/always-on-host.md §3.7): the core
  // posts the same one-per-task notifications the app's webview does, since
  // no webview is around to decide. Installed only after the bind (a core
  // that loses the port must not post), so the server gets a forwarding sink
  // that drops anything sent before then.
  // Passed to the server only when headless notifications are on AND a notifier
  // helper resolves, so a core that never posts keeps answering
  // `POST /notifications` with 501 — the CLI's `logs --notify` then falls back
  // to the installed app's helper instead of reading a silent drop as delivered.
  let notificationSink: HeadlessNotificationSink | null = null;
  const notifications = shouldPostHeadlessNotifications()
    ? {
        post: (n: Parameters<HeadlessNotificationSink["post"]>[0]) => notificationSink?.post(n),
        remove: (r: Parameters<HeadlessNotificationSink["remove"]>[0]) => notificationSink?.remove(r),
      }
    : undefined;

  let server: ReturnType<typeof startApiServer>;
  try {
    // No native deps → native routes return 501.
    const start = () => startApiServer({
      hostname: apiHost.host,
      notifications,
      // `POST /daemon/shutdown`: "stop" exits 0 (for a login-item core, its
      // supervisor then stays stopped until the next login); "handoff" is the
      // app taking the port, which a login-item core answers with
      // CORE_EXIT_PARK so its supervisor parks and boots it again once the
      // app quits. A CLI daemon exits 0 either way, as before.
      // Every route but the ownership probes (and /daemon/shutdown, so the app
      // can take the port from a core that is still booting) waits for the
      // boot restore below.
      ready: bootReady,
      onShutdownRequest: (request, shutdownOpts) => {
        const reason = `shutdown request (${request})`;
        if (request !== "handoff") return shutdown(reason, 0, { realStop: true, stopTasks: shutdownOpts?.stopTasks === true });
        void handOffPort(reason, isLoginItem ? CORE_EXIT_PARK : 0);
      },
    });
    // Windows can bind a port another core already holds (`startOnFreePort`).
    server = IS_WINDOWS ? await startOnFreePort(getApiPort(), start) : start();
  } catch (e) {
    // Port busy. If a live core already owns it (the app launched, or another
    // daemon won a startup race), exit quietly — the CLI re-discovers the
    // winner via the creds file. Nothing was restored yet, so a losing core
    // never touched the winner's runs. A login-item core exits CORE_EXIT_PARK
    // either way: with a live owner its supervisor parks; with no readable
    // owner (the app between its bind and its creds write, or a foreign
    // process) the supervisor waits and retries with backoff instead of
    // counting a crash. Otherwise it's a real conflict.
    const creds = readCoreCreds(dataDir);
    if (creds && (await probeLiveCore(creds))) {
      daemonLog("port already owned by a live core — exiting quietly");
      process.exit(isLoginItem ? CORE_EXIT_PARK : 0);
    }
    daemonLog(
      `failed to bind API on ${formatHostForUrl(apiHost.host)}:${getApiPort()}: ${(e as Error)?.message ?? String(e)}`,
    );
    process.exit(isLoginItem ? CORE_EXIT_PARK : 1);
  }

  writeCoreCreds(
    {
      // `server.port` is typed `number | undefined`, but a bound server always
      // has a numeric port.
      port: server.port!,
      // The CLI-scoped token, never the master (D3): this file is readable by
      // anything running as the user, an agent included, so it carries only the
      // credential the CLI routes need. The master stays in memory (the app's
      // webview gets it by other means; a headless core has none).
      token: CLI_TOKEN,
      pid: process.pid,
      kind: "cli-daemon",
      version: pkg.version,
      startedAt: Date.now(),
      // C15: `kind` stays "cli-daemon" so older CLIs and apps still hand off
      // from it; the extra field tells newer ones it's the background core.
      ...(isLoginItem ? { launchedBy: "login-item" as const } : {}),
    },
    dataDir,
  );
  ownsCreds = true;

  // The notification policy goes in first of all that follows (§3.3): the boot replay of the agent hosts settles runs and
  // raises "done", "needs input" and "limit" events, and a policy installed after it would never see them. Installed only
  // after the bind (a core that loses the port must not post), and before the database is ready: it reads task rows
  // only when an event arrives, and a row it cannot read posts nothing.
  let headlessPolicy: ReturnType<typeof installHeadlessNotifications>["policy"] | undefined;
  if (notifications) {
    try {
      const installed = installHeadlessNotifications();
      notificationSink = installed.sink;
      headlessPolicy = installed.policy;
    } catch (err) {
      daemonLog(`headless notifications unavailable: ${(err as Error)?.message ?? String(err)}`);
    }
  }

  // The db worker opens the database and runs migrations while the rest of
  // boot proceeds; the gate stays shut until it is ready. /health and /info
  // answer meanwhile. A failure is logged and retried, never skipped.
  const dbBoot = awaitDbReady({ isStopped: () => shuttingDown });
  const codexWarm = warmWindowsCodexBin();

  // A restore that throws must not leave a bound server whose routes wait on a
  // ready signal that never comes.
  try {
    // Boot starts nothing in a terminal multiplexer (C6): the sessions an earlier version left are followed from the process
    // table and their files (`legacy-tmux/`).
    //
    // The disclaim switch is decided first (docs/plans/master-token-agent-read.md
    // P4/P5, D6): headless has no dialog, so the switch is always on and a stored
    // "off" (which an agent could have written to the SQLite file) is ignored
    // with one log line. It has to be settled before any agent host starts.
    await initDisclaimSwitch("headless", {
      readPref: () => preferences.get(DISCLAIM_PREF_KEY),
      writePref: (v) => preferences.set(DISCLAIM_PREF_KEY, v),
      log: daemonLog,
    });
    // Same ordering as index.ts's desktop boot path: wire the pipeline runner
    // to the global lifecycle stream before reconcileOrphans() so a step
    // task's boot-time orphan→ready transition reaches it too.
    initPipelineRunner();
    // Adopt the OpenCode servers a previous core left running before the
    // reconcile reattaches `server=agetor` runs to them (index.ts has the same step).
    await adoptOpencodeServers();
    // Before the first reconcile query, and so before the gate opens.
    if (!(await dbBoot)) return;
    await codexWarm;
    // An edit of a server the last core left halfway is finished beside the boot: a reconcile that starts Claude waits for it
    // in the launch hold, and the gate does not.
    void claudeExtRecoverAtBoot();
    await preloadPipelineParents();
    await reconcileOrphans();
    // M16: same ordering as index.ts's desktop boot path — reconcile every
    // pipeline parent left mid-flight by a prior crash/restart right after
    // reconcileOrphans() resolves every step task's own orphan→ready
    // transition. `daemonLog`, not `console.log` — see the rearm comment below.
    const reconciledPipelineRunCount = await reconcilePipelineRuns();
    if (reconciledPipelineRunCount > 0) {
      daemonLog(`reconciled ${reconciledPipelineRunCount} pipeline run(s)`);
    }
    // Re-arm in-memory auto-resume timers for every fx task still carrying a
    // pending schedule — same rationale as index.ts's desktop boot path (see
    // its comment): an in-memory `setTimeout` handle never survives a process
    // restart. `daemonLog`, not `console.log` — this process has no console a
    // user can see.
    const rearmedFxAutoResumeCount = await rearmFxAutoResumes();
    if (rearmedFxAutoResumeCount > 0) {
      daemonLog(`re-armed ${rearmedFxAutoResumeCount} fx auto-resume(s)`);
    }
    // Harness-stack failover boot reconcile — same as index.ts's desktop path:
    // cooldowns and retry timers now, interrupted swaps after the gate opens.
    await reconcileHarnessFailover({ includeSwaps: false });
  } catch (err) {
    daemonLog(`boot restore failed: ${(err as Error)?.stack ?? String(err)}`);
    shutdown("boot restore failed", 1);
    return;
  }
  // Same boot-sweep + periodic-refresh pair as index.ts's desktop boot path
  // (see its comment for the full rationale) — the daemon needs the same
  // model-discovery freshness the app gets, and `startPeriodicDiscovery`'s
  // timer is `.unref()`'d internally, satisfying this file's rule that a
  // background timer must never be what keeps the daemon alive past its own
  // idle-shutdown path.
  void refreshAllModels();
  startPeriodicDiscovery();

  // Per-harness usage poller (docs/plans/harness-usage-tracker.md §7): mirrors
  // index.ts's wiring so the headless daemon also keeps quota snapshots fresh.
  // Both timers are `.unref()`'d — usage polling stops the moment the daemon
  // idle-shuts, by design, since there's no attached UI left to update.
  const usagePostBootTimer = setTimeout(() => {
    pollAllUsage().catch((err) => {
      daemonLog(`usage poll (post-boot) failed: ${(err as Error)?.message ?? String(err)}`);
    });
  }, 20_000);
  usagePostBootTimer.unref();
  const usageIntervalTimer = setInterval(() => {
    pollAllUsage().catch((err) => {
      daemonLog(`usage poll sweep failed: ${(err as Error)?.message ?? String(err)}`);
    });
  }, USAGE_POLL_SWEEP_MS);
  usageIntervalTimer.unref();



  // Keep the computer awake while this core has agent work (Settings →
  // General → Power; src/bun/keep-awake.ts). A headless core — the login-item
  // background host above all — can run for days, so it holds the assertion
  // only while a run or launch is live, never merely because the core exists.
  // The preference is read each boot; `PUT /preferences/keepAwake` re-applies
  // a change without one. A failed read keeps the default (on). Set up before
  // the gate opens, so the preference route always finds a live controller.
  let keepAwakePref: string | null = null;
  try {
    keepAwakePref = await preferences.get(KEEP_AWAKE_PREF);
  } catch (err) {
    daemonLog(`couldn't read ${KEEP_AWAKE_PREF}, using the default: ${String(err)}`);
  }
  initKeepAwake({
    role: "headless",
    pref: keepAwakePref,
    isActive: () => keepAwakeWorkActive(),
    subscribe: (onChange) => {
      const offGlobal = subscribeGlobal(() => onChange());
      const offActivity = subscribeKeepAwakeActivity(() => onChange());
      return () => {
        offGlobal();
        offActivity();
      };
    },
    log: daemonLog,
  });

  // The boot restore is done: let the routes through.
  markBootReady();
  void endLeftDevices().catch((e: Error) => daemonLog(`a simulator was left running: ${e.message}`));
  // Every run of the last session is known by now, so the lines of the projects can move (crew/queue.ts).
  void initCrewQueue().catch((err) => daemonLog(`could not pick up the project queues: ${err instanceof Error ? err.message : String(err)}`));
  // Their orchestrators hear what happened meanwhile, and their open questions are back on screen (crew/news.ts, crew/asks.ts).
  void showOpenAsks().then(initCrewNews).catch((err) => daemonLog(`could not pick up the project orchestrators: ${err instanceof Error ? err.message : String(err)}`));
  // Their tasks follow their pull requests from now on (crew/follow.ts).
  initCrewFollow();
  // A usage limit the boot replay of an agent host's log found: its account switch runs now, not before the routes opened.
  releaseBootLimitSettlements();

  // Task-list push: one throttled `tasks-changed` event per task revision or
  // decoration change on the global SSE stream (task-change-push.ts).
  startTasksChangedPush();

  // Complete (or visibly block) harness-stack swaps a restart interrupted.
  // After the gate: a completion mirrors config and copies a transcript,
  // which must not hold every route. Each task is claimed first, so a Run or
  // message cannot race it (docs/architecture/harness-stacks.md).
  void reconcilePendingHarnessSwaps().catch((err) => {
    daemonLog(`harness swap reconcile failed: ${(err as Error)?.message ?? String(err)}`);
  });

  // OpenCode server wake + idle sweep, once the reattached turns are registered.
  startOpencodeServerDriver();

  // The desktop process resumes a crashed Claude import from its launch scan.
  // This process never runs that scan, so resume here too — otherwise a task
  // left `importing` stays unable to Send. Scheduled only after the API binds:
  // a process that fails to bind and exits after probing the live core must
  // not start backfill. Deferred so it does not block the listener coming up;
  // unref'd so a quiet daemon can still idle-shut. The next boot continues
  // from the stored offset.
  const importResumeTimer = setTimeout(() => {
    resumeIncompleteImports().catch((err) => {
      daemonLog(`claude session import resume failed: ${(err as Error)?.message ?? String(err)}`);
    });
  }, 0);
  importResumeTimer.unref();

  // Same for an OpenCode import left `importing` by a crash.
  const opencodeImportResumeTimer = setTimeout(() => {
    resumeIncompleteOpencodeImports().catch((err) => {
      daemonLog(`opencode session import resume failed: ${(err as Error)?.message ?? String(err)}`);
    });
  }, 0);
  opencodeImportResumeTimer.unref();

  // D-14: turn on built-in harnesses whose CLI is installed. Once, after the
  // API binds; `GET /harnesses` repeats it as CLIs appear later. Never blocks
  // boot, and a failed probe only skips this pass.
  setTimeout(() => {
    checkAllHarnesses()
      .then((statuses) => applyHarnessAutoEnable(statuses))
      .catch((err) => {
        daemonLog(`harness auto-enable failed: ${(err as Error)?.message ?? String(err)}`);
      });
  }, 0).unref();

  // Archived-history retention: first pass ~90 s after boot (after the API is
  // up and restore/seed work has settled), then every 24 h; each fire reads the
  // preference fresh. Also re-armed on demand by `PUT /preferences/...`.
  scheduleRetention();
  // Trim the preview-twin cache to its cap (fire-and-forget; never blocks boot).
  requestPreviewTwinSweep(dataDir);

  // A non-loopback bind's warning is printed once by startApiServer, to
  // stderr — which `spawnDaemon` points at this same daemon.log.
  daemonLog(`cli-daemon listening on http://${formatHostForUrl(apiHost.host)}:${server.port}`);

  // The Companion gateway follows the port owner. A login-item core is the "background" core; the CLI daemon is "headless". Neither pairs:
  // the key helper's window needs a screen, so only the app's core opens one.
  void startRemoteGateway({ mode: isLoginItem ? "background" : "headless", ...(headlessPolicy ? { notificationPolicy: headlessPolicy } : {}) })
    .then((g) => {
      remoteGateway = g;
      if (shuttingDown) void g.stop();
    })
    .catch((err) => daemonLog(`remote gateway failed to start: ${(err as Error)?.message ?? String(err)}`));

  // Idle-shutdown loop: exit once nothing is running AND no client is attached
  // for longer than the timeout. The interval is unref'd so it never keeps the
  // process alive on its own — the listening server does that.
  if (idleTimeoutMs > 0) {
    let idleSince: number | null = null;
    // Single-flight: a check whose database reads are still in flight when
    // the next tick fires is not doubled up.
    let checking = false;
    const check = async (): Promise<void> => {
      if (await hasRunningWork() || attachedClientCount() > 0) {
        idleSince = null;
        return;
      }
      if (idleSince == null) idleSince = Date.now();
      else if (Date.now() - idleSince >= idleTimeoutMs) shutdown("idle timeout", 0, { realStop: true });
    };
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void check()
        .catch((err: unknown) => daemonLog(`idle check failed: ${String(err)}`))
        .finally(() => {
          checking = false;
        });
    }, IDLE_CHECK_MS);
    timer.unref();
  }
}

// `bun src/bun/headless.ts` runs the daemon directly (dev); importing this
// module from the CLI bundle does not.
if (import.meta.main) void runDaemon();
