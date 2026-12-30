// MUST stay the first import: it sets the channel's default AGETOR_DATA_DIR /
// API port as a side effect, and ESM evaluates imports in order — anything below
// that reaches db-path.ts (which resolves the data dir on import, and from it the
// database file the worker opens) would otherwise use the wrong data dir
// (docs/plans/always-on-host.md §3.6).
import "./channel-defaults.ts";
// Second, right after the data dir is settled: copies every console line of
// the desktop core to `<dataDir>/logs/core.log` (the packaged app's
// stdout/stderr go to /dev/null), so module-load logging is captured too.
import "./core-log-boot.ts";
import { writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import Electrobun, { ApplicationMenu, BrowserWindow, Screen, Tray, Updater, Utils } from "electrobun/bun";
import { reapLiveFxProcs } from "./fx-acp.ts";
import { rehydratePath } from "./login-path.ts";
import { IS_MAC, IS_WINDOWS } from "./platform.ts";
import {
  applyWindowsWindowChrome,
  enableWindowsDpiAwareness,
  resetWindowsMaximizeState,
  resolveWindowsAppIconPath,
  scaleWindowsDefaultFrame,
  setWebviewBackground,
  toggleWindowsMaximize,
  windowsSystemPrefersDark,
  windowsThemeIsDark,
} from "./windows-desktop.ts";
import { answerShowRequests, claimInstance, instanceName, openInstanceChannel } from "./windows-instance.ts";
import { repairShortcutIcons } from "./windows-shortcuts.ts";
import { warmWindowsCodexBin } from "./windows-codex.ts";
import { revealPath } from "./reveal-path.ts";
import { stopBrowser } from "./browser/browsers.ts";
import { closeConnections } from "./connections/client.ts";
import { endLeftDevices, stopDevices } from "./devices/devices.ts";
import { stopAllTests } from "./browser/test-run.ts";
import { startApiServer, closeDictation, API_PORT, API_TOKEN, type ApiNative } from "./server.ts";
import { CLI_TOKEN, DEFAULT_API_HOST, resolveApiHost } from "./api-config.ts";
import { installCoreLog, registerLogSecret } from "./core-log.ts";
import { onRevChanged, runs, preferences, setTaskDecorations } from "./db-async.ts";
import { awaitDbReady, createQuitSequencer, runQuitSequence } from "./boot-db.ts";
import { countPendingForTask, pendingCountsByTask, preloadPipelineParents } from "./interactions.ts";
import { countTerminals, terminalCountsByTask } from "./terminals.ts";
import { pidFilePath, dataDir } from "./db-path.ts";
import { createRunningTasksSnapshot, quitRunningTasks } from "./running-tasks-snapshot.ts";
import {
  freezeLaunches,
  keepAwakeWorkActive,
  startOpencodeServerDriver,
  stopOpencodeServersOnQuit,
  stopOpencodeServerDriver,
  launchesInFlight,
  liveRunTaskIds,
  reconcileHarnessFailover,
  reconcileOrphans,
  reconcilePendingHarnessSwaps,
  releaseBootLimitSettlements,
  rearmFxAutoResumes,
  sweepArchivedTeardowns,
  stopFxAutoResumeTimers,
  subscribeGlobal,
  subscribeKeepAwakeActivity,
  waitForLaunchesToSettle,
} from "./orchestrator.ts";
import { HANDOFF_LAUNCH_SETTLE_MS } from "./daemon-mode.ts";
import { stopAllAutoRetryTimers } from "./harness-failover.ts";
import { disposeSdkSessions } from "./claude-sdk-driver.ts";
import { createQuitAgents, decideWhileQuitting, drainQuitCore } from "./quit-tasks.ts";
import { QUIT_CLAUDE_EXT_MS, QUIT_DICTATION_MS, QUIT_FREEZE_WAIT_MS, QUIT_GATEWAY_STOP_MS } from "./quit-budget.ts";
import { claudeExtRecoverAtBoot, claudeExtSettled } from "./claude-ext/index.ts";
import { defaultUpdateBackgroundDeps, resumeBackgroundAfterUpdate } from "./update-background.ts";
import { createQuitLaunchGate, decideBeforeQuit } from "./quit-launch-gate.ts";
import { adoptOpencodeServers } from "./opencode-server.ts";
import { startClaudeSessionLaunchScan } from "./claude-session-launch.ts";
import { resumeIncompleteOpencodeImports } from "./opencode-session-import.ts";
import { checkAllHarnesses } from "./agent-status.ts";
import { applyHarnessAutoEnable } from "./harness-auto-enable.ts";
import { showOpenAsks } from "./crew/asks.ts";
import { initCrewFollow } from "./crew/follow.ts";
import { initCrewNews } from "./crew/news.ts";
import { initCrewQueue } from "./crew/queue.ts";
import { initPipelineRunner, reconcilePipelineRuns } from "./pipeline-runner.ts";
import { beginLagLabel, startLagMonitor, stopLagMonitor } from "./event-loop-lag.ts";
import { scheduleRetention, stopRetentionTimers } from "./retention.ts";
import { requestPreviewTwinSweep } from "./preview-twins.ts";
import { DISCLAIM_PREF_KEY } from "./disclaim.ts";
import { initDisclaimSwitch } from "./disclaim-switch.ts";
import { coreSpawn } from "./core-spawn.ts";
import { initKeepAwake, stopKeepAwake } from "./keep-awake.ts";
import { KEEP_AWAKE_PREF, parseKeepAwakePreference } from "../shared/keep-awake.ts";
import { USAGE_POLL_SWEEP_MS, FONT_SIZE_DEFAULT, FONT_SIZE_BASE_PX, type QuitTasksChoice } from "../shared/types.ts";
import { pollAllUsage } from "./usage/poller.ts";
import { resolveThemePreference, resolveFontSizePreference, buildWindowHash } from "./window-url.ts";
import {
  armForceQuit,
  broadcastAppEvent,
  consumeForceQuit,
  consumeQuitCompletely,
  consumeQuitStopTasks,
  hasAppEventListeners,
  requestQuitCompletely,
} from "./quit-guard.ts";
import { liveSupervisor, requestSupervisorStop } from "./login-daemon-state.ts";
import { acquireApiPort, startOnFreePort } from "./app-takeover.ts";
import { bootReadySignal } from "./boot-gate.ts";
import { startTasksChangedPush } from "./task-change-push.ts";
import { runPairPhone, runRemoteAccessBox } from "./remote-access-box.ts";
import { startRemoteGateway, type RemoteGateway } from "./remote/gateway.ts";
import {
  getBackgroundStatus,
  turnOnBackground,
  startBackgroundNow,
  openLoginItems,
  getRemoteAccess,
  setRemoteAccessOff,
  setRemoteAccessOnFromNativeBox,
} from "./background.ts";
import { refreshAllModels, startPeriodicDiscovery } from "./model-discovery.ts";
import { startUpdaterLoop, applyUpdate, checkForUpdate, getUpdateSnapshot } from "./updater.ts";
import { getMainWindow, setMainWindow } from "./window.ts";
import { DEFAULT_FRAME, makeWindowLifecycle, type Frame } from "./window-lifecycle.ts";
import { focusWindow } from "./window-focus.ts";
import { repairFrame } from "./screen-frame.ts";
import {
  writeCoreCreds,
  removeCoreCreds,
  readCoreCreds,
  probeLiveCore,
  waitForPortFree,
  isPidAlive,
  portAcceptsConnections,
} from "./core-creds.ts";
import { resolveNotifierApp } from "./notifier.ts";
import { APP_URL_SCHEME, parseTaskDeepLink } from "./deep-link.ts";
import { createTaskNotifier } from "./task-notifier.ts";
import { installNotificationRemovalHooks } from "./notification-hooks.ts";
import { fetchTaskRows } from "./headless-notifications.ts";
import { installNotificationPolicy, registerDeviceNotificationHook } from "./notification-policy.ts";
import { clearWebviewPresence, setAppAttached, setNativeWindowFocus } from "./presence.ts";
import { setPendingMenuAction, setPendingOpenTask } from "./pending-open.ts";
import { buildAppMenu, buildTrayMenu, deliverMenuAction, menuActionFromClick } from "./app-menu.ts";
import pkg from "../../package.json" with { type: "json" };

// First statement of the module body (static imports have run, so the channel
// default data dir is set): console output from here on is teed to
// <dataDir>/logs/core.log. Both tokens are registered so no line carries them.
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

// Windows starts a second process when the app is opened again (macOS brings the running one forward). That process asks the
// running app to show its window and leaves, before it writes a file or opens the port or the database.
const instanceChannel = openInstanceChannel(instanceName(dataDir));
if (instanceChannel) {
  const claim = await claimInstance(instanceChannel);
  if (claim !== "first") {
    console.log(
      claim === "shown"
        ? "[agetor] Agetor is already running: its window is in front now"
        : "[agetor] Agetor is already running but did not answer; quit it from the tray icon and open it again",
    );
    process.exit(claim === "shown" ? 0 : 1);
  }
}
/** Set once the window exists; a quit stops it, so a launch from then on waits for this process to end and starts the app. */
let stopAnsweringLaunches: () => void = () => {};

/** Drop a pid file in the data dir so out-of-process tools (notably
 *  `bun run wipe:dev`) can tell whether an agetor instance is using this
 *  data dir, independent of which API port we ended up on. Stale pid
 *  files left behind by crashes are harmless — readers verify the pid is
 *  alive with `kill(pid, 0)` before trusting the file. Best-effort; a
 *  failed write doesn't block boot.
 *
 *  Single-instance enforcement at the application layer exists on Windows
 *  only (windows-instance.ts, above): macOS Launch Services already dedupes packaged-app launches by
 *  bundle identifier (see `electrobun.config.ts:app.identifier`), so a
 *  double-click in Finder/Spotlight/Dock can't spawn a second process. In
 *  dev mode, dev and prod use different default ports (4318 vs 4317), so
 *  the common stale-process case can't collide. If a port is still held
 *  by something else, the try/catch around `startApiServer()` below fails
 *  loudly with a useful `lsof` hint rather than silently fighting it. */
try {
  writeFileSync(pidFilePath, String(process.pid));
} catch {
  /* non-fatal */
}

/**
 * Install a native macOS menu bar with standard Edit-menu roles. Without this,
 * WKWebView never receives `selectAll:` / `cut:` / `copy:` / `paste:` /
 * `undo:` / `redo:` because the OS routes the shortcut to the (absent) menu
 * instead of to the responder chain. The menu only needs to exist for the
 * shortcuts to start working — items still surface in the menu bar so users
 * can discover them.
 */
function installNativeMenu() {
  // The menu template uses macOS roles and Cmd accelerators; WebView2/GTK do
  // not route shortcuts through it. The app-bar buttons and webview keyboard
  // handlers are the cross-platform surface, so only macOS installs it.
  if (!IS_MAC) return;
  ApplicationMenu.setApplicationMenu(buildAppMenu());
}

const VITE_PORT = 5173;
const VITE_URL = `http://localhost:${VITE_PORT}`;

async function getMainViewUrl(): Promise<string> {
  const channel = await Updater.localInfo.channel();
  if (channel === "dev") {
    try {
      await fetch(VITE_URL, { method: "HEAD" });
      console.log(`[agetor] HMR enabled: ${VITE_URL}`);
      return VITE_URL;
    } catch {
      console.log("[agetor] vite dev server not running — using bundled view");
    }
  }
  return "views://mainview/index.html";
}

// When agetor is launched as a packaged .app (Finder, Spotlight, Dock),
// launchd hands the process a minimal PATH that's missing every place users
// actually install dev CLIs (/opt/homebrew/bin, ~/.nvm/…, ~/.npm-global/bin,
// asdf shims, …). Source the user's login-shell PATH once at boot so
// `Bun.which("claude")` / "codex" can find what's there. Has to run
// before the API server starts handling /agents probes. Idempotent and safe
// in dev runs — the merge dedupes.
await rehydratePath();

// Boot order (boot-gate.ts): bind the API port first — taking it over from a
// live background/CLI core — then restore (`reconcileOrphans` and friends),
// then `markBootReady()`. Only the port owner may restore, and the API must not
// serve `/tasks`/`/runs` while a `status='running'` row from a previous process
// is still being reattached or flipped to `orphaned` underneath it (step 5
// of docs/architecture/task-lifecycle.md): routes wait on the ready signal, so a request that arrives mid-restore
// is answered once the restore is done. A failed restore ends the process
// loudly (see `failBoot`), never a swallow.
//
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

/**
 * Posts and removes task notifications. Each task owns at most one
 * Notification Center entry, posted through our bundled native helper
 * (AgetorNotifier.app, see notifier.ts) under a fixed per-task id, so a newer
 * event replaces the older one on top. Electrobun's own
 * `Utils.showNotification` has no click callback and no identifier control,
 * so it is only the fallback (see task-notifier.ts for when it is used).
 */
const taskNotifier = createTaskNotifier({
  plain: (n) =>
    Utils.showNotification({ title: n.title, body: n.body, subtitle: n.subtitle, silent: n.silent }),
});

// Best-effort: register the notifier helper bundle with LaunchServices at
// startup. We spawn the helper's inner Mach-O directly (not via `open`), which
// does not guarantee the bundle is in the LaunchServices database — and a
// notification CLICK needs LS to be able to relaunch the bundle by identity to
// deliver the response (which runs `open agetor://…`). Registering it here
// maximizes the chance the cold-relaunch-on-click path works. Fully non-fatal:
// posting notifications works regardless; only the click-relaunch depends on it
// (and that is a manual-QA item on a notarized build either way).
function registerNotifierBundle(): void {
  if (!IS_MAC) return;
  try {
    const app = resolveNotifierApp();
    if (!app) return;
    const lsregister =
      "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";
    if (!existsSync(lsregister)) return;
    // Fire-and-forget; lsregister is fast and idempotent.
    // coreSpawn: scrubbed env and, when the disclaim switch is on, the same
    // permission isolation as every other core-launched program (D13).
    coreSpawn([lsregister, "-f", app], { stdout: "ignore", stderr: "ignore" });
  } catch (err) {
    console.error("[agetor] failed to register notifier bundle with LaunchServices:", err);
  }
}
registerNotifierBundle();

/**
 * Windows: register `agetor://` under HKCU so a notification's protocol
 * activation (or a link in any app) launches this install's launcher. The
 * installer is Electrobun's signed self-extractor and does not write protocol
 * registrations, and HKCU is the per-user scope an unpackaged app can own
 * without elevation. Best-effort: a failed write only means a toast click
 * won't deep-link.
 */
function registerWindowsUrlScheme(): void {
  if (!IS_WINDOWS) return;
  try {
    const launcher = path.join(path.dirname(process.execPath), "launcher.exe");
    if (!existsSync(launcher)) return;
    const base = `HKCU\\Software\\Classes\\${APP_URL_SCHEME}`;
    const command = `"${launcher}" "%1"`;
    for (const argv of [
      ["reg.exe", "add", base, "/ve", "/d", "URL:Agetor protocol", "/f"],
      ["reg.exe", "add", `${base}\\shell\\open\\command`, "/ve", "/d", command, "/f"],
    ]) {
      coreSpawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    }
  } catch (err) {
    console.warn("[agetor] could not register the agetor:// URL scheme:", err);
  }
}
registerWindowsUrlScheme();
if (IS_WINDOWS) {
  enableWindowsDpiAwareness();
}

// Learn which tasks still have an entry from a previous run, so opening one
// removes it without spawning the helper for every other task.
void taskNotifier.seed();
// The ONE notification decision (docs/architecture/notifications.md, grill D5): the core decides every OS notification from the global
// event bus and the window's presence (native focus/blur below, plus the webview's `PUT /app/presence`), then tells its sinks. The OS
// sink is this notifier; the phone sink joins in the remote gateway. The webview keeps only its in-app toasts.
setAppAttached(true);
const notificationPolicy = installNotificationPolicy({ subscribe: subscribeGlobal, loadRows: fetchTaskRows });
notificationPolicy.registerSink({
  id: "os",
  deliver: (d) => taskNotifier.post(d.notification),
  remove: (r) => taskNotifier.remove(r),
});
// "Ana's iPhone was paired", revoke alerts: not about a task, so the notifier posts them under the device's own id
// (`remoteDeviceNotificationId`), with the plain path as its fallback.
registerDeviceNotificationHook((n) => taskNotifier.postDevice(n));
// Remove a task's entry once its reason goes away (answered from any client,
// or the task left `blocked`).
installNotificationRemovalHooks((r) => notificationPolicy.remove(r));

// Native-host capabilities the API server needs but that only exist inside
// Electrobun (file dialogs, OS notifications, open-in-Finder/browser, the
// self-updater, quit). The headless CLI daemon injects none of these — its
// routes 501 — but the packaged app wires them up here.
const native: ApiNative = {
  // Electrobun spreads `opts` over its defaults, so an explicit
  // `allowedFileTypes: undefined` would wipe its "*" default — only pass the
  // filter when a caller set one (`/bundle/pick-file` asks for "json").
  openFileDialog: ({ allowedFileTypes, ...opts }) =>
    Utils.openFileDialog(allowedFileTypes ? { ...opts, allowedFileTypes } : opts),
  openPath: (p) => Utils.openPath(p),
  // No Electrobun `Utils.revealPath` equivalent: reveal-path.ts runs the
  // platform's own command (Finder, Explorer, or the Linux file manager over
  // D-Bus). Fire-and-forget, same "best-effort boolean" contract as `openPath`.
  revealPath: (p) => revealPath(p),
  openExternal: (url) => Utils.openExternal(url),
  showNotification: (n) => taskNotifier.post(n),
  removeTaskNotification: (r) => taskNotifier.remove(r),
  focusWindow: () => focusMainWindow(),
  ...(IS_WINDOWS
    ? {
        toggleWindowZoom: () => {
          const win = getMainWindow();
          if (!win) return null;
          return {
            ok: true as const,
            maximized: toggleWindowsMaximize(win, () => Screen.getAllDisplays()),
          };
        },
      }
    : {}),
  quit: () => Utils.quit(),
  updates: {
    snapshot: () => getUpdateSnapshot(),
    check: () => checkForUpdate(),
    apply: () => applyUpdate(),
  },
};

// AGETOR_API_HOST is a headless-core setting (containers). The desktop app's
// only clients are its own webview and same-machine CLI/hooks, so it always
// binds 127.0.0.1 — say so rather than silently ignoring a set override.
const requestedApiHost = resolveApiHost();
if (!requestedApiHost.ok || requestedApiHost.host !== DEFAULT_API_HOST) {
  console.warn(
    `[agetor] AGETOR_API_HOST is ignored by the desktop app — it applies to the headless core only (agetor daemon). The app's API stays on ${DEFAULT_API_HOST}.`,
  );
}

// Bind BEFORE the boot restore (boot-gate.ts): the bind is what makes this
// process the owner — it hands the port off from a live background/CLI core —
// and only the owner may reattach sessions, orphan runs or drive pipelines.
// Until `markBootReady()` every route but the ownership probes waits.
const { ready: bootReady, markReady: markBootReady } = bootReadySignal();
let apiServer: ReturnType<typeof startApiServer>;
try {
  // Port busy? acquireApiPort asks a CLI daemon / login-item core to hand off
  // (retrying briefly while a daemon's creds file lands, C16); anything else — a
  // live app, or a foreign process (a stale agetor, or OTLP gRPC which also
  // defaults to 4317) — falls through to the loud message + exit so the user
  // sees the real problem rather than a wall of CORS errors in the renderer.
  apiServer = await acquireApiPort({
    start: () => {
      const start = () =>
        startApiServer({
          native,
          // Same post/remove pair `native` offers; the server prefers `native`
          // when both are given (headless cores get only this).
          notifications: { post: (n) => taskNotifier.post(n), remove: (r) => taskNotifier.remove(r) },
          // Requests wait for the boot restore below (markBootReady).
          ready: bootReady,
        });
      return IS_WINDOWS ? startOnFreePort(API_PORT, start) : start();
    },
    readCreds: () => readCoreCreds(dataDir),
    probe: probeLiveCore,
    fetch,
    waitForPortFree,
    sleep: (ms) => Bun.sleep(ms),
    now: () => Date.now(),
    isPidAlive,
    portListening: (port) => portAcceptsConnections(port),
    checkOwnerFirst: IS_WINDOWS,
    log: (m) => console.log(m),
  });
} catch (e) {
  const msg = (e as Error)?.message ?? String(e);
  console.error(`[agetor] failed to bind API on ${DEFAULT_API_HOST}:${API_PORT}: ${msg}`);
  console.error(
    IS_WINDOWS
      ? `[agetor] another process is holding that port. Run \`netstat -ano | findstr :${API_PORT}\` to identify it (the PID is the last column), then quit it and relaunch agetor.`
      : `[agetor] another process is holding that port. Run \`lsof -nP -iTCP:${API_PORT} -sTCP:LISTEN\` to identify it, then quit it and relaunch agetor.`,
  );
  process.exit(1);
}

// Publish the per-launch API port + token so the CLI (and a second app launch)
// can discover and authenticate to this core. `kind: "app"` tells a future
// daemon spawn that the richer surface owns the port.
writeCoreCreds(
  {
    port: apiServer.port!,
    // The CLI-scoped token, never the master (D3): this file is readable by
    // anything running as the user, an agent included. The master reaches only
    // the webview, via the preload and the window-URL hash below.
    token: CLI_TOKEN,
    pid: process.pid,
    kind: "app",
    version: pkg.version,
    startedAt: Date.now(),
  },
  dataDir,
);


/**
 * Launch-time question for a stored `disclaimSpawnedAgents = "false"`
 * (docs/plans/master-token-agent-read.md P5, D5): the SQLite file is writable
 * by any process running as the user, an agent included, so a stored "off" is
 * only a request. Returns true ONLY for "Keep it off"; the default button, the
 * cancel button and a dialog that can't be shown all mean "turn it back on"
 * (initDisclaimSwitch fails closed on a throw).
 *
 * `showMessageBox` is a synchronous FFI call that blocks the Bun thread until
 * the user answers — like `openFileDialog` — so it is bracketed with a lag
 * label to keep the expected stall from being reported as a core hang. It runs
 * before the first BrowserWindow and before any agent host starts; the API is
 * already bound but every route waits for the boot restore, so nothing is
 * served while it is open. If it ever fails to render that early, P5's
 * fallback is to ask right after window creation instead.
 */
async function confirmKeepOff(): Promise<boolean> {
  const end = beginLagLabel("native message box");
  try {
    const { response } = await Utils.showMessageBox({
      type: "warning",
      title: "Permission isolation is off",
      message:
        "Agents and Agetor's background programs would run with Agetor's macOS permissions, including the microphone if you allowed it.",
      detail:
        "It was turned off in Settings, or by something that edited Agetor's database. Keep it off only if you turned it off yourself.",
      buttons: ["Turn it back on", "Keep it off"],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  } finally {
    end();
  }
}

// Decide the disclaim switch BEFORE any agent host starts (P5): it stays ON
// while the question is open, and only an explicit "Keep it off" turns it off.
// Boot starts nothing in a terminal multiplexer (C6): the sessions an earlier version left are followed from the process
// table and their files (`legacy-tmux/`), so nothing here prepares a server for them.
// The db worker opens the database and runs migrations while the rest of boot
// proceeds; the gate stays shut until it is ready (awaited before
// reconcileOrphans below). /health and /info answer meanwhile. A failure is
// logged and retried with a capped backoff, never skipped.
const dbBoot = awaitDbReady();
const codexWarm = warmWindowsCodexBin();

/** A boot restore that throws must not leave a bound server whose routes wait
 *  forever on a ready signal that never comes. */
function failBoot(err: unknown): never {
  console.error("[agetor] boot restore failed:", err);
  removeCoreCreds(dataDir);
  process.exit(1);
}

try {
  await initDisclaimSwitch("app", {
    readPref: () => preferences.get(DISCLAIM_PREF_KEY),
    writePref: (v) => preferences.set(DISCLAIM_PREF_KEY, v),
    // The switch isolates macOS TCC identity; on Windows it is inert, so no
    // misleading macOS permission dialog is ever shown.
    confirmKeepOff: IS_MAC ? confirmKeepOff : undefined,
    log: (m) => console.log(m),
  });
  // Subscribe the pipeline runner to the global lifecycle stream BEFORE
  // reconcileOrphans() runs, so a step task's boot-time orphan→ready
  // transition (an ordinary `run-status` "orphaned" event, fired by
  // reconcileOrphans below) reaches the runner and flips its pipeline parent
  // back to ready/cancelled-with-retry instead of leaving it silently stuck
  // `running` forever (docs/plans/pipelines.md §3, T3).
  initPipelineRunner();
  // OpenCode 2.x servers a previous core left running (docs/plans/opencode-server-driver.md D6/D9):
  // adopted after the port bind (this process is the owner) and before the
  // reconcile, whose reattach of a `server=agetor` run needs the adopted server.
  await adoptOpencodeServers();
  await dbBoot;
  await codexWarm;
  // An edit of a server the last core left halfway (its entry taken out, not yet stored again) is finished beside the boot, now
  // that the accounts can be read: the reconcile below may start Claude, and a launch waits for it in the launch hold, so no
  // session starts without that server. The gate does not wait: it may start a `claude` command.
  void claudeExtRecoverAtBoot();
  // Keep this computer awake while the app is open (Settings → General →
  // Power; src/bun/keep-awake.ts). The preference read is best-effort: the
  // default is on, so a failed read must neither disable the feature nor fail
  // boot. Starting here — after the database is up, before the long restore
  // below — covers the whole window in which the user can run agents.
  let keepAwakePref: string | null = null;
  try {
    keepAwakePref = await preferences.get(KEEP_AWAKE_PREF);
  } catch (err) {
    console.warn("[agetor] could not read the keep-awake preference:", err);
  }
  // `isActive` matters in "while tasks are running" mode (and is ignored in
  // the default "while Agetor is open" mode, which holds unconditionally).
  initKeepAwake({
    role: "app",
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
    log: (m) => console.log(m),
  });
  // Before the gate opens: every live step's parent is known when its first card registers.
  await preloadPipelineParents();
  await reconcileOrphans();

  // M16: reconcile every pipeline parent whose `pipelineRun` was left mid-flight
  // by a prior process crash/restart — placed right after `reconcileOrphans`
  // (per its own doc, and pipeline-runner.ts's module doc) so every step
  // task's own boot-time orphan→ready transition has already fired and been
  // observed by the pipeline runner's global-event subscriber (wired up by
  // `initPipelineRunner()` above) before this does its own pass over parent
  // rows directly.
  const reconciledPipelineRunCount = await reconcilePipelineRuns();
  if (reconciledPipelineRunCount > 0) {
    console.log(`[agetor] reconciled ${reconciledPipelineRunCount} pipeline run(s)`);
  }

  // Re-arm in-memory auto-resume timers for every fx task still carrying a
  // pending schedule (docs/plans/fx-recovery-follow-ups.md §3 T2 item 9) — an
  // in-memory `setTimeout` handle never survives a process restart, so without
  // this a pause recorded in a prior process would sit forever with a
  // persisted `autoResume.at` nothing will ever fire. Awaited, and placed right
  // after `reconcileOrphans` so reattach/orphan resolution — which can itself
  // flip a run's status — settles first.
  const rearmedFxAutoResumeCount = await rearmFxAutoResumes();
  if (rearmedFxAutoResumeCount > 0) {
    console.log(`[agetor] re-armed ${rearmedFxAutoResumeCount} fx auto-resume(s)`);
  }

  // Harness-stack failover: prune expired cooldowns and re-arm all-exhausted
  // retries now; swaps interrupted by the restart are completed (or visibly
  // blocked) right after `markBootReady()` below
  // (docs/architecture/harness-stacks.md).
  await reconcileHarnessFailover({ includeSwaps: false });
} catch (err) {
  failBoot(err);
}

// Heal any archive/delete teardown (terminal shells, worktree
// detach) that was deferred to the in-memory teardown queue but never ran
// because agetor quit or crashed before the job fired. Fire-and-forget — it
// only enqueues jobs onto that queue, keyed to this instance's own task ids.
await sweepArchivedTeardowns();

// Per-harness usage poller (docs/plans/harness-usage-tracker.md §7): fetches
// quota/usage snapshots for every enabled harness on a background cadence, so
// the topbar meters stay fresh without the webview driving the fetches. A
// 20s post-boot delay (offset from the reaper's 30s so the two sweeps don't
// both fire in the same tick) lets boot settle first. Errors are swallowed —
// `pollAllUsage` already never throws, but the `.catch` matches the reaper's
// belt-and-suspenders shape.
setTimeout(() => {
  pollAllUsage().catch((err) => {
    console.error("[agetor] usage poll (post-boot) failed:", err);
  });
}, 20_000);
setInterval(() => {
  pollAllUsage().catch((err) => {
    console.error("[agetor] usage poll sweep failed", err);
  });
}, USAGE_POLL_SWEEP_MS);

installNativeMenu();

/** `Utils.showMessageBox` blocks the Bun thread (synchronous FFI) until the user
 *  answers, so every box is bracketed with the lag label — same as
 *  `confirmKeepOff`. */
async function showLabelledMessageBox(opts: Parameters<typeof Utils.showMessageBox>[0]) {
  const end = beginLagLabel("native message box");
  try {
    return await Utils.showMessageBox(opts);
  } finally {
    end();
  }
}

/** "Remote Access…" and "Pair a Phone…", in the Mac's menu bar and in the tray menu elsewhere. True when the action is one of them. */
function handleRemoteAction(action: string | undefined): boolean {
  if (action !== "remote-access" && action !== "pair-phone") return false;
  const deps = {
    showMessageBox: showLabelledMessageBox,
    background: {
      getBackgroundStatus,
      turnOnBackground,
      startBackgroundNow,
      getRemoteAccess,
      setRemoteAccessOff,
      setRemoteAccessOnFromNativeBox,
    },
    openLoginItems,
    log: (m: string) => console.warn(m),
  };
  if (action === "remote-access") void runRemoteAccessBox(deps);
  else void runPairPhone({ ...deps, startPairing: remoteGateway?.startPairing ? () => remoteGateway!.startPairing!() : undefined });
  return true;
}

Electrobun.events.on("application-menu-clicked", (e: { data?: { action?: string } }) => {
  const action = e?.data?.action;
  if (handleRemoteAction(action)) return;
  if (action === "quit-completely") {
    // before-quit reads this one-shot; with runs active it still asks first.
    requestQuitCompletely();
    Utils.quit();
  } else {
    // "Settings…" and the Go menu open something in the webview.
    const menuAction = menuActionFromClick(action);
    if (menuAction) {
      deliverMenuAction(menuAction, {
        hasListeners: hasAppEventListeners,
        broadcast: broadcastAppEvent,
        setPending: setPendingMenuAction,
        hasWindow: () => getMainWindow() !== null,
        focusWindow: () => {
          focusMainWindow();
        },
        createWindow: () => windowLifecycle.createMainWindow(),
      });
    }
  }
});

// Best-effort: probe the agent CLIs (and every enabled fx harness's own
// account-scoped catalog) for their model lists so the form can surface
// anything new the user installed — or logged into — without an app update.
// Runs in the background — we don't await it so a slow CLI never delays the
// API/window; the webview polls GET /agent-models/harnesses' `ready` flag
// until this sweep lands, which is what closes the boot race
// docs/plans/fx-model-catalog-refresh.md §2 reproduced (fx=0 for the first
// ~1s after boot). `startPeriodicDiscovery` re-runs the sweep every 15
// minutes (`.unref()`'d — never itself keeps the app alive) so catalog
// drift (new models, revoked account access) is eventually noticed even
// with no triggering event.
void refreshAllModels();
startPeriodicDiscovery();

// The boot restore above is done: let the routes through (boot-gate.ts).
markBootReady();
void endLeftDevices().catch((e: Error) => console.warn(`[agetor:devices] a simulator was left running: ${e.message}`));
// Every run of the last session is known by now, so the lines of the projects can move (crew/queue.ts).
void initCrewQueue().catch((err) => console.warn("[agetor] could not pick up the project queues:", err));
// Their orchestrators hear what happened meanwhile, and their open questions are back on screen (crew/news.ts, crew/asks.ts).
void showOpenAsks().then(initCrewNews).catch((err) => console.warn("[agetor] could not pick up the project orchestrators:", err));
// Their tasks follow their pull requests from now on (crew/follow.ts).
initCrewFollow();
// A usage limit the boot replay of an agent host's log found: its account switch runs now, not before the routes opened.
releaseBootLimitSettlements();

// The Companion gateway (docs/architecture/remote-gateway.md): composed once the routes are up, in whichever core owns the port. With the
// Companion compiled out this is a no-op that never touches the key helper. It stops in the quit sequence below.
let remoteGateway: RemoteGateway | null = null;
void startRemoteGateway({ mode: "app", notificationPolicy })
  .then((g) => {
    remoteGateway = g;
  })
  .catch((err) => {
    console.error("[agetor] remote gateway failed to start:", err);
  });

// The quit prompt's running tasks, kept fresh in memory: the `before-quit`
// hook below is synchronous and cannot await a database read. Re-read on task
// revision changes, at most every 250 ms.
const RUNNING_TASKS_SNAPSHOT_MIN_INTERVAL_MS = 250;
const runningTasksSnapshot = createRunningTasksSnapshot({
  read: () => runs.runningTasks(),
  onChange: (cb) => onRevChanged(() => cb()),
  minIntervalMs: RUNNING_TASKS_SNAPSHOT_MIN_INTERVAL_MS,
  log: (m) => console.warn(m),
});
runningTasksSnapshot.start();

// Task-list push: every task revision or decoration change becomes one throttled
// `tasks-changed` event on the global SSE stream (task-change-push.ts).
startTasksChangedPush();

// Complete (or visibly block) harness-stack swaps a restart interrupted. After
// the gate: a completion mirrors config and copies a transcript, which must not
// hold every route. Each task is claimed first, so a Run or message cannot race
// it (docs/architecture/harness-stacks.md).
void reconcilePendingHarnessSwaps().catch((err) => {
  console.error("[agetor] harness swap reconcile failed:", err);
});

// OpenCode server wake + idle sweep: after the reattached turns are registered.
startOpencodeServerDriver();

// C3 reconcile: the first fresh status read lets background.ts heal a login item
// whose registration drifted (e.g. an app moved or replaced). Fire-and-forget; a
// source run has no helper, which reads as `unavailable` and is not an error.
void getBackgroundStatus({ fresh: true }).catch((err) => {
  console.warn("[agetor] background status reconcile failed:", err);
});

// Archived-history retention: first pass ~90 s after boot (after the API is
// up and restore/seed work has settled), then every 24 h; each fire reads the
// preference fresh. Also re-armed on demand by `PUT /preferences/...`.
scheduleRetention();
// Trim the preview-twin cache to its cap (fire-and-forget; never blocks boot).
requestPreviewTwinSweep(dataDir);

// Claude sessions started outside Agetor (docs/plans/import-claude-code-sessions.md).
// Scheduled only now that this process owns the API port: during a handoff
// from a CLI daemon, `await probeLiveCore` above yields while the daemon may
// still be backfilling the same import, and a process that fails to bind
// exits. Deferred a tick so it never blocks the window coming up. The scan
// toasts when its preference is on (holding the notice until the webview
// connects); an import left in `importing` resumes either way. A thrown scan
// is logged inside startClaudeSessionLaunchScan.
setTimeout(() => {
  startClaudeSessionLaunchScan().catch((err) => {
    console.error("[agetor] claude session launch scan failed:", err);
  });
}, 0);

// An OpenCode import left `importing` by a crash resumes the same way.
setTimeout(() => {
  resumeIncompleteOpencodeImports().catch((err) => {
    console.error("[agetor] opencode session import resume failed:", err);
  });
}, 0);

// D-14: turn on built-in harnesses whose CLI is installed. Once, after the API
// binds (`GET /harnesses` repeats it as CLIs appear later). Fire-and-forget:
// a failed probe only skips this pass and never delays the window.
setTimeout(() => {
  checkAllHarnesses()
    .then((statuses) => applyHarnessAutoEnable(statuses))
    .catch((err) => {
      console.error("[agetor] harness auto-enable failed:", err);
    });
}, 0);

// Warn the user before quitting when runs are still active. Electrobun's
// `before-quit` event fires synchronously from Utils.quit() and reads
// `responseWasSet && response.allow === false` to veto — we can't await an
// async confirm here, so the flow is:
//   1. Block this quit (set allow:false) and broadcast a quit_request app
//      event over SSE.
//   2. The webview's QuitConfirmDialog shows the modal.
//   3. On confirm, the webview POSTs /app/force-quit which arms a one-shot
//      flag and re-issues Utils.quit(); this handler then sees the flag
//      via consumeForceQuit() and allows the quit through.
// Reattached runs (claude-code sessions kept alive across restart) count
// as running, so the user is still prompted if they try to quit while one
// is in flight.
//
// A quit about to be allowed still waits (bounded, `HANDOFF_LAUNCH_SETTLE_MS`)
// for agent launches this process is in the middle of — a claude session that
// hasn't taken its first prompt yet would otherwise die with the app, which
// breaks "they'll keep running in the background" (quit-launch-gate.ts).
// `freezeLaunches` stops taking work at the call; the follow-ups it moves to
// their backlog trays are database writes, which the quit sequence awaits
// before the database worker is closed.
let launchesFreezing: Promise<void> = Promise.resolve();
const freezeLaunchesForQuit = (): void => {
  const freezing = freezeLaunches().catch((err: unknown) => {
    console.warn("[agetor] freezing launches failed:", err);
  });
  launchesFreezing = Promise.all([launchesFreezing, freezing]).then(() => undefined);
};
const quitLaunchGate = createQuitLaunchGate({
  launchesInFlight,
  waitForLaunchesToSettle,
  freezeLaunches: freezeLaunchesForQuit,
  requeueQuit: ({ completely, tasks }) => {
    armForceQuit({ completely, tasks });
    Utils.quit();
  },
  timeoutMs: HANDOFF_LAUNCH_SETTLE_MS,
  log: (m) => console.log(m),
});
// The quit effects read the decision of the pass that starts the sequence, so
// the handler records it before its first `allowQuit` call.
let quitDecision: { completely: boolean; stopSupervisor: boolean; backgroundArmed: boolean; tasks: QuitTasksChoice } = {
  completely: false,
  stopSupervisor: false,
  backgroundArmed: false,
  tasks: "keep",
};
// True from the start of the quit sequence until it re-issues the quit: a `before-quit` in between asks nothing (S59).
let quitSequenceRunning = false;
const quitSequencer = createQuitSequencer({
  run: (wanted) => {
    quitSequenceRunning = true;
    stopAnsweringLaunches();
    // The sequence acts on the decision of the pass that started it; a later pass (a second Cmd+Q) does not change it, except
    // that a "Stop all" it asks for is never lost: the sequencer keeps the strongest tasks choice, and the agents' step
    // applies it in the effects or, when it comes later, from the drain (S46).
    const decision = { ...quitDecision };
    const agents = createQuitAgents(() => wanted.tasks());
    return runQuitSequence({
      // Every effect is synchronous today; the sequence awaits whatever one
      // returns, so an effect that becomes async (a db-async write) is awaited
      // here before the worker is closed.
      effects: async () => {
        // No edit of the Claude extensions manager starts from now on, and one under way gets to its end: beside the next three
        // steps, so it adds nothing to their sum (quit-budget.ts).
        const extSettled = claudeExtSettled(QUIT_CLAUDE_EXT_MS);
        // The follow-ups a freeze moved to the backlog land before the worker closes.
        // Bounded like headless's SHUTDOWN_FREEZE_WAIT_MS, so a wedged database
        // worker can't hold this past the sequence cap with the creds file still
        // on disk (removeCoreCreds below must always run).
        await Promise.race([launchesFreezing, Bun.sleep(QUIT_FREEZE_WAIT_MS)]);
        // Sessions end and the relay link closes before the process goes (a quit hands the mailbox to whoever serves the port next).
        await Promise.race([remoteGateway?.stop() ?? Promise.resolve(), Bun.sleep(QUIT_GATEWAY_STOP_MS)]).catch(() => undefined);
        // Voice dictation: model downloads stop (their `.partial` files stay), then the helper's stdin closes so it frees its model
        // and exits. Bounded: a helper that is slow to leave is killed by its own timer, and one that outlives the core sees EOF anyway.
        // Beside it Agetor's own browser, which writes down what its pages kept; it ends with this process in any case.
        stopAllTests();
        await Promise.race([Promise.allSettled([closeDictation(), stopBrowser(), stopDevices(), closeConnections()]), Bun.sleep(QUIT_DICTATION_MS)]);
        await extSettled;
        const { completely, stopSupervisor, backgroundArmed } = decision;
        // Only when a supervisor is alive to read it (`stopSupervisor`): a request
        // written with none running would otherwise linger for the next supervisor
        // to start (the background turned on later, or the next login).
        // takeSupervisorStop also ignores a stale request, as a second line of
        // defense. The supervisor would otherwise take the port back when this
        // process dies; this asks it to stay down until the next login (D6).
        if (stopSupervisor) {
          try {
            requestSupervisorStop(dataDir);
          } catch (err) {
            console.warn("[agetor] failed to write the supervisor stop request:", err);
          }
        }
        // A real quit (the background host is not taking over) stops the OpenCode
        // servers nothing is using; a hand-over to the background core leaves them
        // running for it to adopt.
        try {
          stopOpencodeServersOnQuit({ completely, backgroundArmed });
        } catch (err) {
          console.warn("[agetor] stopping idle OpenCode servers on quit failed:", err);
        }
        // The agents. "keep": only the connections to the agent hosts close, every agent goes on in its host, and what an earlier
        // version left in terminal sessions is kept for the next core to follow (§7.5). "stop" is "Stop all and quit": every
        // task is stopped, `stop` goes to every host of this data folder (2 s), the old sessions are ended (verified).
        await agents.apply();
        removeCoreCreds(dataDir);
      },
      drain: () => drainQuitCore(() => agents.apply()),
    });
  },
  requeue: ({ completely }) => {
    quitSequenceRunning = false;
    armForceQuit({ completely });
    Utils.quit();
  },
});
Electrobun.events.on("before-quit", (event: { response?: { allow: boolean } }) => {
  // Background host armed = a live login-item supervisor is parked under this
  // app, or waiting out a grace window to start. Read synchronously from its
  // state file — no helper spawn inside before-quit.
  const supervisor = liveSupervisor(dataDir);
  const backgroundArmed = supervisor !== null && (supervisor.state === "parked" || supervisor.state === "waiting");
  // Both one-shots are consumed inside: a vetoed quit loses nothing, since
  // when the user confirms in the webview `POST /app/force-quit {completely}`
  // carries the intent again (quit-launch-gate.ts `decideBeforeQuit`).
  const deps: Parameters<typeof decideBeforeQuit>[0] = {
    consumeForceQuit,
    consumeQuitCompletely,
    consumeQuitStopTasks,
    gate: quitLaunchGate,
    hasSupervisor: supervisor !== null,
    // This hook cannot await. The database snapshot (`runningTasksSnapshot`)
    // trails a fresh start by up to one read and keeps its last good answer
    // while the database is unreadable, so it is unioned with the runs this
    // process is driving or starting right now (`liveRunTaskIds`, read
    // synchronously): a run started just before Quit is always named.
    runningTaskIds: () => quitRunningTasks(runningTasksSnapshot.current(), liveRunTaskIds()).map((t) => t.taskId),
  };
  // While the sequence runs nothing is asked: the sequencer absorbs the quit and keeps the stronger choice.
  const decision = quitSequenceRunning ? decideWhileQuitting(deps) : decideBeforeQuit(deps);
  if (decision.kind === "veto") {
    event.response = { allow: false };
    return;
  }
  if (decision.kind === "confirm") {
    broadcastAppEvent({
      type: "quit_request",
      runningRunCount: decision.runningTaskIds.length,
      runningTaskTitles: quitRunningTasks(runningTasksSnapshot.current(), liveRunTaskIds())
        .filter((t) => decision.runningTaskIds.includes(t.taskId))
        .map((t) => t.title)
        .filter((t) => t.length > 0)
        .slice(0, 10),
      backgroundArmed,
      completely: decision.completely,
      ts: Date.now(),
    });
    event.response = { allow: false };
    return;
  }
  // This hook is synchronous (Electrobun forces the exit as soon as it
  // returns), so the first allowed pass vetoes the quit, runs the quit effects
  // (which may touch the database) and only then drains core.log and closes the
  // db worker, all bounded, and re-issues the quit. The second pass finds the
  // sequence done, allows at once and applies nothing again.
  quitDecision = {
    completely: decision.completely,
    stopSupervisor: decision.stopSupervisor,
    backgroundArmed,
    tasks: decision.tasks,
  };
  event.response = { allow: quitSequencer.allowQuit(decision.completely, decision.tasks) };
});

// Stop the fx auto-resume engine's in-memory timers on the way out (Phase 8
// review #7). `"exit"` is the right event here: it covers both a normal
// process exit AND the `Utils.quit()` path this app's own `before-quit`
// handler above ultimately allows through. Unlike
// `headless.ts`'s `shutdown()`, this app has no single synchronous teardown
// function to hook into — the confirm-on-quit flow above just flips
// `event.response.allow` and lets Electrobun's own quit sequence run — so a
// bare `process.on("exit", ...)` registration is the only reliable hook.
// `fxAutoResumeTimers` entries are `.unref()`'d already (never what keeps the
// process alive), so this is about not racing a timer mid-teardown, not
// about letting the process exit at all; it touches no persisted
// `fxRecovery` row — `rearmFxAutoResumes()` re-arms from the DB on next boot.
process.on("exit", stopFxAutoResumeTimers);
// A direct `fx acp` child dies with the core (an fx on an agent host is not touched).
process.on("exit", reapLiveFxProcs);
// Release the sleep assertion synchronously on the way out (the helper also
// self-terminates — caffeinate waits on this pid, Linux reads EOF — but this
// closes the gap on a normal quit).
process.on("exit", stopKeepAwake);
// Same for the harness-stack all-exhausted retry timers: the persisted
// schedules stay, and the next boot re-arms them.
process.on("exit", () => {
  stopAllAutoRetryTimers();
});
// Detach the OpenCode turns and close the hub's streams (the servers and their
// turns keep running; the next core adopts and reattaches them).
process.on("exit", stopOpencodeServerDriver);
// An agent host keeps running past the core (quit with "keep"): only the connections to it close.
process.on("exit", disposeSdkSessions);
// Same for the retention timers (a running pass is told to stop between
// chunks; trimmed rows stay trimmed and the next boot resumes) and the lag
// sampler.
process.on("exit", () => {
  stopRetentionTimers();
  stopLagMonitor();
});

// Background self-update check on launch + every 6h. Emits global events
// that the UI subscribes to via SSE to render the "update ready" banner.
// Defers its first probe 5s past boot so it doesn't slow window open.
startUpdaterLoop();

// Windows and Linux: an update stopped the background supervisor (update-background.ts, P6). This new app
// starts it again when the background option is still on. A no-op everywhere else and when no update stopped it.
try {
  if (resumeBackgroundAfterUpdate(defaultUpdateBackgroundDeps(dataDir))) console.log("[agetor] started the background supervisor again after the update");
} catch (err) {
  console.warn("[agetor] starting the background supervisor again after the update failed:", err);
}

/** Lifecycle wrapper around BrowserWindow construction. Handles:
 *   - idempotency (concurrent reopen events share one in-flight build),
 *   - frame memory (remembered position/size survives close → reopen so
 *     the window doesn't jump back to its DEFAULT_FRAME on every Dock
 *     click — the user-visible Mac standard).
 *  See window-lifecycle.ts + window-lifecycle.test.ts for the contract
 *  and the race-safety / restore-frame coverage. */
const windowLifecycle = makeWindowLifecycle({
  getMainWindow,
  setMainWindow,
  buildWindow: async (frame: Frame) => {
    const url = await getMainViewUrl();
    const theme = await resolveThemePreference();
    const fontSize = await resolveFontSizePreference();
    const isDarkWindow = windowsThemeIsDark(theme, windowsSystemPrefersDark());
    if (IS_WINDOWS) setWebviewBackground(isDarkWindow);
    // The native views:// scheme handler refuses URLs that carry a fragment
    // or query — it treats the part after the scheme as a literal file path,
    // so `views://mainview/index.html#api=…` resolves to a non-existent file
    // and returns "empty response". Instead, ship the per-launch API
    // coordinates (now including the resolved theme preference) through a
    // WKUserScript injection (BrowserWindow's `preload` option). The webview
    // reads the rest off `window.__AGETOR` too (see api.ts).
    // For Vite HMR mode the URL is plain http://, which DOES support hash,
    // so we keep the legacy hash payload (now theme-carrying too, via
    // buildWindowHash) as a fallback there.
    //
    // themeApplyScript below APPLIES the theme itself, rather than only
    // exposing it for index.html's inline <head> script to read back.
    // Electrobun's `preload` is documented to run before page scripts, but
    // the exact injection point (WKUserScript's `.atDocumentStart` vs.
    // `.atDocumentEnd`) is decided by the native wrapper — a prebuilt binary
    // this repo doesn't control — so relying on "preload always beats
    // index.html's inline script" is exactly the kind of ordering
    // assumption that only breaks in a packaged build (`bun run dev:hmr`
    // never hits this path: it loads http:// + hash, not views://). Doing
    // the class/color-scheme application right here removes the dependency
    // on that ordering: whichever of this script and index.html's inline
    // script runs first "wins" the paint, and the other is a no-op re-run
    // of the identical computation from the identical `theme` value — both
    // derive `dark` the same way, so there is nothing to fight over
    // regardless of which fires first. `document.documentElement` is
    // expected to exist even at document-start in WebKit, but the `r &&`
    // guard and try/catch keep this best-effort defensive against a WKWebView
    // that injects later than documented, or an environment lacking
    // `matchMedia`.
    const themeApplyScript =
      `try{var p=${JSON.stringify(theme)};` +
      `var d=p==="dark"||(p==="auto"&&(!window.matchMedia||window.matchMedia("(prefers-color-scheme: dark)").matches));` +
      `var r=document.documentElement;` +
      `if(r){r.classList.toggle("dark",d);r.style.colorScheme=d?"dark":"light";}` +
      `}catch(e){}`;
    // Same rationale as themeApplyScript above: applies the resolved
    // font-size percent itself, rather than only exposing it for
    // index.html's inline <head> script to read back, so neither script has
    // to win a race against the other — both derive the identical px value
    // from the identical `fontSize` number. At FONT_SIZE_DEFAULT (100) this
    // is the empty string: no inline style is written, matching the
    // "pristine at default" contract (there's nothing to clear, since
    // nothing was ever set). The px value is computed once here in Bun and
    // inlined as a literal — re-running this script (e.g. if the preload
    // and index.html's script both fire) just re-assigns the same value, an
    // idempotent no-op.
    const fontSizeApplyScript =
      fontSize === FONT_SIZE_DEFAULT
        ? ""
        : `try{var r2=document.documentElement;` +
          `if(r2){r2.style.fontSize=${JSON.stringify(`${(FONT_SIZE_BASE_PX * fontSize) / 100}px`)};}` +
          `}catch(e){}`;
    const bootGlobals =
      `window.__AGETOR=${JSON.stringify({
        port: String(API_PORT),
        token: API_TOKEN,
        theme,
        fontSize,
      })};` + themeApplyScript + fontSizeApplyScript;
    const isHttpUrl = url.startsWith("http://") || url.startsWith("https://");
    // `remembered` (window-lifecycle.ts) is in-memory only, updated live from
    // "move"/"resize" events — it's never validated against the display
    // layout at the time it was captured. If the user unplugs the display the
    // window was last on and then closes + reopens the window within the
    // same process (no restart, so this isn't the boot-reconciliation path),
    // `frame` here can describe a rect no longer on any screen. Neither
    // `BrowserWindow`'s construction nor a later `setFrame` auto-constrains
    // an out-of-bounds frame onto a live display — AppKit's
    // `constrainFrameRect` only clamps within the window's *current* screen,
    // which doesn't help a window that hasn't been placed yet — so repair
    // has to happen here, before construction, not after.
    const safeFrame = repairFrame(frame, Screen.getAllDisplays());
    // macOS-only chrome: `hiddenInset` removes the native title bar background
    // + text but keeps inset traffic lights, letting the React header at the
    // top of App.tsx render full-bleed on the same row. `trafficLightOffset`
    // shifts the lights to vertically center inside that header's 40px (h-10)
    // height — keep `x` here in sync with the app bar's `pl-[80px]` and its
    // `h-[40px]` height (components/app-bar/AppBar.tsx).
    const mainWindow = new BrowserWindow({
      title: "Agetor",
      // macOS uses hiddenInset so the traffic lights live in the React app bar;
      // Windows uses a frameless window (windows-desktop.ts), which the same
      // app bar drag region moves. Linux keeps the
      // native title bar (the custom bar still renders below it).
      ...(IS_MAC
        ? { titleBarStyle: "hiddenInset" as const, trafficLightOffset: { x: 8, y: 8 } }
        : IS_WINDOWS
          ? { titleBarStyle: "hidden" as const }
          : { titleBarStyle: "default" as const }),
      url: isHttpUrl
        ? `${url}${buildWindowHash({ port: String(API_PORT), token: API_TOKEN, theme, fontSize })}`
        : url,
      preload: bootGlobals,
      frame: safeFrame,
    });
    setMainWindow(mainWindow);
    if (IS_WINDOWS) {
      const applyChrome = () => applyWindowsWindowChrome({ dark: isDarkWindow });
      applyChrome();
      setTimeout(applyChrome, 80);
      setTimeout(applyChrome, 350);
      setTimeout(applyChrome, 1200);
    }
    console.log("[agetor] main window ready");
  },
});

/** Shared "bring the app to front" call for every raise trigger (notification
 *  click, Dock reopen) — wraps focusWindow() with this process's concrete
 *  getMainWindow()/Screen.getAllDisplays() so the three call sites below
 *  don't each re-spell the deps. Returns false when there's no window to
 *  focus (caller's cue to create one instead). */
function focusMainWindow(): boolean {
  return focusWindow(getMainWindow(), { getAllDisplays: () => Screen.getAllDisplays() });
}

// Shadow the window's frame as the user moves / resizes it, so the next
// reopen restores their last placement. Both events carry `id`; we filter
// to *our* main window so a future secondary window's drags don't pollute
// the main-window placement memory. `move` is x/y only; `resize` carries
// both, so we accept partial patches in rememberFrame.
Electrobun.events.on("move", (e: { data: { id: number; x: number; y: number } }) => {
  if (getMainWindow()?.id === e.data.id) {
    windowLifecycle.rememberFrame({ x: e.data.x, y: e.data.y });
  }
});
Electrobun.events.on(
  "resize",
  (e: { data: { id: number; x: number; y: number; width: number; height: number } }) => {
    if (getMainWindow()?.id === e.data.id) {
      windowLifecycle.rememberFrame({
        x: e.data.x, y: e.data.y, width: e.data.width, height: e.data.height,
      });
    }
  },
);

// Window focus is authoritative for the notification policy once seen (src/bun/presence.ts): the webview of a backgrounded or
// occluded window may not get to report. Filtered to our main window like move/resize above.
Electrobun.events.on("focus", (e: { data: { id: number } }) => {
  if (getMainWindow()?.id === e.data.id) {
    setNativeWindowFocus(true);
    if (IS_WINDOWS) {
      void resolveThemePreference()
        .then((theme) => applyWindowsWindowChrome({ dark: windowsThemeIsDark(theme, windowsSystemPrefersDark()) }))
        .catch(() => {});
    }
  }
});
Electrobun.events.on("blur", (e: { data: { id: number } }) => {
  if (getMainWindow()?.id === e.data.id) setNativeWindowFocus(false);
});

// Clear the registered window reference *only* when the main window
// closes. The "close" event fires for every BrowserWindow the bun
// process owns; without the id filter, closing a future secondary
// window (about box, settings dialog, devtools split) would silently
// clear the main-window registration and break getMainWindow callers
// like the /window/toggle-zoom endpoint.
Electrobun.events.on("close", (e: { data: { id: number } }) => {
  if (getMainWindow()?.id === e.data.id) {
    setMainWindow(null);
    setNativeWindowFocus(false);
    if (IS_WINDOWS) resetWindowsMaximizeState();
    // The closed window's last report named a selected task; with no webview left it would never be unselected.
    clearWebviewPresence();
  }
});

// macOS Dock-icon click on an already-running app fires Cocoa's
// `applicationShouldHandleReopen:hasVisibleWindows:`, which Electrobun
// surfaces as the "reopen" event (see node_modules/electrobun/dist/api/
// bun/proc/native.ts setAppReopenHandler). Re-create the window if the
// user dismissed it earlier, or raise+focus it if it's merely buried or
// minimized — createMainWindow() no-ops when a window is already
// registered, so without the focus branch a Dock click on a minimized or
// background window did nothing from our side. This is the modern
// replacement for the old HTTP /focus endpoint, and it's what makes agetor
// feel like a real macOS app rather than a webapp that happens to live in
// a window.
//
// We catch errors here because a silent fail-to-recreate would look
// like "Dock click does nothing" to the user, with no diagnostic. The
// boot-time await further below surfaces first-launch failures via the
// top-level await; this catch covers every subsequent reopen.
async function reopenMainWindow(): Promise<void> {
  if (getMainWindow()) focusMainWindow();
  else await windowLifecycle.createMainWindow();
}
Electrobun.events.on("reopen", () => {
  reopenMainWindow().catch((err) => {
    console.error("[agetor] failed to recreate window on reopen:", err);
  });
});

// Deep-link entry point: macOS routes a click on our custom `agetor://`
// scheme (e.g. a click on an AgetorNotifier notification — see
// the task notifier above) to `open <url>`, which Electrobun surfaces as
// this "open-url" event. There's no notification-click callback in
// Electrobun, so this is the only way a notification click gets back into
// the app — see the design note at src/mainview/lib/api.ts:424.
//
// We ALWAYS stash the taskId in pending-open.ts (short-TTL) and, if a window
// already exists, ALSO broadcast immediately and raise the window:
//   - Window exists: the webview is connected to /app/events, so the direct
//     broadcast arrives instantly. The pending stash is belt-and-suspenders —
//     if the broadcast happens to land while the webview is mid-reload or
//     between EventSource reconnects, the next subscriber flushes the pending
//     entry (within its TTL) so the click isn't silently lost. We broadcast
//     BEFORE focusing: the SSE message is a fire-and-forget dispatch (no
//     round-trip to wait on), so issuing it first lets the webview start
//     selecting the task while the native activate/un-minimize calls are
//     still in flight, instead of the reverse order where the window
//     visibly raises a beat before the UI catches up to it.
//   - No window (app was fully dismissed / cold start): there's no SSE
//     subscriber yet, so we rely entirely on the pending flush — create the
//     window and the freshly-booted webview picks it up when it subscribes
//     (see the consumePendingOpenTask() flush in server.ts's SSE route).
//     No focusMainWindow() call here: constructing a BrowserWindow already
//     calls showWindow(ptr, activate=true) natively, so a freshly built
//     window is activated on creation — calling focusMainWindow() too would
//     be redundant, not incorrect, but it'd suggest the two paths need
//     separate raise logic when they don't.
// The pending entry's TTL (pending-open.ts) prevents a much-later, unrelated
// reconnect from resurrecting a stale click. Re-opening the same task is
// idempotent (webview just re-selects it), so a rare double-delivery is
// harmless. Wrapped so a malformed URL / window-creation failure never
// crashes the event dispatcher.
Electrobun.events.on("open-url", (e: { data: { url: string } }) => {
  try {
    const taskId = parseTaskDeepLink(e.data.url);
    if (!taskId) return;
    setPendingOpenTask(taskId);
    if (getMainWindow()) {
      broadcastAppEvent({ type: "open_task", taskId, ts: Date.now() });
      focusMainWindow();
    } else {
      windowLifecycle.createMainWindow().catch((err) => {
        console.error("[agetor] failed to create window for open-url:", err);
      });
    }
  } catch (err) {
    console.error("[agetor] failed to handle open-url:", err);
  }
});

/**
 * Windows/Linux keep the process alive when the window is closed (running
 * agents), but there is no Dock to bring it back. A tray icon with "Open" and
 * "Quit" (and the Companion's two items, which a Mac has in its menu bar) is that surface: clicking it recreates the window (the same path as
 * the macOS `reopen` event).
 */
function installTray(): void {
  if (IS_MAC) return;
  try {
    const trayImage = IS_WINDOWS
      ? (resolveWindowsAppIconPath() ?? "views://mainview/splash-logo.png")
      : "views://mainview/splash-logo.png";
    const tray = new Tray({
      title: "Agetor",
      image: trayImage,
      width: 16,
      height: 16,
      template: false,
    });
    tray.setMenu(buildTrayMenu());
    tray.on("tray-clicked", (raw: unknown) => {
      const action = (raw as { data?: { action?: string } } | null)?.data?.action;
      if (handleRemoteAction(action)) return;
      if (action === "quit") {
        requestQuitCompletely();
        Utils.quit();
        return;
      }
      if (getMainWindow()) {
        focusMainWindow();
      } else {
        windowLifecycle.createMainWindow().catch((err) => {
          console.error("[agetor] failed to recreate window from the tray:", err);
        });
      }
    });
  } catch (err) {
    // A tray failure must never block the app: the window still works, and a
    // later launch can recreate it.
    console.warn("[agetor] could not install the tray icon:", err);
  }
}

if (IS_WINDOWS) windowLifecycle.rememberFrame(scaleWindowsDefaultFrame(DEFAULT_FRAME, Screen.getAllDisplays()));
await windowLifecycle.createMainWindow();
installTray();
if (instanceChannel) stopAnsweringLaunches = answerShowRequests(instanceChannel, reopenMainWindow);
if (IS_WINDOWS) {
  const icon = resolveWindowsAppIconPath();
  if (icon) {
    repairShortcutIcons({ launcher: path.join(path.dirname(process.execPath), "launcher.exe"), icon }).catch((err) => {
      console.warn("[agetor] could not repair the shortcut icons:", err);
    });
  }
}
