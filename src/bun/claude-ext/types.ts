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
  type StackReplacement,
} from "../../shared/claude-ext.ts";
import type { Harness } from "../../shared/types.ts";
import type { RepoLookup } from "../claude-trust.ts";
import type { ReplacedOriginal } from "../harness-mirror.ts";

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
  /**
   * The source repository's real path, under which Claude stores on/off; null in the neutral folder, outside a repository, and
   * while it is not known (`repoUnknown`).
   */
  repoKey: string | null;
  /** git could not say which repository the folder belongs to: `repoKey` null does not mean that there is none. */
  repoUnknown?: boolean;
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

/** What git answered about a folder, for one decision that reads the files more than once (`chainFor`). Begins empty. */
export interface AskedRepo {
  repo?: RepoLookup;
  at?: number;
}

export interface Approvals {
  /**
   * Always read anew, except with `recentMs`: then a read that ended less than that ago, or one under way, may answer. Only for
   * showing something, never for deciding what may start. `taskId`: the task whose folder it is, by which its repository is known
   * also where git cannot say it now (`ConfigRead.resolveRepoRoots`). `asked`: the same object at each read of one decision, so git
   * is not asked again about the folder for some seconds. The files and the answers are read anew each time.
   */
  chainFor(cwd: string, harness: Harness, o?: { recentMs?: number; taskId?: string; asked?: AskedRepo }): Promise<ClassifiedEntry[] | "unknown">;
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
   * The repository of a folder, why it certainly has none, or `unknown`: git could not say (`RepoLookup` in `claude-trust.ts`).
   * With `bare`, `main` is a bare repository. It stays the key of trust and approvals, but it has no checkout, so the folder of
   * the `local` settings target is `top` then, never `main`.
   *
   * `known`: where git cannot say it now, what it said before about this folder, or about the one `taskId`'s worktree was cut
   * from (`known-repos.ts`), with `recalled`. For whoever looks up what is already stored for the repository. It proves nothing
   * about the folder there now, so nothing may be granted by a name alone on it. `evenBroken`: also where the folder's `.git`
   * names nothing now. Only for approvals; every other place goes by what git says then.
   */
  resolveRepoRoots(cwd: string, o?: { known?: boolean; evenBroken?: boolean; taskId?: string }): Promise<RepoLookup>;
  readClaudeOwnApprovals(harness: Harness, roots: { main: string | null; cwd: string }): Promise<{ approved: Set<string>; rejected: Set<string> }>;
  readPluginServersOnDisk(harness: Harness, cwd?: string, taskId?: string): Promise<{ plugin: string; server: string; url?: string }[]>;
  /**
   * The stored entry with its secrets, for the merge of an edit only. Never sent or logged. Null: there is none. Throws when that
   * could not be told. `repo`: for `local`, the key Claude files the folder's servers under, where the caller knows it: the main
   * checkout of its repository, or the folder itself outside one. Without it git is asked.
   */
  readStoredServer(harness: Harness, scope: string, name: string, cwd?: string, repo?: string): Promise<unknown | null>;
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
  /** `clears`: the stack's backup account whose own switch of this skill the caller takes out right after (`AccountWriteOptions.settled`). */
  | { kind: "skill-state"; name: string; state: SkillState; clears?: string }
  | { kind: "hook-add"; entry: HookEntry }
  | { kind: "hook-update"; expect: HookEntry; next: HookEntry }
  | { kind: "hook-remove"; expect: HookEntry };

export interface SettingsEdit {
  /** `copied`: every account the change is for has it now. False when the stack's copy was refused, failed, or left settings alone. */
  edit(target: SettingsTarget, edit: SettingsEditOp): Promise<{
    backupId: string | null;
    changed: boolean;
    copied: boolean;
    /** `CopyOutcome.kept` and `note`, when the change was made on a stack's first account and the copy did not bring all of it. */
    kept?: StackReplacement[];
    note?: string;
  }>;
  /** What the copy did, for an undo of the stack's first account; `stacked` false for any other file. */
  undo(backupId: string): Promise<CopyOutcome>;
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

/**
 * What a change made by a `claude` command (or any write the gate cannot watch) will do to the first account's files, for the
 * stack gate to judge the files as the change leaves them, before the command runs (R2-M1). Each function is applied to a copy of
 * that file as it holds now and returns the document after the change; null leaves it as it is. A key the change creates is set,
 * a key it takes away is deleted. A plugin registry is given as a backup would read it (its paths rewritten): an install record
 * whose content only `claude` knows is predicted by any value, since a backup's own record is named by its own value.
 */
export interface PredictedChange {
  "settings.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  ".claude.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  "plugins/installed_plugins.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
  "plugins/known_marketplaces.json"?: (doc: Record<string, unknown>) => Record<string, unknown> | null;
}

export interface AccountWriteOptions {
  /** What the change will do to the first account's files; without it the gate judges them as they are. */
  predict?: PredictedChange;
  /**
   * What else the change writes on the first account, as the mirror names it: an allowlist entry or merged file
   * (`plugins/installed_plugins.json`, `plugins/cache`), a folder inside an entry (`skills/notes`), or one key of a merged file
   * (`leftOutKey`: `plugins/installed_plugins.json:plugins.p@m`). With `predict` (and a `withSettingsChange` change, which writes
   * `settings.json`), the copy that follows brings only these files, and only what it leaves out of them counts as not copied.
   * Neither given: the whole mirror runs, and everything it leaves out counts. Empty, with no `predict` and no settings change:
   * nothing on the account changes (a repository's own file), so nothing is gated or copied, and the answer says nothing of a
   * copy (`CopyOutcome.stacked` false). The gate asks about exactly what the copy brings: a change whose key cannot be
   * predicted names its whole file here.
   */
  touched?: string[];
  /**
   * The undo of a change: that change's `CopyOutcome.replaced`. Each of these entries goes back to the backup's own value, or of
   * one with `parts` only those, also when the first account has a value for it, while the backup still holds exactly what the
   * copy wrote there. Nobody is asked about it; it is the backup's own afterwards, so the next change that would replace it asks.
   * An entry of a file the copy does not bring is left out.
   */
  giveBack?: readonly ReplacedOriginal[];
  /**
   * Asked once the change has run: "had" or "nothing-newer" says that the write account had it already. The copy still follows,
   * for another account may lack it, and the answer then says who had it and who got it (`CopyOutcome.wrote`). "nothing-newer" is
   * an update that found nothing: what the person agreed to was a newer version in place of another account's own entry, and
   * there is none, so an account that would lose something of its own keeps it and is named.
   */
  unchanged?(): false | "had" | "nothing-newer";
  /**
   * Runs under the write account's lock before the question about the other accounts, and throws when the change is certain to be
   * refused: nobody is asked to agree to a change that cannot be made.
   */
  refuses?(ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }): Promise<void>;
  /** Entries of another account the caller takes out itself right after this change: the answer does not call them kept or back. */
  settled?: readonly Pick<StackReplacement, "harnessId" | "kind" | "text">[];
}

export type { ReplacedOriginal };

/** What the copy that follows a change did. */
export interface CopyOutcome {
  /** True when every other account of the stack has the change now, or when there is nobody to copy to. */
  copied: boolean;
  /** True when the write account is in a stack of two or more: only then do `copied`, `kept` and `note` go into an answer. */
  stacked: boolean;
  /**
   * Entries another account kept of its own: left out by the copy, kept because the change took away a key that account has of
   * its own (also one it had set to the stack's value itself), or held because nobody accepted their replacement (or it could
   * only be seen once the change was made). What an account did not get although it has nothing of its own there is only in `note`.
   */
  kept: StackReplacement[];
  /**
   * What the person should know about the other accounts, in sentences: which did not get the change and what each kept or
   * lacks. Also when `copied` is true, for what an account got back of its own, could not get back, or has saved for later.
   */
  note?: string;
  /**
   * The stack's other accounts that have the change (harness ids), as the stack was when it was copied; absent for none. `copied`
   * names nobody: an account can have left the stack, or the stack can be gone, since the change was asked for.
   */
  reached?: string[];
  /** The ones of them in which the copy changed what the change is about; absent for none. One not in it had the same before. */
  wrote?: string[];
  /** The accounts in which the copy put the stack's value over one of their own, also of something else than the change; absent for none. */
  overwrote?: string[];
  /**
   * The backups' own entries this change's copy saved and replaced, and those where the backup had set the very value the change
   * brought, so that an undo leaves it there; absent when there are none. It does not say that a file was written (`wrote`, `overwrote`).
   * Names and hashes, no values, as JSON: what keeps the way back of a change stores it, and gives it to the undo (`AccountWriteOptions.giveBack`). Not part of
   * an answer.
   */
  replaced?: ReplacedOriginal[];
}

export interface AccountWrite {
  /** Runs `fn` under the write account's lock, then mirrors the stack. All accounts are harness ids. */
  <T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions): Promise<T>;
  /**
   * Throws `ext-stack-replaces` when the copy that follows a change on this account's stack would take something away that only
   * another account of it has, and the request did not accept exactly that (`account-write.ts`, `withAcceptedReplacements`). A
   * change that goes through this function asks it by itself, before `fn`. Call it first where something is changed before,
   * with the same `opts` the account write will be given: the question is about what that copy brings. The account write of the
   * same request with the same `predict` object (and `touched`) then asks nothing again: what is new under its lock holds the
   * copy instead, for something may already have changed.
   */
  check(harnessId: string, opts?: AccountWriteOptions): Promise<void>;
  /** As the plain call, with what the copy to the stack's other accounts did. */
  withCopy<T>(harnessId: string, fn: (ctx: { writeAccount: string; members: string[]; mirrorsSettings: boolean }) => Promise<T>, opts?: AccountWriteOptions)
    : Promise<{ result: T } & CopyOutcome>;
}

/**
 * Records the stack mirror as the owner of an on/off entry Agetor itself wrote on a backup account, so a later switch on the
 * first account removes it there too. `enabled` is what the server was switched to: the opposite entry is never claimed.
 */
export type ClaimServerSwitch = (harnessId: string, repoKey: string, name: string, enabled: boolean) => Promise<void>;
