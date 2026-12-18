/**
 * The dependency interfaces of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.18). A module of this
 * folder reaches another one only through these, handed to its factory, so each is tested with fakes and assembled once in
 * `index.ts`. Types and the `ExtError` class only, no logic.
 *
 * What goes over the wire is in `src/shared/claude-ext.ts`; the few wire types these interfaces use are re-exported from there.
 */

import {
  extErrorStatus,
  type CensusRecord,
  type ClaudeExtOp,
  type ExtErrorCode,
  type ExtScope,
  type HookEntry,
  type LaunchHoldReason,
  type McpStatusRow,
  type Overview,
  type ParkedAsk,
  type PendingServer,
  type RuleBehavior,
  type SettingsTargetKind,
  type SkillState,
} from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";

export type { CensusRecord, ClaudeExtOp, ExtErrorCode, ExtScope, McpStatusRow, Overview, ParkedAsk, PendingServer };

/** A refusal or failure with the code a route answers. `message` is shown to the user: no secret and no raw output in it. */
export class ExtError extends Error {
  readonly code: ExtErrorCode;
  readonly status: number;
  /** The code's own fields (`ExtErrorExtras`), merged into the error body. */
  readonly extra?: Record<string, unknown>;

  constructor(code: ExtErrorCode, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.name = "ExtError";
    this.code = code;
    this.status = extErrorStatus(code);
    if (extra) this.extra = extra;
  }
}

/** The host cannot be reached now. The session goes on, and so does a sign-in that is open in it. */
export class ConnectionDownError extends ExtError {
  constructor() {
    super("ext-no-session", "The connection to this session is down. Try again in a moment.");
  }
}

/* ── Sessions (session.ts) ──────────────────────────────────────────────── */

/** Whoever answers for a scope: a task's live host, or a short-lived child of the host binary. */
export interface ExtSession {
  kind: "live" | "child";
  purpose?: "manager" | "census";
  harnessId: string;
  taskId?: string;
  cwd: string;
  /** The source repository's real path, under which Claude stores on/off; null in the neutral folder or outside a repository. */
  repoKey: string | null;
  /** Throws `ExtError`. Arguments and results per op: `ClaudeExtOpMap`. */
  call<T = unknown>(op: ClaudeExtOp, args?: unknown, opts?: { timeoutMs?: number }): Promise<T>;
}

export interface ExtSessions {
  /** Throws `ExtError`. */
  get(scope: ExtScope): Promise<ExtSession>;
  /** A child in the neutral folder, purpose `manager`. */
  accountChild(harnessId: string): Promise<ExtSession>;
  /** A child in the neutral folder with no deny-list. The caller closes it. */
  census(harnessId: string): Promise<ExtSession>;
  /** A manager child of another account in the folder of `acting`, with that folder's launch hold; a switch made on a stack's
   *  backup is made on the first account through it (§3.11). */
  childOnAccount(harnessId: string, acting: ExtSession): Promise<ExtSession>;
  /** Live task sessions only. */
  live(filter?: { harnessIds?: string[] }): ExtSession[];
  turnOpen(session: ExtSession): boolean;
  /** At least one finished turn. */
  hasConversation(session: ExtSession): boolean;
  /** A sign-in is open until then; 0 clears it. `owner` tells two sign-ins on one session apart (a server's and the account's):
   *  clearing one leaves the other. Harmless on a session that is closed. */
  holdOpen(session: ExtSession, untilMs: number, owner: "account" | `server:${string}`): void;
  close(session: ExtSession): Promise<void>;
  /** The task's folder may be going: closes the children in it and resolves when their processes have gone. Until `until` settles,
   *  either way, the task gets no session and nothing starts in its folder for it (`ext-no-session`). `until` is not waited for. */
  closeForTask(taskId: string, until: Promise<unknown>): Promise<void>;
  closeForHarness(harnessId: string): Promise<void>;
  /** The configuration these children read has changed: each manager child of the accounts (null: of every account) is not handed
   *  out again, and is closed once nothing is being asked of it and no sign-in is open on it. `except`: the one the change was made in. */
  staleChildren(harnessIds: string[] | null, except?: ExtSession): void;
}

/* ── What may start (launch-hold.ts, approvals.ts, census.ts) ───────────── */

export interface LaunchHold {
  settings: { disabledMcpjsonServers?: string[]; deniedMcpServers?: { serverName: string }[] };
  /** Start no MCP server but the ones given with `--mcp-config`. */
  strict: boolean;
  pending: PendingServer[];
  reason?: LaunchHoldReason;
}

/** One entry of one `.mcp.json` on the path, with Agetor's decision about it. */
export interface ClassifiedEntry {
  folder: string;
  /** Null when the repository lookup failed; the entry is then pending and cannot be decided on. */
  fileKey: string | null;
  name: string;
  entry: unknown;
  fingerprint: string;
  state: "approved" | "rejected" | "pending-new" | "pending-changed";
}

export interface Approvals {
  /**
   * Always read anew, except with `recentMs`: then a read that ended less than that ago, or one under way, may answer. Only for
   * showing something, never for deciding what may start.
   */
  chainFor(cwd: string, harness: Harness, o?: { recentMs?: number }): Promise<ClassifiedEntry[] | "unknown">;
  approve(scope: ExtScope, a: { name: string; folder: string; fingerprint: string }): Promise<void>;
  reject(scope: ExtScope, a: { name: string; folder: string; fingerprint: string }): Promise<void>;
  /** `waiting`: one key per approved definition that would change a cached conversation's tools. */
  reconcileSession(s: ExtSession, o: { userAsked: boolean }): Promise<{ waiting: string[] }>;
  /** Before every reload Agetor starts. */
  guardSession(s: ExtSession): Promise<void>;
  /** The only way Agetor reconnects a server. Throws `ext-changed` for a definition that is not approved. */
  guardedReconnect(s: ExtSession, name: string): Promise<void>;
  mayEnable(s: ExtSession, name: string): Promise<boolean>;
  /** The files may have changed: no read from before this answers a `recentMs` any more. */
  forgetRecent(): void;
}

export interface Census {
  stored(harnessId: string): Promise<CensusRecord | null>;
  /** One at a time per account. */
  run(harnessId: string): Promise<CensusRecord>;
  /**
   * True: this session runs without a plugin's server because a connector has its address, so "Restart session" helps. Whether
   * the record knew of it already does not matter. One that is new is added to the record. Also true when the user's pick names a
   * connector this session runs for a plugin's server it dropped; a pick taken back counts no more.
   */
  noteLiveStatus(s: ExtSession, rows: McpStatusRow[]): Promise<boolean>;
  /** The task has a new process, or is gone: what was worked out for its session before says nothing about it. */
  forgetSession(taskId: string): void;
  /** Null takes the user's pick for that server back. */
  pick(harnessId: string, server: string, connector: string | null): Promise<void>;
  scheduleRefresh(harnessId: string): void;
}

/* ── Claude's files and its CLI (config-read.ts, claude-cli.ts, settings-edit.ts) ── */

export interface ConfigRead {
  /** Every `.mcp.json` from `cwd` up to `/`. `unknown` when one of them could not be read. */
  readProjectMcpChain(cwd: string): Promise<{ folder: string; servers: Record<string, unknown> }[] | "unknown">;
  /**
   * The worktree's root and the main checkout; null outside a repository or on a git error. `bare`: `main` is a bare
   * repository. It stays the key of trust and approvals, but it has no checkout, so the folder of the `local` settings
   * target is `top` then, never `main`.
   */
  resolveRepoRoots(cwd: string): Promise<{ top: string; main: string; bare: boolean } | null>;
  readClaudeOwnApprovals(harness: Harness, roots: { main: string | null; cwd: string }): Promise<{ approved: Set<string>; rejected: Set<string> }>;
  readPluginServersOnDisk(harness: Harness, cwd?: string): Promise<{ plugin: string; server: string; url?: string }[]>;
  /** The stored entry with its secrets, for the merge of an edit only. Never sent or logged. */
  readStoredServer(harness: Harness, scope: string, name: string, cwd?: string): Promise<unknown | null>;
}

export interface ClaudeCli {
  /**
   * Runs one `claude` subcommand for an account. `secrets` are removed from `message` and `text`, which are safe to show.
   * `text`: what a command that worked printed, when `args` asks for no `--json`; `message` is a short version of it.
   * `unknown`: the command ran but nobody saw how it ended (it was stopped at the time limit or by a closing folder, or printed
   * more than is read), so it may have made its change. Never set for one that could not start.
   */
  run(harness: Harness, a: {
    args: string[]; stdin?: string; env?: Record<string, string>; cwd?: string; secrets?: string[];
    /** Puts back what an earlier step of the same `during` took away: it runs also when a closing folder has ended that step. */
    restores?: boolean;
  })
    : Promise<{ ok: boolean; exitCode: number; json?: any; message: string; text?: string; unknown?: true }>;
}

/** What keeps a `claude` command from writing into a worktree that is being removed, which would bring the folder back. */
export interface CliFolders {
  /** Several commands that belong together (an edit removes an entry and adds it again): `closeFolder` waits for all of them.
   *  `undefined`: they belong to no task's folder. Throws `ext-no-session` when the folder is being closed. */
  during<T>(folder: string | undefined, work: () => Promise<T>): Promise<T>;
  /** The folder is about to be removed: no new work starts in it until `until` settles, either way. Resolves when what is under
   *  way has ended; what takes too long is stopped. `until` is not waited for. */
  closeFolder(folder: string, until: Promise<unknown>): Promise<void>;
}

/**
 * A settings file to read or edit. An edit of `user` goes through `AccountWrite`, so a backup account's id lands on its stack's
 * first account. `own` is the file of exactly that account, under its own lock and never copied: what a stack's backup holds of
 * its own. `folder` is the main checkout for `local` (the checkout itself when the repository is bare), and the worktree's root for the other two.
 */
export type SettingsTarget =
  | { kind: Extract<SettingsTargetKind, "user" | "own">; harnessId: string }
  | { kind: Exclude<SettingsTargetKind, "user" | "own">; folder: string };

/** The typed edits; there is no generic write. An update or remove carries the stored entry it expects, unredacted. */
export type SettingsEditOp =
  | { kind: "rule-add" | "rule-remove"; behavior: RuleBehavior; rule: string }
  | { kind: "folder-add" | "folder-remove"; folder: string }
  | { kind: "skill-state"; name: string; state: SkillState }
  | { kind: "hook-add"; entry: HookEntry }
  | { kind: "hook-update"; expect: HookEntry; next: HookEntry }
  | { kind: "hook-remove"; expect: HookEntry };

export interface SettingsEdit {
  /** `copied`: every account the change is for has it now. False when the stack's copy was refused, failed, or left settings alone. */
  edit(target: SettingsTarget, edit: SettingsEditOp): Promise<{ backupId: string | null; changed: boolean; copied: boolean }>;
  undo(backupId: string): Promise<void>;
  /** `json` is null when the file exists and is not strict JSON. */
  /** `linked`: read through a link, so it is shown and never edited (`ext-settings-symlink`). */
  read(target: SettingsTarget): Promise<{ exists: boolean; json: Record<string, unknown> | null; path: string; linked?: true }>;
}

/* ── Other sessions and accounts (notices.ts, propagate.ts, account-write.ts) ── */

export interface Notices {
  overview(taskId: string): Promise<Overview>;
  /** Seen servers, attention, the census and hold violations, from one status read. */
  noteStatus(s: ExtSession, rows: McpStatusRow[]): Promise<void>;
  setRestart(taskId: string, reason: Overview["restart"]): void;
  /** Schedules the one status read 5 s after a launch. */
  sessionLaunched(taskId: string): void;
  /** Sends `claude_ext_changed`, only when an overview changed. */
  changed(harnessId: string, taskId?: string): void;
}

/** What the Claude driver knows about requests that arrived with no open run. */
export interface DriverView {
  parkedAsksOf(taskId: string): ParkedAsk[];
  answerParkedAsk(taskId: string, id: string, answer: unknown): Promise<void>;
}

export type ExtChange =
  /**
   * `reconnect`: servers whose definition was edited. A reload alone keeps the old one running, so each is reconnected after it.
   * `own`: made in the asked account's own file (a stack's backup, under its own lock and never copied), so only its sessions take it.
   */
  | { kind: "config"; reconnect?: string[]; own?: true }
  | { kind: "skills" }
  | { kind: "settings" }
  | { kind: "approval" }
  | { kind: "auth"; name: string }
  /** `key`: the repository (`ExtSession.repoKey`) the switch is stored under. */
  | { kind: "toggle"; name: string; enabled: boolean; key: string };

/** Called after `AccountWrite` has returned. The answer is about the acting session. */
export type AfterChange = (harnessId: string, change: ExtChange, acting?: ExtSession)
  => Promise<{ waiting: number; held: boolean }>;

export interface AccountWrite {
  /** Runs `fn` under the write account's lock, then mirrors the stack. All accounts are harness ids. */
  <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>): Promise<T>;
  /**
   * Throws `ext-stack-replaces` when the copy that follows a change on this account's stack would take something away that only
   * another account of it has, and the request did not accept exactly that (`account-write.ts`, `withAcceptedReplacements`). A
   * change that goes through this function asks it by itself, before `fn`. Call it first where something is changed before.
   */
  check(harnessId: string): Promise<void>;
  /** As the plain call, with whether the copy to the stack's other accounts was made. True when there is nobody to copy to. */
  withCopy<T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>)
    : Promise<{ result: T; copied: boolean }>;
}

/**
 * Records the stack mirror as the owner of an on/off entry Agetor itself wrote on a backup account, so a later switch on the
 * first account removes it there too.
 */
export type ClaimServerSwitch = (harnessId: string, repoKey: string, name: string) => Promise<void>;
