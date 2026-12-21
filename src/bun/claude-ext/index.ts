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

import { cachedCliVersionOfThisBinary, peekCachedCliVersion } from "../agent-status.ts";
import { answerParkedAsk, liveSdkSessionsView, parkedAsksOf, sdkExtRequest, setSdkExtBusy, useSdkSessionForExt } from "../claude-sdk-driver.ts";
import { isClaudeTrusted } from "../claude-trust.ts";
import { listAgentCapabilities } from "../commands.ts";
import { claudeExt as store, harnesses, preferences, tasks } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import { claudeRootFor } from "../harness-config-root.ts";
import { readClaudeAccount } from "../harness-discovery.ts";
import { claimServerSwitch, withAccountConfigLock } from "../harness-mirror.ts";
import type { Harness, Task } from "../../shared/types.ts";
import type { ExtScope } from "../../shared/claude-ext.ts";
import { makeAccount, type Account } from "./account.ts";
import { makeAccountWrite, makeStackView } from "./account-write.ts";
import { makeApprovals } from "./approvals.ts";
import { makeCensus } from "./census.ts";
import { makeClaudeCli } from "./claude-cli.ts";
import { dropHarnessServerEdits, recoverServerEdits, serversHomeOf } from "./server-edit-journal.ts";
import { makeConfigRead } from "./config-read.ts";
import { makeContext, type ContextOf } from "./context.ts";
import { makeHooks, type Hooks } from "./hooks.ts";
import { holdSwitchedOff, makeLaunchHold, type LaunchHoldInput } from "./launch-hold.ts";
import { makeNotices, type NoticesService } from "./notices.ts";
import { makePlugins, type Plugins } from "./plugins.ts";
import { makePropagate, type Propagate } from "./propagate.ts";
import { makeRules, type Rules } from "./rules.ts";
import { makeServers, type Servers } from "./servers.ts";
import { changesUnderWay, makeSessions, type SessionsWork } from "./session.ts";
import { makeSettingsEdit } from "./settings-edit.ts";
import { dropBackupsOfRemovedAccounts, loadBackup } from "./settings-files.ts";
import { makeSkills, type Skills } from "./skills.ts";
import { ExtError, type Approvals, type Census, type CliFolders, type DriverView, type ExtSessions, type LaunchHold, type SettingsEdit } from "./types.ts";

/** The account that answers for a scope, and every account a change made for it can write to. Harness ids. */
export interface ScopeAccounts {
  harnessId: string;
  /** The whole stack, `harnessId` included: a change is made on its first account and copied to the others. */
  accounts: string[];
}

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
  /** Ends the `claude` commands that run in a folder which is about to be removed (`CliFolders.closeFolder`). */
  closeFolder: CliFolders["closeFolder"];
  /** The requests of MCP servers that wait with no run to show a card. */
  asks: DriverView;
  /** Never throws. */
  launchHold(a: LaunchHoldInput): Promise<LaunchHold>;
  /** From the database alone: a route asks it before it knows whether the caller may reach those accounts' folders. Throws `ExtError`. */
  accountsOf(scope: ExtScope): Promise<ScopeAccounts>;
  /**
   * The accounts whose own settings files `settings.undo` would write, besides the stack's copy: the one whose file comes back
   * first. None for a repository's file. Throws as `undo` does.
   */
  accountsOfBackup(backupId: string): string[];
}

const getHarness = (id: string): Promise<Harness | null | undefined> => harnesses.getByIdOrKind(id);

/**
 * The one runner of `claude` commands, built apart from the rest: the boot's recovery of a server edit uses it before anything
 * else of the manager is built, and an exit waits for the edits of both on it.
 */
let cliBuilt: ReturnType<typeof makeClaudeCli> | null = null;
const sharedCli = (): ReturnType<typeof makeClaudeCli> => (cliBuilt ??= makeClaudeCli());

/** What the core asks of the parts that work in the background; set by `build`. */
type WorkingParts = { sessions: SessionsWork; servers: Pick<Servers, "signInOpen">; account: Pick<Account, "signInOpen"> };
let working: WorkingParts | null = null;

/**
 * Test seam: the parts `claudeExtWorking` asks, without building the manager. Null sets none, so the manager's own parts count
 * only once `build` runs again.
 */
export function __setClaudeExtWorkingForTest(parts: WorkingParts | null): void {
  working = parts;
}

/** Test seam: the runner of `claude` commands `claudeExtWorking` and `claudeExtSettled` ask. Null: none until one is needed. */
export function __setClaudeExtCliForTest(cli: ReturnType<typeof makeClaudeCli> | null): void {
  cliBuilt = cli;
}

function build(): ClaudeExt {
  const getTask = (id: string): Promise<Task | null> => tasks.get(id);
  const stackView = makeStackView();
  const accountWrite = makeAccountWrite();
  const config = makeConfigRead();
  const cli = sharedCli();
  const asks: DriverView = { parkedAsksOf, answerParkedAsk };

  // A child session starts with a launch hold, which needs these two, which ask sessions.
  const approvals = makeApprovals({ config, sessions: () => sessions, getHarness, store, preferences, holdSwitchedOff });
  // A scheduled check that found something else tells the windows (`notices` is made below, so it is reached when called).
  const census = makeCensus({ sessions: () => sessions, config, getHarness, preferences, changed: (id) => notices.changed(id) });
  const launchHold = makeLaunchHold({ approvals, census, config, askVersion: cachedCliVersionOfThisBinary });
  const sessions: ExtSessions & SessionsWork = makeSessions({
    driver: { view: liveSdkSessionsView, request: sdkExtRequest, setBusy: setSdkExtBusy, use: useSdkSessionForExt },
    // A helper session is a launch of Claude like a task's: it waits for the boot's recovery too.
    launchHold: (a) => holdAfterRecovery(a, launchHold),
    config,
    getTask,
    getHarness,
    isTrusted: isClaudeTrusted,
    claudeVersion: peekCachedCliVersion,
  });

  const notices: NoticesService = makeNotices({
    sessions, approvals, census, driver: asks, seen: store, getTask, getHarness, holdSwitchedOff,
    waitingChanges: (taskId) => propagate.waitingChanges(taskId),
  });
  const propagate = makePropagate({ sessions, approvals, notices, getHarness, stackView });
  const { afterChange } = propagate;

  const emailOnDisk = (harness: Harness): string | null => {
    const root = claudeRootFor(harness);
    return readClaudeAccount(root.configDir, { homeDir: root.spawnHome })?.email ?? null;
  };
  const context = makeContext({
    sessions,
    getTask,
    getHarness,
    isTrusted: isClaudeTrusted,
    stackView,
    claudeVersion: peekCachedCliVersion,
    email: emailOnDisk,
  });
  const settings = makeSettingsEdit({ accountWrite, getHarness, dataDir, during: cli.during });
  const settingsTab = { settings, sessions, resolveRepoRoots: config.resolveRepoRoots, getTask, getHarness, afterChange, context };

  async function accountsOf(scope: ExtScope): Promise<ScopeAccounts> {
    const task = "task" in scope ? await getTask(scope.task) : null;
    if ("task" in scope && !task) throw new ExtError("not-found", "That task no longer exists");
    // As in `context.ts`: a live session keeps the account it was started on when the task is moved to another one.
    const id = "task" in scope ? (sessions.live().find((s) => s.taskId === scope.task)?.harnessId ?? task!.agent) : scope.harness;
    const harness = await getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    if (harness.kind !== "claude-code") {
      throw new ExtError("invalid", task ? "That task does not run on Claude Code" : "That account is not a Claude Code account");
    }
    return { harnessId: harness.id, accounts: (await stackView(harness.id))?.members ?? [harness.id] };
  }

  const servers = makeServers({
    sessions, approvals, census, notices, config, cli, accountWrite, afterChange, claimServerSwitch, getTask, getHarness, context, dataDir,
    childOnAccount: sessions.childOnAccount,
    lockAccount: withAccountConfigLock,
    isTrusted: isClaudeTrusted,
  });
  const account = makeAccount({ sessions, notices, census, getTask, getHarness, stackView, seenServers: (id) => store.seen(id), emailOnDisk });
  working = { sessions, servers, account };

  return {
    context, settings, sessions, approvals, census, notices, propagate, asks, launchHold, accountsOf, closeFolder: cli.closeFolder,
    accountsOfBackup: (backupId) => {
      const { target, own, replaced = [] } = loadBackup(dataDir, backupId);
      // A backup of an account's own file belongs to that account as much as one of its stack's.
      return "harnessId" in target ? [...new Set([target.harnessId, ...(own ? [own.harnessId] : []), ...replaced.map((r) => r.harnessId)])] : [];
    },
    servers,
    plugins: makePlugins({
      cli, accountWrite, afterChange, census, sessions, getTask, getHarness, context,
      lockAccount: withAccountConfigLock,
      configRead: config,
      isTrusted: isClaudeTrusted,
    }),
    skills: makeSkills({ ...settingsTab, accountWrite, listCapabilities: listAgentCapabilities, dataDir, during: cli.during }),
    rules: makeRules(settingsTab),
    hooks: makeHooks(settingsTab),
    account,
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

/**
 * Something of the manager is under way that an exit of the core would cut short: a request that changes something (a job's
 * included), a `claude` command or an edit, a request to a session, or a sign-in the user has open (a server's or the
 * account's). A sign-in nobody finishes ends by its own limit (ten minutes), and with it this. Builds nothing: before the
 * manager was first used only a recovery at boot can be under way.
 */
export function claudeExtWorking(): boolean {
  if (changesUnderWay() || (cliBuilt?.working() ?? false)) return true;
  if (!working) return false;
  return working.sessions.working() || working.servers.signInOpen() || working.account.signInOpen();
}

/**
 * The core is about to exit (a quit, `daemon stop`, a hand-off, an idle exit): no edit of a server or a settings file starts
 * from now on, and the ones under way are waited for, up to `ms`. Only the recovery file covers a crash. Never rejects.
 */
export function claudeExtSettled(ms: number): Promise<void> {
  if (!cliBuilt) return Promise.resolve();
  return cliBuilt.settle(ms).catch(() => undefined);
}

let recovering: Promise<void> | null = null;
/** `recovering` has ended: a launch no longer waits for it. */
let recovered = false;
/** How long a launch waits for an interrupted server edit to be finished before it starts strict. */
let recoveryWaitMs = 10_000;

function setRecovering(p: Promise<void> | null): void {
  recovering = p;
  recovered = false;
  void p?.then(() => {
    if (recovering === p) recovered = true;
  }, () => {});
}

/** Test seam: the boot recovery a launch waits for, and how long it waits. */
export function __setClaudeExtRecoveryForTest(p: Promise<void> | null, waitMs = 10_000): void {
  setRecovering(p);
  recoveryWaitMs = waitMs;
}

/**
 * Finishes, at boot, an edit of a server that the last core left halfway (its entry removed and not yet added back): it starts
 * a `claude` command only when the recovery file says so. Call it once the database is ready; nobody needs to wait for it but a
 * launch of Claude, which does (`claudeExtLaunchHold`). Never rejects.
 */
export function claudeExtRecoverAtBoot(): Promise<void> {
  // A server put back is news to that account's running sessions, which load it at their next reload (a session that started
  // without it, as one whose launch did not wait for this, would run without it), and to the windows (`afterChange` tells them).
  const restored = (id: string): void => {
    behind("telling the sessions of a server put back", async () => {
      await getClaudeExt().propagate.afterChange(id, { kind: "config" });
    });
  };
  const p = recovering ?? recoverServerEdits({ dataDir, cli: sharedCli(), getHarness, accounts: () => harnesses.list(), onRestored: restored }).catch((e: unknown) => {
    console.warn(`[agetor:claude-ext] recovering an interrupted server edit failed: ${e instanceof Error ? e.name : "unknown error"}`);
  });
  if (p !== recovering) setRecovering(p);
  return p;
}

/** Whether the boot's recovery has ended, waiting for it at most `recoveryWaitMs`. Rejects when it does. */
async function recoveryEnded(): Promise<boolean> {
  const p = recovering;
  if (!p || recovered) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), recoveryWaitMs);
  });
  try {
    return await Promise.race([p.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `hold`, once the boot's recovery has ended. A session started before an interrupted edit was finished would run without that
 * server. A put-back that hangs (each `claude` command has its own limit, one file after another) does not hold a launch for
 * minutes: past `recoveryWaitMs` the session starts with no MCP server at all, since a server added back while it starts could
 * load without having been judged. Recovery itself goes on. Never throws: what cannot be judged starts no MCP server.
 */
async function holdAfterRecovery(a: LaunchHoldInput, hold: (a: LaunchHoldInput) => Promise<LaunchHold>): Promise<LaunchHold> {
  try {
    if (!(await recoveryEnded())) {
      console.warn("[agetor:claude-ext] an interrupted server edit is still being finished; this session starts with no MCP server");
      return { settings: {}, strict: true, pending: [], reason: "error" };
    }
    return await hold(a);
  } catch (e) {
    console.warn(`[agetor:claude-ext] the launch hold could not be asked: ${e instanceof Error ? e.name : "unknown error"}`);
    return { settings: {}, strict: true, pending: [], reason: "error" };
  }
}

/** What a Claude process may start (`launch-hold.ts`), for a task's launch. Never throws: what cannot be judged starts no MCP server. */
export function claudeExtLaunchHold(a: LaunchHoldInput): Promise<LaunchHold> {
  return holdAfterRecovery(a, (input) => getClaudeExt().launchHold(input));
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

/**
 * The driver's `sessionIdle`: no turn is open, or a request with no card came or went (a turn may be open then). The second must
 * not wait for the first's work, and changes wait for no turn: they are caught up only when the session is idle.
 */
export function claudeExtSessionIdle(taskId: string): void {
  claudeExtTaskChanged(taskId);
  if (liveSdkSessionsView().find((s) => s.taskId === taskId)?.turnOpen) return;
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
    const { sessions, propagate, notices, closeFolder } = getClaudeExt();
    const forget = (): void => {
      propagate.forgetTask(taskId);
      notices.forgetTask(taskId);
    };
    // Once more at the end: until its process is gone the task can still say something.
    void until.then(forget, forget);
    const closed = sessions.closeForTask(taskId, until);
    // Only a worktree is removed. The folder of a task without one is the user's own, and a command in it may be another task's.
    // Nor is it with a step or helper of a pipeline: the worktree is the parent's, which closes it itself.
    const task = await tasks.get(taskId).catch(() => null);
    const worktree = task?.pipelineParentId ? null : task?.worktreePath;
    await Promise.all([closed, worktree ? closeFolder(worktree, until) : null]).finally(forget);
  } catch (e) {
    console.warn(`[agetor:claude-ext] closing a task's helper sessions failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
}

/** An account was switched off: ends its helper sessions. The manager may still be opened for it, which starts a new one. */
export function claudeExtAccountSwitchedOff(harnessId: string): void {
  const ext = built;
  if (ext) behind("closing an account's helper sessions", () => ext.sessions.closeForHarness(harnessId));
}

/**
 * An account was removed: ends its helper sessions, a check for duplicate connectors included, and forgets what was kept for it,
 * the copies of its servers' entries and of its settings file that edits left included. Call it after the harness row is deleted, or a check that is still
 * under way writes its record back. It waits for a request under way. Never rejects.
 */
export async function claudeExtForgetHarness(harnessId: string): Promise<void> {
  // First: they hold secrets, and Agetor no longer runs that account, so nothing would put them back into its configuration;
  // unless another account keeps its servers in the same folder, which puts them back at the next start (R6-S4).
  let others: string[] | null;
  try {
    others = (await harnesses.list()).filter((h) => h.kind === "claude-code" && h.id !== harnessId).map(serversHomeOf);
  } catch {
    others = null;
  }
  dropHarnessServerEdits(dataDir, harnessId, { others });
  // Before anything is waited for: a sign-in to an account that is gone keeps no core from its exit (`claudeExtWorking`).
  try {
    built?.servers.forgetHarness(harnessId);
    built?.account.forgetHarness(harnessId);
  } catch (e) {
    console.warn(`[agetor:claude-ext] ending a removed account's sign-ins failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
  try {
    // Behind an edit of that account under way, which saves one more copy.
    await withAccountConfigLock(harnessId, () => dropBackupsOfRemovedAccounts(dataDir));
  } catch (e) {
    console.warn(`[agetor:claude-ext] deleting the copies of a removed account's settings failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
  try {
    await built?.sessions.closeForHarness(harnessId);
    await store.forgetHarness(harnessId);
    built?.notices.forgetHarness(harnessId);
  } catch (e) {
    console.warn(`[agetor:claude-ext] forgetting an account failed: ${e instanceof Error ? e.name : "unknown error"}`);
  }
}
