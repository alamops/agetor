/**
 * The Claude extensions manager, put together (docs/plans/claude-mcp-plugins-parity.md §3.1, §3.18). Each module of this folder
 * takes what it needs from its factory; this is the one place that hands out the real thing.
 *
 * Everything is built on the first call, never while this module loads: `agents.ts` needs the launch hold from here, and the
 * modules used here need `agents.ts`.
 *
 * Nothing is closed when the core quits. A helper session ends when its stdin closes (`session.ts`), and the system closes that
 * with the core, however the core ended.
 */

import { cachedCliVersion, peekCachedCliVersion } from "../agent-status.ts";
import { answerParkedAsk, liveSdkSessionsView, parkedAsksOf, sdkExtRequest, setSdkExtBusy } from "../claude-sdk-driver.ts";
import { isClaudeTrusted } from "../claude-trust.ts";
import { listAgentCapabilities } from "../commands.ts";
import { claudeExt as store, harnesses, preferences, tasks } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import { claudeRootFor } from "../harness-config-root.ts";
import { readClaudeAccount } from "../harness-discovery.ts";
import { claimServerSwitch, withAccountConfigLock } from "../harness-mirror.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { makeAccount, type Account } from "./account.ts";
import { makeAccountWrite, makeStackView } from "./account-write.ts";
import { makeApprovals } from "./approvals.ts";
import { makeCensus } from "./census.ts";
import { makeClaudeCli } from "./claude-cli.ts";
import { makeConfigRead } from "./config-read.ts";
import { makeContext, type ContextOf } from "./context.ts";
import { makeHooks, type Hooks } from "./hooks.ts";
import { holdSwitchedOff, makeLaunchHold, type LaunchHoldInput } from "./launch-hold.ts";
import { makeNotices, type NoticesService } from "./notices.ts";
import { makePlugins, type Plugins } from "./plugins.ts";
import { makePropagate, type Propagate } from "./propagate.ts";
import { makeRules, type Rules } from "./rules.ts";
import { makeServers, type Servers } from "./servers.ts";
import { makeSessions } from "./session.ts";
import { makeSettingsEdit } from "./settings-edit.ts";
import { makeSkills, type Skills } from "./skills.ts";
import type { Approvals, Census, DriverView, ExtSessions, LaunchHold, SettingsEdit } from "./types.ts";

export interface ClaudeExt {
  context: ContextOf;
  servers: Servers;
  plugins: Plugins;
  skills: Skills;
  rules: Rules;
  hooks: Hooks;
  account: Account;
  settings: SettingsEdit;
  sessions: ExtSessions;
  approvals: Approvals;
  census: Census;
  notices: NoticesService;
  propagate: Propagate;
  /** The requests of MCP servers that wait with no run to show a card. */
  asks: DriverView;
  /** Never throws. */
  launchHold(a: LaunchHoldInput): Promise<LaunchHold>;
}

function build(): ClaudeExt {
  const getTask = (id: string): Promise<Task | null> => tasks.get(id);
  const getHarness = (id: string): Promise<Harness | null | undefined> => harnesses.getByIdOrKind(id);
  const stackView = makeStackView();
  const accountWrite = makeAccountWrite();
  const config = makeConfigRead();
  const cli = makeClaudeCli();
  const asks: DriverView = { parkedAsksOf, answerParkedAsk };

  // A child session starts with a launch hold, which needs these two, which ask sessions.
  const approvals = makeApprovals({ config, sessions: () => sessions, getHarness, store, preferences, holdSwitchedOff });
  const census = makeCensus({ sessions: () => sessions, config, getHarness, preferences });
  const launchHold = makeLaunchHold({ approvals, census, config, askVersion: cachedCliVersion });
  const sessions: ExtSessions = makeSessions({
    driver: { view: liveSdkSessionsView, request: sdkExtRequest, setBusy: setSdkExtBusy },
    launchHold,
    config,
    getTask,
    getHarness,
    isTrusted: isClaudeTrusted,
    claudeVersion: peekCachedCliVersion,
  });

  const notices: NoticesService = makeNotices({
    sessions, approvals, census, driver: asks, seen: store, getTask, getHarness, stackView, holdSwitchedOff,
    waitingChanges: (taskId) => propagate.waitingChanges(taskId),
  });
  const propagate = makePropagate({ sessions, approvals, notices, getHarness, stackView });
  const { afterChange } = propagate;

  const context = makeContext({
    sessions,
    getTask,
    getHarness,
    isTrusted: isClaudeTrusted,
    stackView,
    claudeVersion: peekCachedCliVersion,
    email: (harness) => {
      const root = claudeRootFor(harness);
      return readClaudeAccount(root.configDir, { homeDir: root.spawnHome })?.email ?? null;
    },
  });
  const settings = makeSettingsEdit({ accountWrite, getHarness, dataDir });
  const settingsTab = { settings, sessions, resolveRepoRoots: config.resolveRepoRoots, getTask, getHarness, afterChange, context };

  return {
    context, settings, sessions, approvals, census, notices, propagate, asks, launchHold,
    servers: makeServers({
      sessions, approvals, census, notices, config, cli, accountWrite, afterChange, claimServerSwitch, getTask, getHarness, context,
      childOnAccount: sessions.childOnAccount,
      isTrusted: isClaudeTrusted,
    }),
    plugins: makePlugins({
      cli, accountWrite, afterChange, census, sessions, getTask, getHarness, context,
      lockAccount: withAccountConfigLock,
      configRead: config,
      isTrusted: isClaudeTrusted,
    }),
    skills: makeSkills({ ...settingsTab, accountWrite, listCapabilities: listAgentCapabilities, dataDir }),
    rules: makeRules(settingsTab),
    hooks: makeHooks(settingsTab),
    account: makeAccount({ sessions, notices, census, getTask, getHarness, stackView, seenServers: (id) => store.seen(id) }),
  };
}

let built: ClaudeExt | null = null;

export function getClaudeExt(): ClaudeExt {
  return (built ??= build());
}

/** For what nobody waits for: a failure is told in the log, by its name only. */
function behind(what: string, work: () => Promise<unknown>): void {
  void (async () => work())().catch((e: unknown) => {
    console.warn(`[agetor:claude-ext] ${what} failed: ${e instanceof Error ? e.name : "unknown error"}`);
  });
}

/** What a Claude process may start (`launch-hold.ts`), for a task's launch. Never throws: what cannot be judged starts no MCP server. */
export async function claudeExtLaunchHold(a: LaunchHoldInput): Promise<LaunchHold> {
  try {
    return await getClaudeExt().launchHold(a);
  } catch (e) {
    console.warn(`[agetor:claude-ext] the launch hold could not be asked: ${e instanceof Error ? e.name : "unknown error"}`);
    return { settings: {}, strict: true, pending: [], reason: "error" };
  }
}

/**
 * Something a task's notices are made of changed and its session says nothing about it: the session ended, or a parked request
 * was answered. Tells the app when the notices are different now.
 */
export function claudeExtTaskChanged(taskId: string): void {
  behind("telling the app about a task", async () => {
    const { sessions, notices } = getClaudeExt();
    let harnessId = sessions.live().find((s) => s.taskId === taskId)?.harnessId;
    if (harnessId === undefined) {
      const agent = (await tasks.get(taskId))?.agent;
      const harness = agent === undefined ? null : await harnesses.getByIdOrKind(agent);
      if (harness?.kind !== "claude-code") return;
      harnessId = harness.id;
    }
    notices.changed(harnessId, taskId);
  });
}

/** The driver's `sessionIdle`: no turn is open, or a request with no card came or went. The second must not wait for the first's work. */
export function claudeExtSessionIdle(taskId: string): void {
  claudeExtTaskChanged(taskId);
  behind("catching up a session", () => getClaudeExt().propagate.sessionIdle(taskId));
}

/** A new Claude process was started for the task. */
export function claudeExtSessionLaunched(taskId: string): void {
  behind("noting a launch", async () => {
    const { propagate, notices } = getClaudeExt();
    propagate.sessionLaunched(taskId);
    notices.sessionLaunched(taskId);
  });
}

/**
 * The task's processes are being ended and its folder may be removed: resolves when no helper session stands in that folder any
 * more. Nothing starts in it until `until` settles: pass the whole teardown. Never rejects.
 */
export async function claudeExtCloseForTask(taskId: string, until: Promise<unknown>): Promise<void> {
  try {
    // Also when nothing was asked so far: the first request could come while the folder is being removed.
    const { sessions, propagate, notices } = getClaudeExt();
    const forget = (): void => {
      propagate.forgetTask(taskId);
      notices.forgetTask(taskId);
    };
    // Once more at the end: until its process is gone the task can still say something.
    void until.then(forget, forget);
    await sessions.closeForTask(taskId, until).finally(forget);
  } catch (e) {
    console.warn(`[agetor:claude-ext] closing a task's helper sessions failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
}

/**
 * An account was removed: ends its helper sessions, a check for duplicate connectors included, and forgets what was kept for it.
 * Call it after the harness row is deleted, or a check that is still under way writes its record back. It waits for a request
 * under way. Never rejects.
 */
export async function claudeExtForgetHarness(harnessId: string): Promise<void> {
  try {
    await built?.sessions.closeForHarness(harnessId);
    await store.forgetHarness(harnessId);
    built?.notices.forgetHarness(harnessId);
  } catch (e) {
    console.warn(`[agetor:claude-ext] forgetting an account failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
}
