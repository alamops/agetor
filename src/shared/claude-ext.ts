/**
 * The shared contract of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3): the host's op table,
 * every route's request and response, the error codes, and the one implementation of redaction.
 *
 * Used by the host, the core, the CLI and the webview, so it has no runtime import. Paste and slash-command parsers are in
 * `claude-ext-parse.ts`; the core's own dependency interfaces are in `src/bun/claude-ext/types.ts`.
 *
 * Names, descriptions, errors and paths in these types come from Claude's files, plugins and marketplaces: untrusted text.
 * The CLI prints them through `terminal-text.ts`.
 */

import type { AvailableCommand } from "./types.ts";

/** The `claude` version every fact this feature rests on was measured on. It gates one thing: holding a project server at launch. */
export const EXT_MIN_CLAUDE = "2.1.348";

/** The page the manager links to when `claude mcp add --web` fails. */
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";

/* ── Scopes ─────────────────────────────────────────────────────────────── */

/** Who a request is about: exactly one of a task and a harness (an account). On the wire, the query parameter `task` or `harness`. */
export type ExtScope = { task: string } | { harness: string };

/** Where a change is stored: "All my projects", "Only me, this repository", "Shared with the project". */
export type ExtConfigScope = "user" | "local" | "project";

/**
 * A settings file. `local` is the main checkout's `.claude/settings.local.json` (every add goes there), `local-worktree` the
 * worktree's own copy (listed, and edited only where an entry is already there: Claude reads both), `project` the working
 * folder's `.claude/settings.json`. `own` is the `settings.json` of the asked account itself when it is a backup of a stack:
 * what it holds and the stack's first account does not. It is listed and an entry can be changed or taken out there; nothing is
 * added to it, because a change made for a stack goes to its first account.
 */
export type SettingsTargetKind = ExtConfigScope | "local-worktree" | "own";

/* ── Manager window ─────────────────────────────────────────────────────── */

export const MANAGER_TABS = ["servers", "plugins", "skills", "permissions", "hooks", "account"] as const;
export type ManagerTab = (typeof MANAGER_TABS)[number];

/** What a slash command asked for. The manager pre-fills a confirmation from it and never acts by itself. */
export type ManagerIntent = "reconnect" | "enable" | "disable" | "install" | "marketplace-add" | "login" | "reload";

export interface ManagerSlashTarget {
  tab: ManagerTab;
  /** The row to bring into view: a server or plugin name as the user typed it, which may match nothing. */
  focus?: string;
  intent?: ManagerIntent;
  /** What the intent acts on when it is not a listed row: a plugin id to install, a marketplace source to add. */
  argument?: string;
}

/** The slash commands the manager answers, as rows for a Claude task's `/` list. `managerSlashTarget` opens each one. */
export const MANAGER_SLASH_COMMANDS: readonly AvailableCommand[] = [
  { name: "/mcp", description: "Manage MCP servers and connectors", source: "builtin", kind: "command" },
  { name: "/plugin", description: "Manage plugins and marketplaces", source: "builtin", kind: "command" },
  { name: "/skills", description: "Manage skills", source: "builtin", kind: "command" },
  { name: "/permissions", description: "Manage permission rules and extra folders", source: "builtin", kind: "command" },
  { name: "/hooks", description: "Manage hooks", source: "builtin", kind: "command" },
  { name: "/status", description: "Show the account and session status", source: "builtin", kind: "command" },
  { name: "/login", description: "Sign in to the Claude account", source: "builtin", kind: "command" },
  { name: "/reload-plugins", description: "Reload plugins, skills and MCP servers", source: "builtin", kind: "command" },
];

/* ── Hook events ────────────────────────────────────────────────────────── */

/**
 * Every hook event, in Claude's lifecycle order. Copied from `HOOK_EVENTS` in the installed SDK's `sdk.d.ts`
 * (`@anthropic-ai/claude-agent-sdk` 0.3.337); `claude-ext.test.ts` compares the two. Used only when no session answers with
 * its own catalog.
 */
export const HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "Notification",
  "UserPromptSubmit",
  "UserPromptExpansion",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
  "PreModelSwitch",
  "PostModelSwitch",
  "PermissionRequest",
  "PermissionDenied",
  "Setup",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "Elicitation",
  "ElicitationResult",
  "ConfigChange",
  "WorktreeCreate",
  "WorktreeRemove",
  "InstructionsLoaded",
  "CwdChanged",
  "FileChanged",
  "DirectoryAdded",
  "MessageDisplay",
  "PreSkillShellCommand",
] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

/** One event the hook form offers. `summary` is empty in the static list. */
export interface HookEventInfo {
  name: string;
  summary: string;
  supportsMatcher: boolean;
}

/** Events Claude's documentation lists as always firing, with no matcher. */
const HOOK_EVENTS_WITHOUT_MATCHER: ReadonlySet<string> = new Set<HookEventName>([
  "UserPromptSubmit",
  "PostToolBatch",
  "Stop",
  "TeammateIdle",
  "TaskCreated",
  "TaskCompleted",
  "WorktreeCreate",
  "WorktreeRemove",
  "CwdChanged",
  "MessageDisplay",
]);

/**
 * The static catalog, for a hook form with no session to ask. An event whose matcher support is not documented is marked as
 * having one: a matcher field too many is harmless, one too few would hide an option.
 */
export const HOOK_EVENT_CATALOG: readonly HookEventInfo[] = HOOK_EVENTS.map((name) => ({
  name,
  summary: "",
  supportsMatcher: !HOOK_EVENTS_WITHOUT_MATCHER.has(name),
}));

/* ── MCP definitions ────────────────────────────────────────────────────── */

/** A program Claude starts. Keys this type does not name are kept as they are. */
export interface McpStdioDefinition {
  type?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface McpRemoteDefinition {
  type: "http" | "streamable-http" | "sse" | "ws";
  url: string;
  headers?: Record<string, string>;
  /** `clientId` and `callbackPort` are stored here; the client secret never is (Claude keeps it in its credential store). */
  oauth?: { clientId?: string; callbackPort?: number; [key: string]: unknown };
  [key: string]: unknown;
}

/** A server as `claude mcp add-json` takes it and `.mcp.json` holds it. */
export type McpServerDefinition = McpStdioDefinition | McpRemoteDefinition;

/** What `redactMcpConfig` returns for a config of any shape: safe to send, log and show. */
export type RedactedMcpConfig = Record<string, unknown>;

/* ── Host ops (§3.4) ────────────────────────────────────────────────────── */

export const CLAUDE_EXT_OPS = [
  "capabilities",
  "status",
  "toggle",
  "reconnect",
  "auth-start",
  "auth-callback",
  "auth-clear",
  "dynamic-add",
  "dynamic-remove",
  "hold",
  "reload-plugins",
  "reload-skills",
  "skills",
  "rules",
  "hooks",
  "info",
  "login-start",
  "login-code",
  "login-wait",
] as const;
export type ClaudeExtOp = (typeof CLAUDE_EXT_OPS)[number];

/** Why the host did not do an op. `unsupported`: this `claude` or this host mode has no such request. `busy`: a turn runs. */
export type ClaudeExtOpError = "unsupported" | "busy" | "no-session" | "invalid" | "failed";

/** Arguments and result of every op, shared by the host and the core. An op with no arguments takes `undefined`; one with nothing to say answers `null`. */
export interface ClaudeExtOpMap {
  capabilities: { args: undefined; result: CapabilitiesResult };
  status: { args: undefined; result: McpStatusRow[] };
  toggle: { args: { name: string; enabled: boolean }; result: null };
  reconnect: { args: { name: string }; result: null };
  "auth-start": { args: { name: string }; result: AuthStartResult };
  "auth-callback": { args: { name: string; url: string }; result: null };
  "auth-clear": { args: { name: string }; result: null };
  /** `definition` is the approved entry as written in the file. It stays in the host's set when the connect fails. */
  "dynamic-add": { args: { name: string; definition: McpServerDefinition; fingerprint: string }; result: { connected: boolean; error?: string } };
  "dynamic-remove": { args: { name: string }; result: null };
  /** Replaces the running session's hold list, and adds every name to `CapabilitiesResult.held`. */
  hold: { args: { disabledMcpjsonServers: string[] }; result: null };
  /** `refuseIfBusy`: Claude refuses the reload once a turn has started (`reload_plugins_busy`), so it can wait for the next idle moment. */
  "reload-plugins": { args: { holdOnCacheImpact: boolean; refuseIfBusy?: boolean }; result: ReloadPluginsResult };
  "reload-skills": { args: undefined; result: { count: number } };
  skills: { args: undefined; result: SkillsOpResult };
  rules: { args: undefined; result: RulesOpResult };
  hooks: { args: undefined; result: HooksOpResult };
  info: { args: undefined; result: InfoOpResult };
  "login-start": { args: undefined; result: { manualUrl: string; automaticUrl: string } };
  "login-code": { args: { code: string; state: string }; result: null };
  "login-wait": { args: undefined; result: { done: boolean } };
}
export type ClaudeExtOpArgs<O extends ClaudeExtOp> = ClaudeExtOpMap[O]["args"];
export type ClaudeExtOpResult<O extends ClaudeExtOp> = ClaudeExtOpMap[O]["result"];

/** Why a session was started with no MCP servers but a pipeline step's own. */
export type StrictReason = "unreadable" | "claude-too-old" | "error";
/** Why a launch hold is not the ordinary one. `switched-off` is the kill switch: nothing is held. */
export type LaunchHoldReason = StrictReason | "switched-off";

/** What the host was launched with and runs now, so a core that restarted has nothing to remember. No definition is in it. */
export interface CapabilitiesResult {
  ops: Record<ClaudeExtOp, boolean>;
  claudeVersion: string | null;
  launch: {
    disabledMcpjsonServers: string[];
    deniedMcpServers: { serverName: string }[];
    strict: boolean;
    reason?: LaunchHoldReason;
  };
  /** Servers connected live with `dynamic-add`. */
  dynamic: { name: string; fingerprint: string }[];
  /** The launch list plus every name a later `hold` carried. A name is never removed while the host lives. */
  held: string[];
  /** The list the last `hold` op sent, which replaced the one before it; null when none was sent. */
  hold: string[] | null;
}

export type McpConnectionStatus = "connected" | "failed" | "needs-auth" | "pending" | "disabled";

/**
 * One server as a session reports it, after redaction (`redactMcpStatus`). A server held at launch and a denied connector are
 * absent, not listed as disabled. One connected live has scope `dynamic`.
 */
export interface McpStatusRow {
  name: string;
  status: McpConnectionStatus;
  /** Claude's word: user, local, project, dynamic, claudeai, managed, … */
  scope?: string;
  /** Claude's word for where the definition came from; `plugin` for a plugin's server. Absent on an older `claude`. */
  source?: string;
  error?: string;
  serverInfo?: { name: string; version: string };
  config?: RedactedMcpConfig;
  /** Tool names, once connected. */
  tools?: string[];
}

export interface AuthStartResult {
  /** Absent when the server is signed in already (`requiresUserAction` is false then). */
  authUrl?: string;
  /** False for a claude.ai connector: nothing tells Claude the browser step ended, so the user says so. */
  callbackExpected: boolean;
  requiresUserAction: boolean;
}

/** What applying a held reload would change in the conversation's tool list. */
export interface CacheImpact {
  serversAdded: string[];
  serversRemoved: string[];
  lspToolChange: string | null;
}

export interface ReloadPluginsResult {
  /** True: nothing was applied, because it would cost the cached conversation. */
  held: boolean;
  cacheImpact?: CacheImpact;
  errorCount: number;
  servers: McpStatusRow[];
}

export type SkillState = "on" | "off" | "user-invocable-only" | "name-only";

export interface SkillsOpResult {
  skills: {
    name: string;
    display_name?: string;
    description?: string;
    source: string;
    tokens?: number;
    state: SkillState;
    advertised?: boolean;
  }[];
}

export type RuleBehavior = "allow" | "ask" | "deny";

export interface RulesOpResult {
  state: {
    rules: {
      behavior: RuleBehavior;
      source: string;
      rule: string;
      /** One sentence in parts; `emphasis` is the part Claude's own screen prints bold. */
      description?: { prefix?: string; emphasis?: string; suffix?: string };
      editability?: unknown;
    }[];
    /** The source given for a folder is not reliable: read it from the files. */
    workspaceDirectories: { path: string; source: string }[];
    originalCwd: string;
    managedOnly: boolean;
    fileReach?: unknown;
  };
}

export interface HooksOpResult {
  events: { name: string; summary: string; supportsMatcher: boolean; hookCount?: number }[];
  hooks: {
    event: string;
    matcher: string;
    source: string;
    sourceLabel: string;
    pluginName?: string;
    type: string;
    displayText: string;
    commandText: string;
    /** Hooks are switched off: it is listed and does not run. */
    disabled?: boolean;
    editable?: { matcher: string; config: Record<string, unknown> };
  }[];
  eventCatalog: HookEventInfo[];
  /** `policyHookCount`: how many hooks the organization's managed settings define. */
  policy?: { disabledByPolicy?: boolean; managedOnly?: boolean; pluginOnly?: boolean; allDisabled?: boolean; policyHookCount?: number };
}

/** A titled block of label and value lines, shown as Claude gives it. */
export interface StatusSection {
  title: string;
  rows: { label: string; value: string }[];
}

export interface ClaudeAccountInfo {
  email?: string;
  organization?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
  apiProvider?: string;
}

export interface InfoOpResult {
  sections: StatusSection[];
  account: ClaudeAccountInfo;
}

/* ── Errors (§3.13) ─────────────────────────────────────────────────────── */

/** Every code a `/claude-ext` route answers with, and its HTTP status. */
const EXT_ERROR_STATUS = {
  invalid: 400,
  "not-found": 404,
  /** The task's host is from an older build: "Restart session". */
  "ext-unsupported": 409,
  /** This `claude` does not know the request. */
  "ext-cli-too-old": 409,
  /** The same, for a sign-in request. */
  "ext-signin-unsupported": 409,
  /** The session ended, or its child died, before it answered. */
  "ext-no-session": 503,
  /** A turn is open. */
  "ext-busy": 409,
  /** A reload was not applied, because it would cost the cached conversation: the user chooses (`/claude-ext/session/apply`). */
  "ext-held": 409,
  "ext-not-trusted": 409,
  /** The server is switched off. */
  "ext-server-off": 409,
  /** The request was lost or timed out: the change may or may not have applied. Never resend it; read again. */
  "ext-not-confirmed": 504,
  /** The definition or entry is not the one the caller saw. */
  "ext-changed": 409,
  /** An install wants a command confirmed. */
  "ext-confirm-command": 409,
  /** The copy to a stack's other accounts would take away something only they have. Nothing was changed: the user is asked first. */
  "ext-stack-replaces": 409,
  /** A `claude` command failed; `error` is Claude's own message, scrubbed. */
  "ext-claude-failed": 502,
  "ext-settings-unparsable": 409,
  "ext-settings-conflict": 409,
  "ext-settings-symlink": 409,
} as const;

/**
 * Something one account of a stack has of its own, which the copy that follows a change would replace by what the stack's first
 * account has. `text` is the entry as it is shown: `deny Bash(rm:*)`, a folder, a hook on one line, a skill's name.
 */
export interface StackReplacement {
  harnessId: string;
  /** The account's name. */
  label: string;
  kind: "rule" | "folder" | "hook" | "setting" | "skill";
  text: string;
}

/**
 * The query parameter that repeats a change after `ext-stack-replaces`, with that answer's `accept`. It accepts exactly the list
 * that was shown: one that has changed since is asked about again. Every route that changes something takes it.
 */
export const ACCEPT_REPLACE_PARAM = "acceptReplace";

export type ExtErrorCode = keyof typeof EXT_ERROR_STATUS;
export const EXT_ERROR_CODES = Object.keys(EXT_ERROR_STATUS) as readonly ExtErrorCode[];

export function extErrorStatus(code: ExtErrorCode): number {
  return EXT_ERROR_STATUS[code];
}

/** The fields a code carries beside `error` and `code`. A code not named here carries none. */
export interface ExtErrorExtras {
  "ext-cli-too-old": { needs: string; version: string | null };
  /** `terminal`: offer a terminal on this account instead. */
  "ext-signin-unsupported": { terminal: true };
  "ext-held": { cacheImpact?: CacheImpact };
  /** `hash` goes back as `acceptCommand`, which accepts exactly this command. */
  "ext-confirm-command": { command: string; hash: string };
  "ext-stack-replaces": { replaces: StackReplacement[]; accept: string };
  /** `link` only on `/claude-ext/connectors`: the page where the user can add the connector by hand. */
  "ext-claude-failed": { link?: string };
  "ext-settings-unparsable": { path: string };
  "ext-settings-conflict": { path: string };
  "ext-settings-symlink": { path: string };
}

/** The body of every failed `/claude-ext` request; narrowing on `code` gives that code's extra fields. */
export type ExtErrorBody = {
  [C in ExtErrorCode]: { error: string; code: C } & (C extends keyof ExtErrorExtras ? ExtErrorExtras[C] : unknown);
}[ExtErrorCode];

/* ── Shared response parts ──────────────────────────────────────────────── */

/** `202`: the work continues. Poll `GET /claude-ext/jobs/:id`, or wait for the `claude_ext_changed` event and read it then. */
export interface ExtPending {
  pending: true;
  jobId: string;
}

/** A route that can run long answers its result within 1.5 s, or `ExtPending`. */
export type ExtReply<T> = T | ExtPending;

export function isExtPending(reply: unknown): reply is ExtPending {
  return typeof reply === "object" && reply !== null && (reply as { pending?: unknown }).pending === true
    && typeof (reply as { jobId?: unknown }).jobId === "string";
}

/** `GET /claude-ext/jobs/:id`. A job is kept ten minutes after it ends, then is `not-found`. */
export type ExtJob<T = unknown> =
  | { state: "running" }
  | { state: "done"; result: T }
  | { state: "failed"; status: number; error: ExtErrorBody };

export interface ExtOk {
  ok: true;
}

/** A change that was stored, and what is left to do in running sessions. */
export interface ExtChangeResult extends ExtOk {
  /** Changes the asking session has not taken yet: at its turn's end, or after `/claude-ext/session/apply`. */
  waiting: number;
  /** The stored change waits for the user's choice, because taking it costs the cached conversation ("Apply now" / "From the next session"). */
  held: boolean;
  /**
   * The change was made, and something about it is left for the user to know. Also with `mirrored: true`: what another account
   * of the stack got back of its own.
   */
  note?: string;
  /** `false`: it was so already (nothing newer to update to, a switch that stood that way), and nothing was changed. */
  changed?: boolean;
  /**
   * Set by a change made on a stack's first account and copied to the others: true only when every account of the stack has
   * the change now. False when the copy left something of it out, was held or failed; `kept` and `note` then say what.
   * Absent for a change no stack copy follows (an account in no stack, a repository's file, a backup's own entry).
   */
  mirrored?: boolean;
  /** With `mirrored: false`: the entries another account of the stack kept of its own, because the copy left them out or was held.
   *  What an account lacks, with nothing of its own there, is only in `note`. */
  kept?: StackReplacement[];
}

/** An undo: what the copy to the stack's other accounts did after it, as for any stack change (`mirrored`, `kept`, `note`). */
export type SettingsUndoResponse = ExtOk & Pick<ExtChangeResult, "mirrored" | "kept" | "note">;

/** An edit of a settings file: a rule, folder, hook or skill switch. */
export interface ExtSettingsResult extends ExtChangeResult {
  /** False only when no account was changed. In a stack the first account can have had it already while another one got it now. */
  changed: boolean;
  /** For `/claude-ext/settings/undo`; null when there is nothing to undo. */
  backupId: string | null;
  /** The settings file the change is made in: in a stack the first account's, also when that one said so already. */
  path: string;
  /**
   * True only when every account of the stack has the change now. False for a backup account's own change, for a stack that
   * keeps this setting on its first account, and when the copy did not bring what the change touched to every account (a
   * failed copy also carries a note).
   */
  mirrored: boolean;
  /** The harness id of the account whose file was edited, which for a backup account is the stack's first; null for a repository's file. */
  writeAccount: string | null;
}

/** An account's place in a stack. Values are harness ids; labels come from the harness rows. */
export interface ExtStackView {
  /** The first account: configuration changes are made on it and copied to the others. */
  writeAccount: string;
  members: string[];
  /** False for a stack in safe mode: rules, folders and hooks stay on `writeAccount`. */
  mirrorsSettings: boolean;
}

/** Why a list has no project rows, or that it has them. */
export type ExtProjectAccess =
  | "listed"
  /** An account was asked, not a task. */
  | "account"
  /** "Start the task once to see this repository's servers". */
  | "not-started"
  /** "Trust this folder first". */
  | "untrusted"
  /** Several repositories in one task: only "All my projects" is offered. */
  | "multi-repository";

/** Sent with every list, so the app and the CLI never work out what is allowed. */
export interface ExtContext {
  /** The account that answered. */
  harnessId: string;
  harnessLabel: string;
  email: string | null;
  taskId: string | null;
  /** Who answered: the task's own session, a short-lived helper session, or the files alone. */
  answeredBy: "live" | "child" | "files";
  project: ExtProjectAccess;
  /** Where something can be added from here. */
  scopes: ExtConfigScope[];
  /** A turn is open: approvals and reloads wait for its end. */
  turnOpen: boolean;
  /** The session has a finished turn: a changed tool list makes its next message re-read the conversation at full price. */
  hasConversation: boolean;
  claudeVersion: string | null;
  stack: ExtStackView | null;
  /** Only with `project: "listed"`: "Only me, this repository" is kept in the task's own folder, because Claude reads it from nowhere
   *  else there (Windows, a submodule, a repository whose git folder is elsewhere). It goes away with the worktree. */
  localInWorktree?: true;
}

/** A settings file that could not be read; the rest of the list is still right. */
export interface ExtFileProblem {
  path: string;
  /**
   * `ext-settings-unknown-location`: where Claude keeps "Only me, this repository" for the task could not be told (the
   * repository's roots could not be read), so its rules may be missing; `path` is the task folder's own local file.
   */
  code: "ext-settings-unparsable" | "ext-settings-symlink" | "ext-settings-unknown-location";
}

/* ── Overview (§3.12) ───────────────────────────────────────────────────── */

/**
 * A server in a `.mcp.json` that has no decision for its current definition. `entry` is the file's own text, values included,
 * because the user approves what they can see; it is the only definition ever sent unredacted.
 */
export interface PendingServer {
  name: string;
  /** The folder of the `.mcp.json`. Sent back on approve and reject, where it is compared as text and never opened. */
  folder: string;
  entry: unknown;
  /** Of `entry`. An approval binds to it. */
  fingerprint: string;
  state: "new" | "changed";
  /** False: approving it loads it from the next session, because Claude would not expand its `${…}` or two files define it. */
  liveConnect: boolean;
}

/** Why "Restart session" is offered. */
export type RestartReason = "stale-server" | "load-approved" | "duplicate-found" | "signed-in";

/** A request an MCP server made while no run was open. `url` for a link, absent for a form. */
export interface ParkedAsk {
  id: string;
  server: string;
  url?: string;
  /** The server's own words. */
  message?: string;
  /** A form's fields, as the JSON schema the server sent. */
  requestedSchema?: unknown;
}

/** `GET /claude-ext/overview?task=`. Reads only; starts nothing. */
export interface Overview {
  session: "live" | "none";
  /** False: the task's host is from an older build and cannot answer ("Restart session to manage"). */
  supported: boolean;
  pending: PendingServer[];
  /** Servers that connected before on this account and now do not. */
  attention: { name: string; status: "failed" | "needs-auth" }[];
  asks: ParkedAsk[];
  /** Other servers that are not connected: a muted count, never a warning. */
  quiet: number;
  waitingChanges: number;
  restart: RestartReason | null;
  strict: StrictReason | null;
  /** The kill switch is on: nothing is held at launch. */
  holdOff: boolean;
  /** Servers Claude started although they were held. */
  violations: string[];
}

/* ── Servers ────────────────────────────────────────────────────────────── */

export type ServerSource = "user" | "local" | "project" | "plugin" | "claudeai" | "managed" | "dynamic" | "pipeline";

export type ServerRowStatus =
  /** As the session reports it. `disabled` is "switched off by the user". */
  | McpConnectionStatus
  /** A project server nobody decided on. */
  | "held-new"
  /** A project server decided on before its definition changed. */
  | "held-changed"
  | "rejected"
  /** Approved and not running yet; `project.connects` says when it will. */
  | "approved-waiting"
  /** A claude.ai connector switched off in favour of a plugin's copy of the same server; see `hidden`. */
  | "hidden"
  /** A plugin's server Claude dropped for a connector Agetor could not name; see `candidates`. */
  | "unidentified"
  /** Still running although its entry left the file. */
  | "removed-from-file"
  /** Stored, and this session has not loaded it: it was added outside the session, or the session runs another one of its name or none. */
  | "not-loaded";

export type ServerAction =
  | "edit" | "remove" | "enable" | "disable" | "reconnect" | "sign-in" | "sign-out" | "approve" | "reject"
  /** Choose the connector to hide: on `unidentified`, and again on a `hidden` row that was picked. */
  | "pick-connector"
  /** Take a pick back: the connector is shown again. */
  | "clear-pick";

/** When an approved project server starts. */
export type ApprovedConnects =
  | "now"
  /** When the open turn ends. */
  | "turn-end"
  /** After "Apply now": the session has a conversation. */
  | "apply"
  /** After "Restart session", or in the task's next session. */
  | "restart"
  /**
   * Not in this session, and not after a restart: the account's own arguments start Claude with `--strict-mcp-config`, so no
   * project server loads in its sessions. Agetor did not make it strict, and "Restart session" would start it the same way.
   */
  | "not-in-session";

/** What Agetor knows about a server from a `.mcp.json`. Present on running rows too. */
export interface ProjectServerInfo {
  folder: string;
  fingerprint: string;
  /** `changed` on a connected row: the approved copy keeps running and the file now says something else. */
  state: "new" | "changed" | "approved" | "rejected";
  /**
   * The file's own text, unredacted as in `PendingServer`, on every state that can be approved: the row's `config` may be what
   * still runs, which is not what an approval starts.
   */
  entry?: unknown;
  liveConnect: boolean;
  /** Only on `approved-waiting`. */
  connects?: ApprovedConnects;
}

export interface ServerRow {
  /** Claude's name for it: `plugin:<plugin>:<server>` for a plugin's, and what every server route takes. */
  name: string;
  /** What to show, when it is not the name ("Pipeline step tools"). */
  displayName?: string;
  source: ServerSource;
  /** Who it comes from, ready to show: "All my projects", the plugin's name, the folder of the `.mcp.json`. */
  sourceLabel: string;
  /** Where it is stored, for edit and remove; null where neither exists. */
  scope: ExtConfigScope | null;
  status: ServerRowStatus;
  /** Null when no definition is known. Masked values may be sent back as they are (`ServerEditRequest`). */
  config: RedactedMcpConfig | null;
  toolCount: number | null;
  tools?: string[];
  serverVersion?: string;
  error?: string;
  project?: ProjectServerInfo;
  /** On `hidden`: the plugin and its server that run instead. `picked`: the user chose this connector. */
  hidden?: { plugin: string; server: string; picked: boolean };
  /** With `pick-connector`: the connectors the user can choose to hide. */
  candidates?: string[];
  /**
   * With `clear-pick`: the plugin servers (`plugin:<plugin>:<server>`) the user chose to hide this connector for, which taking the
   * pick back names. On a running connector too, which has no `hidden`, so no census read is needed to clear it.
   */
  pickedFor?: string[];
  /** Stored on the asked account only, a backup of a stack: the first account does not have it. Sent back with edit and remove. */
  own?: true;
  /** Claude started it although it was held. */
  violation?: true;
  /** What may be done with the row now; nothing else is offered. */
  actions: ServerAction[];
}

export interface ServersResponse {
  context: ExtContext;
  servers: ServerRow[];
  strict: StrictReason | null;
  holdOff: boolean;
  /** When the duplicate-connector check last ran; null when it never did. */
  censusAt: number | null;
}

/** Exactly one of a definition, pasted JSON and a pasted `claude mcp add` line. */
export type ServerAddSource =
  | { definition: McpServerDefinition; json?: undefined; line?: undefined }
  | { json: string; definition?: undefined; line?: undefined }
  | { line: string; definition?: undefined; json?: undefined };

export type ServerAddRequest = ServerAddSource & {
  /** Required with a definition and with JSON that names no server. */
  name?: string;
  /** `user` when neither this nor the line says. */
  scope?: ExtConfigScope;
  clientSecret?: string;
};
export interface ServerAddResponse extends ExtChangeResult {
  added: string[];
  /** Servers of one pasted JSON that were refused while others were added. */
  failed: { name: string; error: string }[];
}

/**
 * `definition` starts from the row's redacted `config`. What is sent back as it was shown keeps its stored value: a header or
 * environment value, a query value, an argument, and the whole `url`, whose user name and password leave no mask behind.
 * `mergeMaskedDefinition` is the one place that puts the stored values back; the mask itself is never stored.
 */
export interface ServerEditRequest {
  definition: McpServerDefinition;
  scope: ExtConfigScope;
  clientSecret?: string;
  /** The row's `own`: edit the asked account's entry, not the stack's first account's. */
  own?: boolean;
}
/** `DELETE /claude-ext/servers/:name?scope=`. */
export interface ServerRemoveQuery {
  scope: ExtConfigScope;
  /** The row's `own`: remove the asked account's entry, not the stack's first account's. */
  own?: "1";
}
export interface ServerToggleRequest {
  enabled: boolean;
}
/** The answer of a reconnect and of a pasted callback: the server's status right after. */
export interface ServerStatusResponse extends ExtOk {
  status: McpConnectionStatus | null;
  error?: string;
}
export interface SignInStartResponse extends AuthStartResult {
  /** When Agetor stops keeping the session open for this sign-in. Finishing later may fail in the browser. */
  expiresAt: number;
}
export interface SignInCallbackRequest {
  url: string;
}
export interface ConnectorAddRequest {
  name: string;
  url: string;
}

export interface ProjectServerDecisionRequest {
  folder: string;
  fingerprint: string;
}
export interface ProjectServerDecisionResponse extends ExtChangeResult {
  /** When the approved server starts; null after a reject. */
  connects: ApprovedConnects | null;
  /** With `connects: "now"`: the server's status right after, or null when it could not be read. Only `connected` means it is connected. */
  status?: McpConnectionStatus | null;
  /** The server was started and did not connect. */
  error?: string;
}

/** A connector switched off at launch, and the plugin server that runs instead. `server` is `plugin:<plugin>:<server>`. */
export interface CensusHidden {
  connector: string;
  plugin: string;
  server: string;
  /** Chosen by the user, not matched by address. */
  picked: boolean;
  /** The address the plugin's server shared with the connector (`normalizeMcpUrl`). None for a picked entry, and for one stored before addresses were. */
  address?: string;
}
/** What the last check for duplicate connectors found on an account. */
export interface CensusRecord {
  /** 0: a running session found a duplicate and no check has run yet ("not checked"); the next check replaces it. */
  checkedAt: number;
  hidden: CensusHidden[];
  /** Plugin servers Claude dropped, with no connector at the same address. */
  unidentified: { plugin: string; server: string }[];
  /** Every connector the check saw, for the picker. */
  connectors: string[];
}
export interface CensusResponse {
  /** Null: never checked. */
  census: CensusRecord | null;
}
export interface CensusPickRequest {
  server: string;
  /** Null takes the pick back. Another connector replaces the one picked before. */
  connector: string | null;
}

/** The actions of an MCP request. `content` holds a form's fields on `accept`. */
export interface AskAnswerRequest {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

/* ── Plugins ────────────────────────────────────────────────────────────── */

export type PluginAction = "update" | "enable" | "disable" | "uninstall" | "options";

export interface PluginRow {
  /** `<plugin>@<marketplace>`, what every plugin route takes. */
  id: string;
  name: string;
  marketplace: string | null;
  version: string | null;
  /** Where it is installed, for the row's actions; `managed` cannot be changed. */
  scope: ExtConfigScope | "managed";
  enabled: boolean;
  description?: string;
  /** Why it did not load. */
  error?: string;
  actions: PluginAction[];
}
export interface AvailablePluginRow {
  id: string;
  name: string;
  marketplace: string | null;
  description?: string;
  version?: string;
  category?: string;
}
export interface MarketplaceRow {
  name: string;
  /** The address or folder it was added from, with no credential. */
  source: string;
  updatedAt?: number;
  actions: ("update" | "remove")[];
}
export interface PluginsResponse {
  context: ExtContext;
  installed: PluginRow[];
  available: AvailablePluginRow[];
  marketplaces: MarketplaceRow[];
  /** Plugins installed for another repository only. Nothing can be done with them from here, but removing their marketplace takes them along. */
  elsewhere: PluginElsewhere[];
}
export interface PluginElsewhere {
  id: string;
  marketplace: string | null;
  scope: ExtConfigScope;
  /** The folder of the repository it is installed for. */
  folder: string;
}
export interface PluginInstallRequest {
  plugin: string;
  scope: ExtConfigScope;
  /** The `hash` of an `ext-confirm-command` answer, once the user confirmed that command. */
  acceptCommand?: string;
}
export interface PluginInstallResponse extends ExtChangeResult {
  id: string;
  /** The plugin has options that still need a value. */
  needsOptions: boolean;
}
export interface PluginDetailsResponse {
  id: string;
  /** `claude plugin details`, as text. */
  text: string;
  /** Where it comes from, for the install confirmation. */
  source: string | null;
  /** The marketplace's own words about the plugin, from its catalog: shown quoted as the marketplace's, never as what Agetor found. */
  description?: string;
}
/** The body of update, enable, disable and uninstall. */
export interface PluginScopeRequest {
  scope: ExtConfigScope;
  /** For an update that wants its command confirmed: the `hash` of the `ext-confirm-command` answer. */
  acceptCommand?: string;
}
export type PluginOptionValue = string | number | boolean | string[];
export interface PluginOption {
  key: string;
  label: string;
  description?: string;
  type: "string" | "number" | "boolean" | "file" | "directory" | "list";
  required: boolean;
  /** Never sent back: `value` is absent and the form starts empty. */
  sensitive: boolean;
  configured: boolean;
  /** The only values it takes; absent when it takes any. */
  choices?: string[];
  value?: PluginOptionValue;
  default?: PluginOptionValue;
}
export interface PluginOptionsResponse {
  id: string;
  options: PluginOption[];
}
export interface PluginOptionsRequest {
  /** Only the options to change: one that is left out keeps its stored value. */
  values: Record<string, PluginOptionValue>;
  /** Options whose stored value is to be taken away. */
  clear?: string[];
}
export interface PluginOptionsSaveResponse extends ExtChangeResult {
  /**
   * Accounts of the stack that did not take the sensitive values. Claude keeps those in each account's own secure storage, so
   * they are saved on every account and not copied. Absent when all of them did, or none was needed.
   */
  notSaved?: { harnessId: string; label: string; message: string }[];
}

export interface MarketplaceAddRequest {
  /** An address, a `owner/repository` or a folder. */
  source: string;
  scope: ExtConfigScope;
}
export interface MarketplaceAddResponse extends ExtChangeResult {
  name: string | null;
}

/* ── Skills ─────────────────────────────────────────────────────────────── */

/** Where Agetor can create a skill: the account's folder or the worktree's `.claude/skills`. */
export type SkillScope = "user" | "project";

export interface SkillRow {
  name: string;
  displayName: string;
  description: string;
  /** `synced`: it comes from the claude.ai account. */
  source: "user" | "project" | "plugin" | "managed" | "builtin" | "synced";
  sourceLabel: string;
  state: SkillState;
  /** What its description costs in the conversation; null when not known. */
  tokens: number | null;
  /** The folder "Open" reveals; null when it has none. */
  path: string | null;
  /** The scope `set-state` writes to unless the user picks another. */
  stateScope: ExtConfigScope;
  actions: ("set-state" | "open")[];
}
export interface SkillsResponse {
  context: ExtContext;
  skills: SkillRow[];
  /** Settings files that could not be read: the switches they hold are not in the list. */
  problems: ExtFileProblem[];
}
export interface SkillCreateRequest {
  /** `[a-z0-9-]`. */
  name: string;
  description: string;
  body: string;
  scope: SkillScope;
}
export interface SkillCreateResponse extends ExtChangeResult {
  name: string;
  path: string;
}
export interface SkillsReloadResponse extends ExtChangeResult {
  count: number;
}
export interface SkillStateRequest {
  state: SkillState;
  scope: ExtConfigScope;
}
export type SkillImportPreviewRequest = { path: string; git?: undefined } | { git: string; path?: undefined };
export interface SkillImportFile {
  /** Relative to the import's root, with `/`. */
  path: string;
  size: number;
  executable: boolean;
  /** A script by its name or first line, executable or not. */
  script: boolean;
}
/** One skill of an import, with what it can do on its own: shown before anything is installed. */
export interface SkillImportCandidate {
  name: string;
  description: string;
  /** Its folder, relative to the import's root, with `/`; `""` when the root is the skill. */
  folder: string;
  /** The whole `SKILL.md`, as it would be installed. */
  text: string;
  /** What its header or text turns on beyond instructions, each as one line: hooks, tools allowed without asking, commands run while it loads. */
  turnsOn: string[];
}
export interface SkillImportPreview {
  /** Names the snapshot the files were copied to: an import installs exactly these files. */
  previewId: string;
  /** The folder or address it was read from. */
  source: string;
  skills: SkillImportCandidate[];
  files: SkillImportFile[];
  /** Folders that look like a skill and are left out, with the reason (a link, a plugin). */
  skipped: { folder: string; reason: string }[];
  expiresAt: number;
}
export interface SkillImportRequest {
  previewId: string;
  scope: SkillScope;
  /** The skills to install, by `name`, each one of the preview's. Absent: all of them; an empty list is refused. */
  names?: string[];
}
export interface SkillImportResponse extends ExtChangeResult {
  names: string[];
}

/* ── Rules and folders ──────────────────────────────────────────────────── */

/** Where an entry comes from. Only a `SettingsTargetKind` can be edited. */
export type SettingsSource = SettingsTargetKind | "managed" | "plugin" | "session";

export interface RuleRow {
  behavior: RuleBehavior;
  rule: string;
  description?: string;
  source: SettingsSource;
  sourceLabel: string;
  /** The file it is in; null when it is in none Agetor can name. */
  path: string | null;
  actions: "remove"[];
}
export interface FolderRow {
  folder: string;
  source: SettingsSource;
  sourceLabel: string;
  path: string | null;
  actions: "remove"[];
}
export interface RulesResponse {
  context: ExtContext;
  rules: RuleRow[];
  folders: FolderRow[];
  /** Managed settings allow only their own rules: the others are listed and have no effect. */
  managedOnly: boolean;
  problems: ExtFileProblem[];
}
export interface RuleAddRequest {
  behavior: RuleBehavior;
  rule: string;
  scope: ExtConfigScope;
}
export interface RuleRemoveRequest {
  behavior: RuleBehavior;
  rule: string;
  /** The row's own `source`. */
  source: SettingsTargetKind;
}
export interface FolderAddRequest {
  folder: string;
  scope: ExtConfigScope;
}
export interface FolderRemoveRequest {
  folder: string;
  /** The row's own `source`. */
  scope: SettingsTargetKind;
}

/* ── Hooks ──────────────────────────────────────────────────────────────── */

/** One hook as a settings file holds it. `matcher` is `""` when it has none. */
export interface HookEntry {
  event: string;
  matcher: string;
  /** The hook object: `type` and that type's own keys. */
  config: Record<string, unknown>;
}
export interface HookRow extends HookEntry {
  source: SettingsSource;
  sourceLabel: string;
  path: string | null;
  type: string;
  /** What it runs, on one line. */
  text: string;
  /** `config` is redacted (`redactHookConfig`): a masked header sent back in `next` keeps its stored value. */
  config: Record<string, unknown>;
  actions: ("edit" | "remove")[];
}
export interface HooksResponse {
  context: ExtContext;
  hooks: HookRow[];
  /** What an added hook may use: the session's catalog, or `HOOK_EVENT_CATALOG`. */
  events: HookEventInfo[];
  /** `disableAllHooks` is set somewhere: the hooks listed do not run (but see `managedStillRun`). */
  allDisabled: boolean;
  /** Hooks are switched off outside managed settings, where that leaves the organization's own running: how many still run (0 when
   *  managed settings switch them off too). Null when hooks are on, or no session said. */
  managedStillRun: number | null;
  /** A company policy lets only managed hooks, or those and plugins' hooks, run: the user's own are listed and do not. Null: no such policy, or no session said. */
  policyOnly: "managed" | "plugins" | null;
  problems: ExtFileProblem[];
}
export interface HookAddRequest extends HookEntry {
  scope: ExtConfigScope;
}
/** `expect` is the row as it was shown, masks included; it is compared with the redacted stored entry (`ext-changed`). */
export interface HookUpdateRequest {
  source: SettingsTargetKind;
  expect: HookEntry;
  next: HookEntry;
}
export interface HookRemoveRequest {
  source: SettingsTargetKind;
  expect: HookEntry;
}

export interface SettingsUndoRequest {
  backupId: string;
}

/* ── Account and session ────────────────────────────────────────────────── */

export type AccountSignInState = "none" | "open" | "done" | "failed";

export interface AccountStackMember {
  harnessId: string;
  label: string;
  /** The stack's first account, where configuration changes are made. */
  isWriteAccount: boolean;
  /** Servers seen connected on another account of the stack and never on this one: they likely need a sign-in here. */
  neverConnected: string[];
}
export interface AccountResponse {
  harnessId: string;
  label: string;
  claudeVersion: string | null;
  account: ClaudeAccountInfo | null;
  sections: StatusSection[];
  stack: (ExtStackView & { accounts: AccountStackMember[] }) | null;
  signIn: AccountSignInState;
  /** Why the last sign-in failed. */
  signInError?: string;
}
export interface AccountSignInResponse {
  /** Ends in this computer's browser by itself. */
  automaticUrl: string;
  /** Ends with a code to paste, for a browser on another device. */
  manualUrl: string;
}
export interface AccountSignInCodeRequest {
  code: string;
  /** May be left out when `code` is the pasted `<code>#<state>`. */
  state?: string;
}

/** The guarded reload. When it would cost the conversation it answers `ext-held` instead. */
export interface ReloadResponse extends ExtChangeResult {
  errorCount: number;
}
/** `now` takes the waiting changes at their cost; `next-session` drops them from this one. */
export interface SessionApplyRequest {
  mode: "now" | "next-session";
}

/* ── Every route (§3.13) ────────────────────────────────────────────────── */

/**
 * The request body and the response of every route and method. Each also takes the scope in the query (`ExtScope`; `task` only
 * for overview, toggle, asks and session), and answers `ExtErrorBody` when it fails. A response written as
 * `ExtReply` may be `ExtPending`.
 */
export interface ClaudeExtRoutes {
  "GET /claude-ext/overview": { body: undefined; response: Overview };

  "GET /claude-ext/servers": { body: undefined; response: ServersResponse };
  "POST /claude-ext/servers": { body: ServerAddRequest; response: ExtReply<ServerAddResponse> };
  "PUT /claude-ext/servers/:name": { body: ServerEditRequest; response: ExtReply<ExtChangeResult> };
  "DELETE /claude-ext/servers/:name": { body: undefined; query: ServerRemoveQuery; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/servers/:name/toggle": { body: ServerToggleRequest; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/servers/:name/reconnect": { body: undefined; response: ExtReply<ServerStatusResponse> };
  "POST /claude-ext/servers/:name/sign-in": { body: undefined; response: SignInStartResponse };
  "POST /claude-ext/servers/:name/sign-in/callback": { body: SignInCallbackRequest; response: ExtReply<ServerStatusResponse> };
  "POST /claude-ext/servers/:name/sign-in/cancel": { body: undefined; response: ExtOk };
  "POST /claude-ext/servers/:name/sign-out": { body: undefined; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/connectors": { body: ConnectorAddRequest; response: ExtReply<ExtChangeResult> };
  "GET /claude-ext/census": { body: undefined; response: CensusResponse };
  "POST /claude-ext/census": { body: undefined; response: ExtReply<CensusResponse> };
  "PUT /claude-ext/census": { body: CensusPickRequest; response: CensusResponse };
  "POST /claude-ext/project-servers/:name/approve": { body: ProjectServerDecisionRequest; response: ExtReply<ProjectServerDecisionResponse> };
  "POST /claude-ext/project-servers/:name/reject": { body: ProjectServerDecisionRequest; response: ExtReply<ProjectServerDecisionResponse> };
  "POST /claude-ext/asks/:id/answer": { body: AskAnswerRequest; response: ExtOk };

  "GET /claude-ext/plugins": { body: undefined; response: PluginsResponse };
  "POST /claude-ext/plugins/install": { body: PluginInstallRequest; response: ExtReply<PluginInstallResponse> };
  "GET /claude-ext/plugins/:id": { body: undefined; response: PluginDetailsResponse };
  "POST /claude-ext/plugins/:id/update": { body: PluginScopeRequest; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/plugins/:id/turn-on": { body: PluginScopeRequest; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/plugins/:id/turn-off": { body: PluginScopeRequest; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/plugins/:id/uninstall": { body: PluginScopeRequest; response: ExtReply<ExtChangeResult> };
  "GET /claude-ext/plugins/:id/options": { body: undefined; response: PluginOptionsResponse };
  "PUT /claude-ext/plugins/:id/options": { body: PluginOptionsRequest; response: ExtReply<PluginOptionsSaveResponse> };
  "POST /claude-ext/marketplaces": { body: MarketplaceAddRequest; response: ExtReply<MarketplaceAddResponse> };
  "DELETE /claude-ext/marketplaces/:name": { body: undefined; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/marketplaces/:name/update": { body: undefined; response: ExtReply<ExtChangeResult> };

  "GET /claude-ext/skills": { body: undefined; response: SkillsResponse };
  "POST /claude-ext/skills": { body: SkillCreateRequest; response: ExtReply<SkillCreateResponse> };
  "POST /claude-ext/skills/reload": { body: undefined; response: ExtReply<SkillsReloadResponse> };
  "PUT /claude-ext/skills/:name/state": { body: SkillStateRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/skills/import/preview": { body: SkillImportPreviewRequest; response: ExtReply<SkillImportPreview> };
  "POST /claude-ext/skills/import": { body: SkillImportRequest; response: ExtReply<SkillImportResponse> };

  "GET /claude-ext/rules": { body: undefined; response: RulesResponse };
  "POST /claude-ext/rules": { body: RuleAddRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/rules/remove": { body: RuleRemoveRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/folders": { body: FolderAddRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/folders/remove": { body: FolderRemoveRequest; response: ExtReply<ExtSettingsResult> };
  "GET /claude-ext/hooks": { body: undefined; response: HooksResponse };
  "POST /claude-ext/hooks": { body: HookAddRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/hooks/update": { body: HookUpdateRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/hooks/remove": { body: HookRemoveRequest; response: ExtReply<ExtSettingsResult> };
  "POST /claude-ext/settings/undo": { body: SettingsUndoRequest; response: ExtReply<SettingsUndoResponse> };

  "GET /claude-ext/account": { body: undefined; response: AccountResponse };
  "POST /claude-ext/account/sign-in": { body: undefined; response: AccountSignInResponse };
  "POST /claude-ext/account/sign-in/code": { body: AccountSignInCodeRequest; response: ExtOk };

  "POST /claude-ext/reload": { body: undefined; response: ExtReply<ReloadResponse> };
  "POST /claude-ext/session/apply": { body: SessionApplyRequest; response: ExtReply<ExtChangeResult> };
  "POST /claude-ext/session/restart": { body: undefined; response: ExtOk };
  "GET /claude-ext/jobs/:id": { body: undefined; response: ExtJob };
}
export type ClaudeExtRoute = keyof ClaudeExtRoutes;

/* ── Redaction ──────────────────────────────────────────────────────────── */

/** Stands where a header value, an environment value or another secret was. */
export const EXT_MASK = "•••";

/** Told each value as it is masked, so a caller can also remove it from free text. */
/** `envName`: the variable it is the value of, when it is one's. */
type OnSecret = (value: string, envName?: string) => void;

/** A name whose value is secret has one of these anywhere in it, */
const SECRET_WORD_RE = /key|token|secret|password|passwd|passphrase|credential|authorization|cookie/i;
/** or one of these as a word of its own (`--db-pass`, `DB_PWD`, `authPat`), */
const SECRET_PARTS: ReadonlySet<string> = new Set(["pass", "pwd", "pw", "pat", "auth", "bearer", "dsn", "sig", "otp", "jwt"]);
/** unless a word after it says what else the value is (`--auth-url`, `--pass-file`), or the name turns it off (`--no-auth`). */
const ORDINARY_TAIL: ReadonlySet<string> = new Set([
  "url", "uri", "file", "path", "dir", "type", "mode", "method", "host", "port", "user", "username", "name", "id", "header", "scheme",
  "provider", "server", "enabled", "disabled", "required",
]);
const OFF_WORDS: ReadonlySet<string> = new Set(["no", "disable", "skip", "without"]);

function isSecretName(name: string): boolean {
  if (SECRET_WORD_RE.test(name)) return true;
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const at = words.findIndex((w) => SECRET_PARTS.has(w));
  return at >= 0 && !OFF_WORDS.has(words[0]!) && !words.slice(at + 1).some((w) => ORDINARY_TAIL.has(w));
}

/** Words of a name that hold a secret's word and are none, whatever stands around them. */
const ORDINARY_WORD_RE = /^(?:key(?:board|map|binding|stroke|word|frame|down|up|press|pad|note)|hotkey|monkey|donkey|turkey|tokeni[sz]\w*)s?$/;
/** Words that make `token` a number of tokens (`MAX_TOKENS`, `tokenLimit`), and those that do it only for `tokens` (`input_tokens`). */
const COUNT_WORDS: ReadonlySet<string> = new Set(["max", "min", "num", "number", "count", "limit", "total", "budget", "usage", "used", "remaining", "size", "length"]);
const PART_WORDS: ReadonlySet<string> = new Set(["input", "output", "prompt", "completion", "thinking", "reasoning", "context", "cached"]);

/** The words of a name (split at `_`, `-`, `.` and capitals, and without a number at their end: `apiKey2`) that do not plainly speak of no secret. */
function secretWordsOf(name: string): string[] {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).map((w) => w.replace(/\d{1,9}$/, "")).filter(Boolean);
  const counts = words.some((w) => COUNT_WORDS.has(w));
  const parts = words.some((w) => PART_WORDS.has(w));
  return words.filter((w) => !ORDINARY_WORD_RE.test(w) && !(w === "token" && counts) && !(w === "tokens" && (counts || parts)));
}

/** A name that is set in the environment: read as widely as `isSecretName` does, without the words that are plainly no secret's (`MAX_TOKENS`, `TOKENIZERS_PARALLELISM`). */
const isSecretVariable = (name: string): boolean => isSecretName(secretWordsOf(name).join("_"));

/** Whole words that make a name in code a secret's, besides `SECRET_PARTS` and a `key` (`isSecretInCode`). */
const SECRET_CODE_WORD_RE = /^(?:tokens?|secrets?|passwords?|passwd|passphrase|credentials?|authorization|cookies?|(?:api|access|auth|secret|private)keys?|(?:api|access|auth|bearer)tokens?|clientsecret)$/;
/** What stands before `key` when it is no secret: how something is sorted, stored or found, a key to press, a public one. */
const KEY_KINDS: ReadonlySet<string> = new Set([
  "sort", "order", "group", "primary", "foreign", "unique", "composite", "natural", "partition", "range", "hash", "cache", "storage", "map", "dict", "object",
  "json", "row", "column", "item", "entry", "node", "list", "field", "index", "search", "lookup", "query", "filter", "config", "setting", "settings", "option", "prop",
  "property", "state", "data", "type", "event", "route", "tag", "label", "message", "translation", "locale", "i18n", "idempotency", "dedupe", "dedup", "bucket", "file",
  "first", "last", "next", "prev", "previous", "current", "selected", "active", "default", "old", "new", "parent", "child", "left", "right", "any", "each",
  "hot", "shortcut", "arrow", "enter", "escape", "shift", "ctrl", "control", "alt", "meta", "cmd", "command", "tab", "space", "delete", "function", "modifier",
  "public", "publishable",
]);
/** What else a value in code is, when one of these stands after the secret's word: `passwordField`, `tokenPrefix`. */
const CODE_TAIL: ReadonlySet<string> = new Set([
  ...[...ORDINARY_TAIL].filter((w) => w !== "id"), "endpoint", "field", "label", "prefix", "placeholder", "selector", "format", "algorithm", "ttl", "expiry", "event", "code",
]);

/**
 * A name in code (`const apiKey = "…"`, `headers.set("X-Api-Key", "…")`, `{'TOKEN': '…'}`), where most names are no setting: it is
 * a secret's only by a whole word of it. `key` counts after another word that does not say what kind of key it is (`apiKey`,
 * `STRIPE_KEY`; not `key`, `sortKey`). A name in capitals is a setting's, so there any word before it will do (`AZURE_STORAGE_KEY`).
 */
function isSecretInCode(name: string): boolean {
  const words = secretWordsOf(name);
  const capitals = !/[a-z]/.test(name);
  const at = words.findIndex((w, i) => SECRET_CODE_WORD_RE.test(w) || SECRET_PARTS.has(w) || (/^keys?$/.test(w) && i > 0 && (capitals || !KEY_KINDS.has(words[i - 1]!))));
  return at >= 0 && !OFF_WORDS.has(words[0]!) && !words.slice(at + 1).some((w) => CODE_TAIL.has(w));
}

/** `credentials: "include"` and the like say how to log in, and are no secret. */
const isLoginChoice = (name: string, value: string): boolean => /^(?:credentials|auth)$/i.test(name) && /^\\{0,8}["'`]?(?:include|omit|same-origin|none)\\{0,8}["'`]?$/.test(value);

/** Keys whose every value is secret, whatever it is called. */
const SECRET_MAP_KEY_RE = /^(?:headers|http_?headers|env|environment)$/i;
const FLAG_RE = /^--?[\w.-]+$/;
const HEADER_FLAGS: ReadonlySet<string> = new Set(["-H", "--header"]);
const ENV_FLAGS: ReadonlySet<string> = new Set(["-e", "--env"]);
/** `-u user:password`, as curl, git and database tools take it. */
const USER_FLAGS: ReadonlySet<string> = new Set(["-u", "--user"]);

const isSecretFlag = (flag: string): boolean => FLAG_RE.test(flag) && isSecretName(flag);

/**
 * Keys that are secret by their shape alone, wherever they stand: Anthropic and OpenAI (`sk-…`), GitHub, GitLab, Slack, AWS,
 * Google, Stripe, npm and Hugging Face keys, and a JWT. Each needs its known start and a long tail, so a package called
 * `sk-tools` is not one. The lookaheads are bounded: a long run of starts takes linear time.
 */
const KEY_SHAPES = [
  "sk-(?=[A-Za-z_-]{0,200}\\d)[\\w-]{20,}",
  "gh[pousr]_[A-Za-z0-9]{30,}",
  "github_pat_\\w{30,}",
  "glpat-[\\w-]{20,}",
  "xox[abposr]-[A-Za-z0-9-]{10,}",
  "xapp-[A-Za-z0-9-]{10,}",
  "(?:AKIA|ASIA)[0-9A-Z]{16}",
  "AIza[\\w-]{35}",
  "[rsp]k_live_[0-9A-Za-z]{20,}",
  "npm_[A-Za-z0-9]{36}",
  "hf_[A-Za-z0-9]{30,}",
  "eyJ[\\w-]{8,}\\.eyJ[\\w-]{8,}\\.[\\w-]+",
].join("|");
/** The character before is captured, not looked behind at: a lookbehind here costs ten times as much on a long text. */
const KEY_SHAPE_RE = new RegExp(`(^|[^\\w-])(${KEY_SHAPES})`, "g");
const KEY_SHAPE_TEST_RE = new RegExp(`(?:^|[^\\w-])(?:${KEY_SHAPES})`);

/**
 * True when `text` reads as random letters and digits: its digits stand in two places or more, and its runs of small letters
 * are short. A name in CamelCase has long runs of small letters and its digits at one place (`MyProject2024`).
 */
function looksRandom(text: string): boolean {
  const lower = text.match(/[a-z]+/g) ?? [];
  const digits = text.match(/\d+/g) ?? [];
  return /[A-Z]/.test(text) && lower.length > 0 && digits.length >= 2 && lower.join("").length <= lower.length * 3;
}

/**
 * A part of an address's path that is a token: a known key shape, or a run of 16 letters and digits or more that
 * `looksRandom`, as in a webhook's address. A word, a name in CamelCase (`MyProject2024`), a
 * version, a hexadecimal hash or an id with dashes (`0f8fad5b-d9cb-469f-a165-70867728950e`) is not.
 */
function isPathToken(segment: string): boolean {
  if (KEY_SHAPE_TEST_RE.test(segment)) return true;
  return segment.length >= 16 && segment.length <= 4096 && /^[\w.~-]+$/.test(segment)
    && segment.split(/[-_.~]/).some((p) => p.length >= 16 && looksRandom(p));
}

function mask(value: string, onSecret: OnSecret, envName?: string): string {
  if (value === "" || value === EXT_MASK) return value;
  onSecret(value, envName);
  return EXT_MASK;
}

/**
 * `Name: value` with the value masked and the spacing kept, so that masking it again changes nothing; all of it when there is
 * no colon, because then what it is cannot be told.
 */
function maskHeader(text: string, onSecret: OnSecret): string {
  const colon = text.indexOf(":");
  if (colon < 0) return mask(text, onSecret);
  const rest = text.slice(colon + 1);
  const value = rest.trim();
  const lead = rest.length - rest.trimStart().length;
  return text.slice(0, colon + 1) + rest.slice(0, lead) + mask(value, onSecret) + rest.slice(lead + value.length);
}

/**
 * `user:password` with the password masked, and `:token` (a token with no user name, as curl takes one) with all after the
 * colon. `1000:1000` is a user and a group, a text with no colon a user name alone, and `C:\srv\x.py` a Windows path, as after
 * Python's `-u`. A web address is masked as one (`maskUrl`), so it still reads as an address. Any other `name://…` may be a
 * user name and a password that begins with `//`: all after the colon is masked, and what is a secret if it is an address
 * after all is told too.
 */
function maskUserPassword(text: string, onSecret: OnSecret): string {
  if (hasScheme(text)) {
    const address = maskUrl(text, onSecret);
    if (/^(?:https?|wss?):/i.test(text)) return address;
  }
  const colon = text.indexOf(":");
  if (colon < 0 || /^\d+:\d+$/.test(text) || /^[A-Za-z]:(?:\\|\/(?!\/))/.test(text)) return text;
  return `${text.slice(0, colon + 1)}${mask(text.slice(colon + 1), onSecret)}`;
}

/** `NAME=value` with the value masked; anything else (`-e NAME`, `node -e "…"`) is returned as it is. */
function maskAssignment(text: string, onSecret: OnSecret): string | null {
  const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(text);
  return m ? `${m[1]}=${mask(m[2]!, onSecret, m[1])}` : null;
}

interface UrlParts {
  scheme: string;
  /** Without its `@`; null when there is none. */
  userInfo: string | null;
  host: string;
  path: string;
  /** With its `?` and `#`; empty when there is none. */
  query: string;
  fragment: string;
}

const URL_PARTS_RE = /^([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/;

/**
 * True when `authority`, which holds no `@`, is the start of `user:password` and not a host: a password with an unencoded `/`,
 * `?` or `#` ends it early. A number after the colon is a port when the part before it can only be a host, or when the `@`
 * belongs to a scoped package (`/@scope`) or to a query.
 */
function startsCredential(authority: string, rest: string, at: number): boolean {
  const colon = authority.indexOf(":");
  if (colon < 0 || authority.startsWith("[")) return false;
  const after = authority.slice(colon + 1);
  if (/^\$\{[^}]*\}$/.test(after)) return false;
  if (!/^\d{1,5}$/.test(after)) return true;
  const host = authority.slice(0, colon);
  return !(host.includes(".") || host.toLowerCase() === "localhost" || rest[at - 1] === "/" || rest.slice(0, at).includes("?"));
}

function splitUrl(url: string): UrlParts {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? "";
  let rest = url.slice(scheme.length);
  let userInfo: string | null = null;
  const authority = /^[^/?#]*/.exec(rest)![0];
  let at = authority.lastIndexOf("@");
  if (at >= 0) {
    // Without a scheme, `git@host` is a login name and no secret; `user:password@host` is one.
    if (scheme === "" && !authority.slice(0, at).includes(":")) at = -1;
  } else {
    at = rest.lastIndexOf("@");
    if (at >= 0 && !startsCredential(authority, rest, at)) at = -1;
  }
  if (at >= 0) {
    userInfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
  }
  const [, host = "", path = "", query = "", fragment = ""] = URL_PARTS_RE.exec(rest)!;
  return { scheme, userInfo, host, path, query, fragment };
}

/**
 * An address with its user name and password, its query values, its fragment and every token in its path (`isPathToken`)
 * masked. The user part stays a mask before the `@`, so an edit that removes it removes it.
 */
function maskUrl(url: string, onSecret: OnSecret): string {
  const { scheme, userInfo, host, path, query, fragment } = splitUrl(url);
  if (userInfo !== null && userInfo !== EXT_MASK) {
    const colon = userInfo.indexOf(":");
    if (colon >= 0 && colon < userInfo.length - 1) onSecret(userInfo.slice(colon + 1));
  }
  const user = userInfo === null ? "" : `${mask(userInfo, onSecret)}@`;
  const maskedPath = path.split("/").map((p) => (isPathToken(p) ? mask(p, onSecret) : p)).join("/");
  const maskedQuery = query.slice(1).split("&").map((p) => {
    const eq = p.indexOf("=");
    return eq < 0 ? mask(p, onSecret) : p.slice(0, eq + 1) + mask(p.slice(eq + 1), onSecret);
  }).join("&");
  return scheme + user + host + maskedPath + (query === "" ? "" : `?${maskedQuery}`) + (fragment.length > 1 ? `#${mask(fragment.slice(1), onSecret)}` : fragment);
}

/** A value in quotes, which may be escaped themselves, in a line inside a line (`\\"v\\"`). Where it really ends, `valueEnd` says. */
const QUOTED_VALUE = `"[^"]*"|'[^']*'|\\\\{1,8}"[^"]*\\\\"|\\\\{1,8}'[^']*\\\\'`;
/** What begins another name and value, the two apart: a command that sets one, a flag, a header's name. A `&&` right before it ends a value. */
const NEXT_PAIR = "(?:(?:export|setx?(?:\\.exe)?|setenv|env|Set-Item|New-Item|Set-Content|si|ni|sc|--?[A-Za-z][\\w.-]{0,100}|[\\w-]{1,100}:)\\s)";
/**
 * The start of a value, as far as it is sure (`valueEnd` reads on): quoted, or a run of characters where one or more `;` count
 * only before another one, so the `;` that ends a shell command stays out; and so does an `&&` or `||` before a space or the
 * next pair. The backslash of an escaped quote is not part of it: masked, it would change how the rest reads.
 */
const VALUE = `${QUOTED_VALUE}|(?:[^\\s"'\`;&|\\\\]|\\\\(?!\\\\{0,8}["'])|;+(?=[^\\s"'\`;])|[&|](?!&\\s|&?$|\\|\\s|[&|]${NEXT_PAIR}))+`;
const BEFORE = `(^|[\\s"'\`([{,;&])`;
/** Between a flag and its value: `=`, spaces, or `","` in printed JSON arguments. After the last two, `--…` is the next flag. */
const SEPARATOR = `=|(?:\\s+|["']\\s*,\\s*["'])(?!--)`;
const TEXT_URL_RE = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s"'`<>]+/gi;
const TEXT_AUTH_RE = /\b(Bearer|Basic)(\s+)([^\s"'`,]{8,})/gi;
/** As in `VALUE`, the `;`s a credential ends with are not part of it, nor is the backslash of an escaped quote behind it. (Not in the patterns: JSC runs that form slowly.) */
function withoutEnding(value: string, signs: string): string {
  let end = value.length;
  while (end > 0 && signs.includes(value[end - 1]!)) end -= 1;
  return value.slice(0, end);
}
/** The name must be a secret's before the value is taken: a harmless `a=b;TOKEN=c` would otherwise swallow the next pair. */
/**
 * The text rules then read the name whole with `isSecretName`. The words of `SECRET_PARTS` count here only after another
 * character than a letter, so `PATH` and `COMPAT` are not taken: a name taken and then refused has its value read once more,
 * and only once.
 */
const SECRET_AHEAD = (chars: string): string =>
  `(?=${chars}{0,80}(?:key|token|secret|password|passwd|passphrase|credential|authorization|cookie)|(?:${chars}{0,80}[^a-zA-Z])?(?:${[...SECRET_PARTS].join("|")})(?![a-zA-Z]))`;
const TEXT_FLAG_RE = new RegExp(`${BEFORE}(--?${SECRET_AHEAD("[\\w.-]")}[\\w.-]{1,100})(${SEPARATOR})(${VALUE})`, "gi");
/** `-H` and `-e` may have their value attached: `-HName: v`, `-eNAME=v`. */
const TEXT_HEADER_RE = new RegExp(`${BEFORE}(-H|--header)(${SEPARATOR}|(?=[\\w-]{1,100}:))(${VALUE})`, "g");
const TEXT_ENV_RE = new RegExp(`${BEFORE}(-e|--env)(${SEPARATOR}|(?=[A-Za-z_]\\w{0,100}=))((?:[A-Za-z_]\\w{0,100}=)?(?:${VALUE}))`, "g");
const TEXT_USER_RE = new RegExp(`${BEFORE}(-u|--user)(${SEPARATOR}|(?=[^\\s"'\`-]))(${VALUE})`, "g");
const SECRET_NAME = `${SECRET_AHEAD("\\w")}[A-Za-z_]\\w{0,100}`;
/** The same with dashes, as a header's name has them. Only where quotes or a colon say where the name ends. */
const SECRET_HEADER = `${SECRET_AHEAD("[\\w-]")}[A-Za-z_][\\w-]{0,100}`;
/** `NAME=value` as a shell line writes it. A value that is masked up to a `&` or `|` was read by `TEXT_CMD_SET_RE`, which knows where it ends. */
const TEXT_ASSIGN_RE = new RegExp(`${BEFORE}(${SECRET_NAME})=(?!${EXT_MASK}[&|])(${VALUE}|(?=\\\\{0,8}["'\`][^\\s"'\`])[\\s\\S])`, "gi");
/**
 * The same in a line of PowerShell, Python, Node or Ruby: the name behind `$env:`, `process.env.` or `${env:`, or in
 * `os.environ["…"]`, and, before a value in quotes, with spaces around the `=` and with `||=`, `??=`, `+=` or `:=`. After a `$`, `.`
 * or `:`, `==` is a package's version (`zope.password==4.4`) or a comparison. Here and below only the first character of the
 * value is matched: where it ends is read when the name is a secret's (`valueEnd`).
 */
const TEXT_CODE_RE = new RegExp(
  `(^|[\\s"'\`([{,;&]|[$.:](?![A-Za-z_]\\w{0,100}==))(${SECRET_NAME}|${SECRET_HEADER}(?=\\\\{0,8}["']\\]))((?:\\\\{0,8}["']\\])?\\}?(?:=|\\s*(?:[:+]|\\|\\||\\?\\?)?=\\s*(?=\\\\{0,8}["'\`])))([^\\s=])`, "gi");
/** What stands before a name that is set in the environment: `process.env.`, `$env:`, `os.environ["`, `ENV["`. */
const ENV_BEFORE_RE = /(?:^|[^a-z])env(?:iron)?(?:[.:]|\[\s{0,3}\\{0,8}["'])$/i;
/** What stands before a bare `key` that is a secret all the same: `config.api.key`. */
const KEY_OWNER_RE = /(?:^|[^a-z])(?:api|access|private|secret|signing|encryption)\.$/i;
/**
 * A command that takes the name and the value as two words: `setx NAME value` (Windows), `setenv NAME value` (csh), `set -gx NAME
 * value` (fish), `Set-Item env:NAME value` (PowerShell).
 */
const TEXT_SET_RE = new RegExp(
  `${BEFORE}((?:setx(?:\\.exe)?\\s+(?:/\\w+\\s+)?|setenv\\s+|set\\s+(?:-\\w{1,9}|--export)\\s+|(?:Set-Item|New-Item|Set-Content|si|ni|sc)\\s+(?:-(?:Literal)?Path\\s+)?["']?env:[\\\\/]?)["']?)(${SECRET_NAME})(["']?\\s+(?:-Value\\s+)?)([^\\s-])`, "gi");
/** `set "NAME=value"`, `export 'NAME=value'`: the quotes are around both, so the value may have spaces. */
const TEXT_SET_QUOTED_RE = new RegExp(`${BEFORE}((?:set|export)\\s+)(\\\\{0,8}["'])(${SECRET_NAME})=((?:(?!\\3)[\\s\\S])*)`, "gi");
/** `set NAME=value` in a line of `cmd`, quoted whole or not (`cmd /c "set …"`). The value goes on to the next command: `cmdValueEnd`. */
const TEXT_CMD_SET_RE = new RegExp(`(^\\s*|[&(|]\\s*|/[ck]\\s+(\\\\{0,8}["'])?)(set\\s+)(${SECRET_NAME})=([^\\s&|])`, "gi");
/** A call that sets a name to a value: `SetEnvironmentVariable("NAME", "value")`, `os.environ.setdefault('NAME', 'value')`, `headers.set(…)`. */
const TEXT_CALL_RE = new RegExp(
  `\\b((?:set|put|add)\\w{0,40}\\(\\s{0,9}\\\\{0,8}["'])(${SECRET_AHEAD("[\\w-]")}[\\w-]{1,100})(\\\\{0,8}["']\\s*,\\s*)(?=\\\\{0,8}["'\`])([\\s\\S])`, "gi");
/** A pair of a map as Python, Node, PHP or Ruby write it, its value in quotes and its name in quotes or bare: `{'NAME':'value'}`, `{NAME:"value"}`, `'NAME' => 'value'`, or PowerShell: `@{'NAME'='value'}`. */
const TEXT_PAIR_RE = new RegExp(`(^|[\\s{,([])((?:\\\\{0,8}["'])?)(${SECRET_HEADER})(\\2\\s*(?::|=>?)\\s*)(?=\\\\{0,8}["'\`])([\\s\\S])`, "gi");
/** `Name: value`. With no space after the colon only a long value counts: `keycloak:24.0` is an image, not a header. */
const TEXT_NAMED_RE = new RegExp(
  `${BEFORE}(${SECRET_AHEAD("[\\w-]")}[\\w-]{1,100})(\\s*:(?:\\s+|(?=[^\\s"'\`]{16})))((?:(?:Bearer|Basic|Token|Digest)\\s+)?(?:${VALUE}))`, "gi");
/** The start of a JSON property with a text value, at any depth of escaping (`\\"key\\":\\"value\\"`). */
const TEXT_JSON_RE = /(\\{0,63})"([^"\\\n]{1,100})\1"\s*:\s*\1"/g;

/** The start of a map or list whose every value is secret, as JSON at any depth of escaping or as code writes it: `"env":{`, `env:{`, `headers={`, `-Headers @{`. */
const TEXT_SECRET_MAP_RE = /(?:(\\{0,63}["'])|^|[^\w])(?:headers|http_?headers|env|environment)\1(?:\s*(?::|=>?)\s*@?|\s+@(?=\{))(?=[[{])/gi;
/** What may stand in such a map outside its quotes: signs and spaces, another map taken in whole (`...process.env`, `**os.environ`), a number, a word. */
const MAP_WORD_RE = /[\s,:;]+|=>?|[[{]|[\]}]|(?:\.{3}|\*\*)[\w$.]+|-?\d[\w.+-]*|[A-Za-z_$][\w$.-]*/y;
const MAP_QUOTE_RE = /\\{0,63}["'`]/y;

/** What follows "token:" in a sentence and not in a header: a word ("expired"), a status number, a variable's name, or an address, which has been masked already. */
const PROSE_RE = /^(?:[A-Za-z]?[a-z]{1,14}[.,;:!?)]*|\d{1,3}[.,;:)]*|[A-Z]+(?:_[A-Z]+)+[.,;:)]*|[a-z][a-z0-9+.-]*:\/\/.*)$/;

/** Where a text that began at `start`, after a `quote` with `depth` backslashes before it, ends: before the quote escaped as deep, or at the end. */
function jsonTextEnd(text: string, start: number, depth: number, quote = '"'): number {
  let slashes = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\\") {
      slashes += 1;
      continue;
    }
    if (c === quote && slashes % (2 * (depth + 1)) === depth) return i - depth;
    slashes = 0;
  }
  return text.length;
}

/** Masks the text values of secret-named JSON properties. */
function maskJsonProperties(text: string, onSecret: OnSecret): string {
  let out = "";
  let done = 0;
  TEXT_JSON_RE.lastIndex = 0;
  for (let m = TEXT_JSON_RE.exec(text); m; m = TEXT_JSON_RE.exec(text)) {
    if (!isSecretName(m[2]!) || m[2]!.includes(EXT_MASK)) {
      // Go on inside the value: it may hold escaped JSON of its own. (A name with a mask in it is the end of a masked value.)
      continue;
    }
    const start = m.index + m[0].length;
    const end = jsonTextEnd(text, start, m[1]!.length);
    const value = text.slice(start, end);
    out += text.slice(done, start) + (isLoginChoice(m[2]!, value) ? value : mask(value, onSecret));
    done = end;
    TEXT_JSON_RE.lastIndex = end;
  }
  return out + text.slice(done);
}

/**
 * Masks every value in an `env` or `headers` map wherever it stands in a word (`--config={"env":{"FOO":"bar"}}`), as `maskAll` does
 * for a map of its own, also when its names are bare or in single quotes (`{env:{FOO:'bar'}}`). Read once and forward; it stops
 * where the text is no such map, so a sentence that only names `"env": {` stays readable.
 */
function maskTextMaps(text: string, onSecret: OnSecret): string {
  const after = (i: number): string => {
    while (/\s/.test(text[i] ?? "")) i += 1;
    return text[i] ?? "";
  };
  let out = "";
  let done = 0;
  TEXT_SECRET_MAP_RE.lastIndex = 0;
  for (let m = TEXT_SECRET_MAP_RE.exec(text); m; m = TEXT_SECRET_MAP_RE.exec(text)) {
    /** What a value that had no quotes is put in. */
    const quotes = m[1] ?? '"';
    let i = m.index + m[0].length;
    /** The maps and lists that are open, and whether a value may stand here: after a `:`, or anywhere in a list. */
    const open: string[] = [];
    let atValue = true;
    let valued = false;
    const ends = (at: number): boolean => /^[ \t]{0,9}\r?\n/.test(text.slice(at, at + 11)) || ["", ",", ";", open.at(-1) === "[" ? "]" : "}"].includes(after(at));
    let name: string | undefined;
    do {
      MAP_QUOTE_RE.lastIndex = MAP_WORD_RE.lastIndex = i;
      const quote = MAP_QUOTE_RE.exec(text)?.[0];
      const from = i + (quote?.length ?? 0);
      const word = quote !== undefined ? text.slice(from, jsonTextEnd(text, from, quote.length - 1, quote.at(-1))) : MAP_WORD_RE.exec(text)?.[0];
      if (word === undefined) break;
      i = from + word.length + (quote?.length ?? 0);
      if (quote === undefined && /^(?:[\s,:;[\]{}=]|\.{3}|\*\*)/.test(word)) {
        if (word === "{" || word === "[") open.push(word);
        else if (word === "}" || word === "]") open.pop();
        // PowerShell ends a pair with its line too.
        if (/^\s+$/.test(word)) atValue &&= !(valued && word.includes("\n"));
        else atValue = /[=:]/.test(word) || open.at(-1) === "[";
        valued = false;
        continue;
      }
      valued = atValue;
      if (!atValue) {
        // A name: a `:` or `=>` follows it, or this is no such map.
        if (!/[:=]/.test(after(i))) break;
        if (open.length === 1) name = word;
      } else if (quote !== undefined || (!/^(?:null|undefined|None)$/.test(word) && ends(i))) {
        const masked = mask(word, onSecret, name);
        if (masked !== word) {
          out += text.slice(done, from) + (quote !== undefined ? masked : quotes + masked + quotes);
          done = from + word.length;
        }
      } else if (!ends(i)) break;
    } while (open.length > 0 && i < text.length);
    TEXT_SECRET_MAP_RE.lastIndex = i;
  }
  return out + text.slice(done);
}

/** A text that is JSON as a whole is masked by its structure, so that a `headers` or `env` object in it counts. Its spacing is lost only when something was masked. */
function maskJsonText(text: string, onSecret: OnSecret): string {
  if (!/^\s*[[{]/.test(text)) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  const before = JSON.stringify(value);
  const after = JSON.stringify(maskNode(value, "", onSecret));
  return after === before ? text : after;
}

/** Applies `fn` inside a matched value's quotes, when it has them, escaped or not. */
function inQuotes(value: string, fn: (inner: string) => string): string {
  const q = /^\\{0,8}["'`]/.exec(value)?.[0];
  return q !== undefined && value.length >= 2 * q.length && value.endsWith(q) ? q + fn(value.slice(q.length, -q.length)) + q : fn(value);
}

/** Whether what follows a closing quote belongs to the same word: `"a"b`. After a comma, a bracket or the like it does not. */
const goesOn = (next: string | undefined): boolean => next !== undefined && !/[\s"'`,;:()[\]{}&|<>\\]/.test(next);

/**
 * The end of the quoted text that begins at `at` (with its quote, escaped or not); -1 when nothing closes it. A quote behind a
 * backslash, or in `"…"` behind a backtick, is part of the text in most shells and languages, and its end in the others. When
 * both readings are possible and they part, the end is not known: the end of the whole text then, which hides more.
 */
function quotedEnd(text: string, at: number): number {
  const depth = /^\\*/.exec(text.slice(at, at + 64))![0].length;
  const quote = text[at + depth]!;
  const from = at + depth + 1;
  if (depth > 0) {
    const end = jsonTextEnd(text, from, depth, quote);
    return end < text.length ? end + depth + 1 : -1;
  }
  let escaped = -1;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i];
    if ((c === "\\" || (c === "`" && quote === '"')) && i + 1 < text.length) {
      if (text[i + 1] === quote && escaped < 0) escaped = i + 2;
      if (c === "\\" || text[i + 1] === quote) i += 1;
    } else if (c === quote) return escaped >= 0 && (goesOn(text[i + 1]) || text[i - 1] === "=") ? text.length : i + 1;
  }
  return escaped;
}

/** What goes on in an unquoted value: an escaped character too (`\\` in sh, a backtick in PowerShell, `^` in cmd), a space included. */
const VALUE_RUN_RE = new RegExp(
  `(?:[^\\s"'\`;&|\\\\^]|\\\\+(?![\\\\"'])[\\s\\S]?|\\^[&|<>^();"']?|;+(?=[^\\s"'\`;])|[&|](?!&\\s|&?$|\\|\\s|[&|]${NEXT_PAIR}))+`, "y");
/** Two texts in quotes that code joins: `'a' + 'b'`. */
const JOINED_RE = /\s*\+\s*(?=\\{0,8}["'`])/y;

/**
 * Where the value that begins at `start` ends. `code`: it is one text in quotes, or several joined with `+`. Else it is a word as a
 * shell reads one: quoted and unquoted parts in a row (`a"b c"d`, `'it'\\''s'`, `"a""b"`) and escaped characters. `odd`: whether an odd
 * number of such quotes stands before the value, so that the next one may be the end of a text around it. `word`: the value is
 * only the end of its word (`-u me:"v w"`), so quotes around it are masked with it and what follows them is the value's too.
 */
function valueEnd(text: string, start: number, code: boolean, word: boolean, odd: (quote: string) => boolean): number {
  let i = start;
  /** Nothing but one text in quotes so far, which keeps them when it is masked: a sign after them is not the value's. */
  let quoted = !word;
  let first: string | undefined;
  while (i < text.length) {
    const escape = /^\\{0,8}(?=["'`])/.exec(text.slice(i, i + 9))?.[0];
    if (i === start) first = escape;
    if (escape === undefined) {
      if (code || (quoted && i > start && !goesOn(text[i]))) return i;
      VALUE_RUN_RE.lastIndex = i;
      const run = VALUE_RUN_RE.exec(text)?.[0].length ?? 0;
      if (run === 0) return i;
      i += run;
      quoted = false;
      continue;
    }
    const quote = text[i + escape.length]!;
    const next = text[i + escape.length + 1];
    if (i > start && escape !== "" && !(escape === first && text[i - 1] === quote)) {
      // An escaped quote inside a word is a character of it, or ends a text around the value.
      const opens = /^\\{0,8}["'`]/.exec(text.slice(i + escape.length + 1, i + escape.length + 10))?.[0].endsWith(quote) === true;
      if (!goesOn(next) && !(opens && text[i - 1] === quote)) return i;
      i += escape.length + 1;
      if (!opens) quoted = false;
      continue;
    }
    // The end of a text around the value. At its start only a backtick is taken for that: `'TOKEN=' x'` may be a value too.
    if ((i > start || quote === "`") && odd(quote) && !goesOn(next)) return i;
    if (quote === "`" && !code && i > start) {
      // PowerShell's escape, unless it ends a text around the value.
      if (next === undefined) return i;
      i += 2;
      quoted = false;
      continue;
    }
    const end = quotedEnd(text, i);
    // Nothing closes it: the rest may all be the value, unless this is the quote that ends a text around it.
    if (end < 0) return i > start || (escape === "" && odd(quote)) ? i : text.length;
    quoted &&= i === start;
    i = end;
    if (code) {
      // `'it''s'`: PowerShell's quote in a text of the same quotes.
      if (text[i] === quote) continue;
      JOINED_RE.lastIndex = i;
      const joined = JOINED_RE.exec(text);
      if (!joined) return i;
      i += joined[0].length;
      if (quotedEnd(text, i) < 0) return text.length;
    }
  }
  return i;
}

const NEXT_PAIR_RE = new RegExp(`(?:&&?|\\|\\|?)${NEXT_PAIR}`, "iy");
/**
 * Where the value of cmd's `set NAME=` ends: at the next command, the end of the line or the quote `around` the command. `^` takes the
 * next character with it, and quotes what they hold. Other shells let a `&` in a word stand (`a\\&b`), so one with no space behind it
 * ends the value only at the next space.
 */
function cmdValueEnd(text: string, start: number, around: string | undefined): number {
  let i = start;
  let past = false;
  for (; i < text.length; i += 1) {
    const c = text[i]!;
    if (/[\r\n]/.test(c) || (past && /\s/.test(c))) break;
    if (around !== undefined && text.startsWith(around, i) && !goesOn(text[i + around.length])) break;
    if (c === "&" || c === "|") {
      NEXT_PAIR_RE.lastIndex = i;
      if (/^(?:&&?|\|\|?)(?:\s|$)/.test(text.slice(i, i + 3)) || NEXT_PAIR_RE.test(text)) break;
      past = true;
    } else if (c === "^" || (c === "\\" && /^[&|](?![&|])/.test(text.slice(i + 1, i + 3)))) i += 1;
    else if (c === '"' || (past && (c === "'" || c === "`"))) {
      const end = past ? quotedEnd(text, i) : text.indexOf(c, i + 1) + 1;
      if (end > 0 && !/[\r\n]/.test(text.slice(i, end))) i = end - 1;
    }
  }
  i = Math.min(i, text.length);
  while (i > start && /\s/.test(text[i - 1]!)) i -= 1;
  return i;
}

/** A whole value that is a mask, in quotes or not. */
const MASKED_RE = new RegExp(`^(?:(\\\\{0,8}["'\`])${EXT_MASK}\\1(?=[\\s"'\`,;:()[\\]{}&|<>\\\\]|$)|${EXT_MASK}(?=[\\s"'\`;&|\\\\]|$))`);

/**
 * Replaces the value of each match of `re`, which is its last group: all of it as far as it is sure, or only its first character.
 * `read` gives how the value is shown and where it ends (`valueEnd` unless it says so), or null for a name that is no secret's;
 * `skip` is what stands before the value itself in that group. `refused` shows the value of such a name, which without it is
 * left for what comes next.
 */
function replaceValues(
  text: string, re: RegExp, read: (m: RegExpExecArray) => { show: (value: string) => string; code?: boolean; word?: boolean; skip?: number; end?: number } | null, refused?: (value: string) => string,
): string {
  let out = "";
  let done = 0;
  const seen: Record<string, number> = { '"': 0, "'": 0, "`": 0 };
  const add = (piece: string): void => {
    for (const c of piece.match(/\\[\s\S]|["'`]/g) ?? []) if (c.length === 1) seen[c]! += 1;
    out += piece;
  };
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const sure = m[m.length - 1]!;
    const start = m.index + m[0].length - sure.length;
    add(text.slice(done, start));
    done = start;
    const value = read(m);
    if (value !== null) {
      const from = start + (value.skip ?? 0);
      // Masked already: where it ended was read then, and what follows may read otherwise now.
      const masked = MASKED_RE.exec(text.slice(from, from + 24));
      const end = masked && !(value.word && masked[1]) ? from + masked[0].length : value.end ?? valueEnd(text, from, value.code === true, value.word === true, (q) => seen[q]! % 2 === 1);
      done = Math.max(end, sure.length > 1 ? start + sure.length : start);
      if (done > start) add(value.show(text.slice(start, done)));
    } else if (refused) {
      // `AUTH_URL=/x&&TOKEN="v w"`: the quotes are the next name's value, which is read next.
      const next = /^\\{0,8}["'`]/.test(text.slice(start + sure.length, start + sure.length + 9)) ? /[;&|][\w-]{1,100}=$/.exec(sure.slice(-102))?.[0].length ?? 0 : 0;
      done += sure.length - next;
      add(refused(text.slice(start, done)));
    }
    re.lastIndex = done;
  }
  return out + text.slice(done);
}

/** Where the secret of `-H name:value` and `-u user:password` begins. Without a name and a colon before it, only a text in quotes is read on. */
function namedPart(m: RegExpExecArray): { word?: boolean; skip?: number; end?: number } {
  const value = m[4]!;
  const skip = /^[^\s"'`:]*:/.exec(value)?.[0].length;
  return skip !== undefined ? { skip, word: true } : /^\\{0,8}["'`]/.test(value) ? {} : { end: m.index + m[0].length };
}

/** How a `'` is written inside a shell's single-quoted word, with the backslashes before it: to the program that gets the word they escape it. */
const QUOTE_IN_WORD_RE = /\\{0,7}(?:'"'"'|'\\'')/g;

/**
 * `maskLine` for a text that may hold a shell's single-quoted word with quotes inside it (`bash -c 'x = '"'"'v'"'"''`). Each of
 * those is one character to the program, so the rules get it as one escaped quote, of a depth the text does not use itself.
 */
function maskText(text: string, onSecret: OnSecret): string {
  const free = [1, 3, 5, 7].filter((n) => !new RegExp(`(?:^|[^\\\\])\\\\{${n}}'`).test(text.replace(QUOTE_IN_WORD_RE, " ")));
  const depths = new Map([...new Set(text.match(QUOTE_IN_WORD_RE))].map((written, i) => [written, free[i]]));
  const back = (t: string): string => t.replace(/(?<!\\)\\{1,7}'/g, (all) => [...depths].find(([, n]) => n === all.length - 1)?.[0] ?? all);
  const line = text.replace(QUOTE_IN_WORD_RE, (written) => `${"\\".repeat(depths.get(written) ?? 0)}'`);
  return depths.size > 0 && back(line) === text ? back(maskLine(line, onSecret)) : maskLine(text, onSecret);
}

/**
 * The argument rule for free text: a shell line, an error message, printed JSON. The text rules find a name by a hint and then
 * read it whole: when it is no secret's, its value is read again on its own, so that `AUTH_URL=/x;TOKEN=v` still masks `v`.
 */
function maskLine(text: string, onSecret: OnSecret, nested = false): string {
  const m = (v: string): string => inQuotes(v, (inner) => {
    // What the program gets has no quotes and escapes in it, and that is what a message may repeat.
    if (inner !== EXT_MASK && /["'\\^`]/.test(inner)) onSecret(inner.replace(/[\\^`]([\s\S])|["']/g, "$1"));
    return mask(inner, onSecret);
  });
  const of = (name: string) => (v: string): string => (isLoginChoice(name, v) ? v : m(v));
  // Once only: values do not overlap, so the second reading stays linear.
  const again = (v: string): string => (nested ? v : maskLine(v, onSecret, true));
  let t = maskTextMaps(maskJsonText(maskJsonProperties(text, onSecret), onSecret), onSecret)
    .replace(TEXT_URL_RE, (all) => {
      const url = withoutEnding(all, "\\");
      return maskUrl(url, onSecret) + all.slice(url.length);
    })
    .replace(KEY_SHAPE_RE, (_all, before: string, key: string) => before + mask(key, onSecret));
  // First the forms that say exactly where a name stands: the rules after them read on to the end of a word, names and all.
  t = replaceValues(t, TEXT_SET_QUOTED_RE, (c) => {
    if (!isSecretName(c[4]!)) return null;
    const quote = c[3]!;
    let end = quotedEnd(c.input, c.index + c[1]!.length + c[2]!.length);
    // For cmd the last quote is the end, not one with more right behind it.
    while (end > 0 && goesOn(c.input[end])) {
      const next = c.input.indexOf(quote, end);
      end = next < 0 ? c.input.length : next + quote.length;
    }
    if (end > 0 && c.input.startsWith(quote, end - quote.length)) end -= quote.length;
    return { show: (v) => mask(v, onSecret), end: end < 0 ? c.index + c[0].length : end };
  });
  t = replaceValues(t, TEXT_CALL_RE, (c) => {
    const env = /env/i.test(c[1]!) || ENV_BEFORE_RE.test(c.input.slice(Math.max(0, c.index - 9), c.index));
    return (env ? isSecretVariable : isSecretInCode)(c[2]!) ? { show: of(c[2]!), code: true } : null;
  });
  // A bare name before a `=` is the rules' below.
  t = replaceValues(t, TEXT_PAIR_RE, (c) => (isSecretInCode(c[3]!) && (c[2] !== "" || !/^\s*=\s*$/.test(c[4]!)) ? { show: of(c[3]!), code: true } : null));
  t = replaceValues(t, TEXT_CODE_RE, (c) => {
    const [, before, name, sign] = c as unknown as [string, string, string, string];
    // A shell's own assignment is the next rule's, which reads the name as widely as a flag's.
    if (sign === "=" && !/[$.:]/.test(before)) return null;
    const at = c.index + before.length;
    const lead = c.input.slice(Math.max(0, at - 20), at);
    const secret = ENV_BEFORE_RE.test(lead) ? isSecretVariable(name) : isSecretInCode(name) || (/^keys?$/i.test(name) && KEY_OWNER_RE.test(lead));
    return secret ? { show: of(name), code: /^\\{0,8}["'`]/.test(c.input.slice(c.index + c[0].length - 1)) } : null;
  });
  t = replaceValues(t, TEXT_SET_RE, (c) => (isSecretVariable(c[3]!) ? { show: m } : null));
  t = replaceValues(t, TEXT_CMD_SET_RE, (c) =>
    isSecretName(c[4]!) ? { show: m, end: cmdValueEnd(c.input, c.index + c[0].length - 1, c[2]) } : null);
  t = replaceValues(t, TEXT_HEADER_RE, (c) => ({ ...namedPart(c), show: (v) => inQuotes(v, (inner) => maskHeader(inner, onSecret)) }));
  // "Basic authentication required" is a sentence; a credential has a digit, a capital or a symbol in it. A mask counts as
  // one character: a short value masked by another rule must not grow into a credential the next time.
  t = t.replace(TEXT_AUTH_RE, (all, scheme: string, space: string, value: string) => {
    const credential = withoutEnding(value, ";\\");
    if (!/[0-9A-Z=_+/-]/.test(credential) || credential.replaceAll(EXT_MASK, "•").length < 8) return all;
    return scheme + space + mask(credential, onSecret) + value.slice(credential.length);
  });
  t = replaceValues(t, TEXT_FLAG_RE, (f) => (isSecretName(f[2]!) ? { show: m } : null), again);
  t = replaceValues(t, TEXT_ENV_RE, (c) => ({
    skip: /^(?:[A-Za-z_]\w*=)?/.exec(c[4]!)![0].length,
    show: (v) => inQuotes(v, (inner) => inner.replace(/^([A-Za-z_]\w*)=([\s\S]*)$/, (_pair, name: string, value: string) => `${name}=${inQuotes(value, (bare) => mask(bare, onSecret, name))}`)),
  }));
  t = replaceValues(t, TEXT_USER_RE, (c) => ({ ...namedPart(c), show: (v) => inQuotes(v, (inner) => maskUserPassword(inner, onSecret)) }));
  t = replaceValues(t, TEXT_ASSIGN_RE, (c) => (isSecretName(c[2]!) ? { show: of(c[2]!) } : null), again);
  return replaceValues(t, TEXT_NAMED_RE, (c) =>
    isSecretName(c[2]!) && !PROSE_RE.test(c[4]!.replace(/^["']|["']$/g, "")) ? { show: of(c[2]!) } : null, again);
}

function maskArgs(args: readonly unknown[], onSecret: OnSecret): unknown[] {
  let next: "secret" | "header" | "env" | "user" | null = null;
  return args.map((arg, i) => {
    const expected = next;
    next = null;
    if (typeof arg !== "string") return maskNode(arg, "", onSecret);
    if (expected === "header") return maskHeader(arg, onSecret);
    if (expected === "env") return maskAssignment(arg, onSecret) ?? maskText(arg, onSecret);
    if (expected === "user") return maskText(maskUserPassword(arg, onSecret), onSecret);
    if (expected === "secret" && !arg.startsWith("--")) return mask(arg, onSecret);
    const before = i > 0 ? args[i - 1] : null;
    if (typeof before === "string") {
      // `setx NAME value`, with one option of its own (`/M`); `env "NAME=a value"`: here the words are apart.
      const setter = args[i - (/^\/\w+$/.test(String(args[i - 2])) ? 3 : 2)];
      if (/^(?:setx(?:\.exe)?|setenv)$/i.test(String(setter)) && /^\w+$/.test(before) && isSecretVariable(before)) return mask(arg, onSecret);
      const name = /^(?:env|set|export)$/i.test(before) ? /^(\w+)=/.exec(arg)?.[1] : undefined;
      if (name !== undefined && isSecretName(name)) return maskAssignment(arg, onSecret) ?? arg;
    }

    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const value = eq < 0 ? null : arg.slice(eq + 1);
    if (HEADER_FLAGS.has(flag) || ENV_FLAGS.has(flag)) {
      const header = HEADER_FLAGS.has(flag);
      if (value === null) {
        next = header ? "header" : "env";
        return arg;
      }
      const shown = header ? maskHeader(value, onSecret) : maskAssignment(value, onSecret);
      return shown === null ? maskText(arg, onSecret) : `${flag}=${shown}`;
    }
    if (USER_FLAGS.has(flag)) {
      if (value !== null) return `${flag}=${maskUserPassword(value, onSecret)}`;
      next = "user";
      return arg;
    }
    if (/^-u(?:[^\s:-][^\s:]*)?:/.test(arg)) return `-u${maskUserPassword(arg.slice(2), onSecret)}`;
    if (isSecretFlag(flag)) {
      if (value !== null) return `${flag}=${mask(value, onSecret)}`;
      next = "secret";
      return arg;
    }
    if (/^-H./.test(arg)) return `-H${maskHeader(arg.slice(2), onSecret)}`;
    const attached = /^-e[A-Za-z_]\w*=/.test(arg) ? maskAssignment(arg.slice(2), onSecret) : null;
    if (attached !== null) return `-e${attached}`;
    return maskText(arg, onSecret);
  });
}

/** Masks every string and number below a `headers` or `env` key, keeping the names. */
function maskAll(value: unknown, onSecret: OnSecret, envName?: string): unknown {
  if (typeof value === "string") return mask(value, onSecret, envName);
  if (typeof value === "number" || typeof value === "boolean") return mask(String(value), onSecret, envName);
  if (Array.isArray(value)) return value.map((v) => maskAll(v, onSecret, envName));
  if (typeof value === "object" && value !== null) return mapObject(value, (v) => maskAll(v, onSecret, envName));
  return value;
}

function mapObject(value: object, fn: (v: unknown, key: string) => unknown): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fn(v, k)]));
}

function maskNode(value: unknown, key: string, onSecret: OnSecret): unknown {
  if (/^env/i.test(key) && SECRET_MAP_KEY_RE.test(key) && asRecord(value)) return mapObject(value as object, (v, name) => maskAll(v, onSecret, name));
  if (SECRET_MAP_KEY_RE.test(key)) return maskAll(value, onSecret);
  if (typeof value === "string") {
    if (isSecretName(key)) return isLoginChoice(key, value) ? value : mask(value, onSecret);
    return /url$/i.test(key) ? maskUrl(value, onSecret) : maskText(value, onSecret);
  }
  if (Array.isArray(value)) return key === "args" ? maskArgs(value, onSecret) : value.map((v) => maskNode(v, key, onSecret));
  if (typeof value === "object" && value !== null) return mapObject(value, (v, k) => maskNode(v, k, onSecret));
  return value;
}

const ignore: OnSecret = () => {};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * A copy of a server's config with no secret in it: header and environment values; an address's user name and password (a mask
 * before its `@`), query values, fragment and the tokens in its path; the value of a flag or a key whose name is a secret's
 * (`isSecretName`); the password of `-u user:password`; and a key known by its shape (`sk-ant-…`, `ghp_…`, a JWT) wherever it
 * stands. Names are kept. A config with none of these comes back equal, and redacting twice changes nothing.
 */
export function redactMcpConfig(config: unknown): RedactedMcpConfig {
  return asRecord(maskNode(config, "", ignore)) ?? {};
}

/**
 * A hook's object with its header values and its address's secrets masked. The command, prompt and arguments stay as written:
 * they are what the user edits.
 */
export function redactHookConfig(config: Record<string, unknown>): Record<string, unknown> {
  return mapObject(config, (v, k) =>
    SECRET_MAP_KEY_RE.test(k) ? maskAll(v, ignore) : k === "url" && typeof v === "string" ? maskUrl(v, ignore) : v);
}

/** What a server does when it starts, in the words every confirmation uses. `headersHelper` makes an address run a program too. */
export function mcpDefinitionNote(definition: unknown): string {
  const d = asRecord(definition) ?? {};
  if (typeof d.command === "string") return "It is a program that runs on this computer with your permissions.";
  return d.headersHelper === undefined
    ? "Claude connects to this address."
    : "Claude connects to this address, and runs the program in “headersHelper” on this computer with your permissions.";
}

/** An address with its user name and password removed and its query values and fragment masked. */
export function redactUrl(url: string): string {
  return maskUrl(url, ignore);
}

/** A variable that may hold a secret, by its name. Wider than `SECRET_WORD_RE`: a wrong yes only hides a word of an error. */
const SECRET_ENV_NAME_RE = /key|token|secret|pass|pwd|auth|cred|cookie|session|private|signature|cert|pin|code|salt|hash|webhook|dsn|otp|mfa|(?:^|_)pat(?:_|$)/i;
/** What everybody's variables hold: a port, this computer, a mode, a folder of the system. */
const ORDINARY_ENV_VALUE_RE = new RegExp(`^(?:${[
  "\\d{1,5}",
  "production|development|staging|enabled|disabled|default|warning|verbose",
  "(?:https?://)?(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[?::1\\]?)(?::\\d{1,5})?(?:/[\\w./-]{0,200})?",
  "~(?:/[^\\s;=?#]*)?",
  "/(?:Applications|Library|System|Users|Volumes|bin|etc|home|mnt|opt|private|srv|tmp|usr|var)(?:/[^\\s;=?#]*)?",
  "[A-Za-z]:[\\\\/][^\\s;=?#]*",
].join("|")})$`);

/**
 * The values `redactMcpConfig` masks, for `scrubSecrets`. Left out is what is no secret and would garble the message: a value
 * shorter than four characters (`1`, `on`), and an ordinary value of a variable whose name does not say it is one (`PORT=3000`).
 */
export function mcpSecretValues(config: unknown): string[] {
  const found = new Set<string>();
  maskNode(config, "", (v, envName) => {
    if (envName !== undefined && !SECRET_ENV_NAME_RE.test(envName) && ORDINARY_ENV_VALUE_RE.test(v)) return;
    if (v.length >= 4) found.add(v);
  });
  return [...found];
}

/** The other ways one secret can be spelled in a message. */
function spellings(value: string): string[] {
  const out = [value, value.trim(), JSON.stringify(value).slice(1, -1)];
  const credential = /^\s*(?:Bearer|Basic|Token)\s+(\S[\s\S]*)$/i.exec(value)?.[1];
  if (credential) out.push(credential.trim());
  for (const spell of [encodeURIComponent, decodeURIComponent]) {
    try {
      out.push(spell(value));
    } catch {
      // A lone surrogate, or a `%` that encodes nothing, has no such spelling.
    }
  }
  return out;
}

/** A value such as `node` or `debug`: removing it would garble the message, and it is no secret. */
const PLAIN_WORD_RE = /^[a-z]{1,6}$/i;

/**
 * Free text (a message from `claude`) without the given secret values, and with the rules of `redactMcpConfig` applied to what
 * looks like an address, a flag, a header or JSON. A given value that is one short plain word is left in.
 */
export function scrubSecrets(text: string, values: readonly string[]): string {
  const all = [...new Set(values.flatMap(spellings))].filter((v) => v.trim() !== "" && v !== EXT_MASK && !PLAIN_WORD_RE.test(v));
  // Longest first, so a value that contains another is removed whole.
  all.sort((a, b) => b.length - a.length);
  let out = text;
  // A short number is not looked for inside a longer one: `3000` is no part of `30000 ms`.
  for (const v of all) out = /^\d{1,6}$/.test(v) ? out.replace(new RegExp(`(?<!\\d)${v}(?!\\d)`, "g"), EXT_MASK) : out.split(v).join(EXT_MASK);
  return maskText(out, ignore);
}

const CONNECTION_STATUSES: ReadonlySet<string> = new Set<McpConnectionStatus>(["connected", "failed", "needs-auth", "pending", "disabled"]);

/** One row of `mcpServerStatus()` with only the fields named in `McpStatusRow`, redacted. A status this build does not know reads as `pending`: it claims nothing. */
export function redactMcpStatus(row: unknown): McpStatusRow {
  const r = asRecord(row) ?? {};
  const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
  const out: McpStatusRow = {
    name: str(r.name) ?? "",
    status: typeof r.status === "string" && CONNECTION_STATUSES.has(r.status) ? (r.status as McpConnectionStatus) : "pending",
  };
  const scope = str(r.scope);
  if (scope) out.scope = scope;
  const source = str(r.source);
  if (source) out.source = source;
  const error = str(r.error);
  if (error) out.error = scrubSecrets(error, mcpSecretValues(r.config));
  const info = asRecord(r.serverInfo);
  if (info) out.serverInfo = { name: str(info.name) ?? "", version: str(info.version) ?? "" };
  if (asRecord(r.config)) out.config = redactMcpConfig(r.config);
  if (Array.isArray(r.tools)) {
    out.tools = r.tools.map((t) => (typeof t === "string" ? t : str(asRecord(t)?.name))).filter((t): t is string => t !== undefined);
  }
  return out;
}

/* ── Putting masked values back ─────────────────────────────────────────── */

/** An edit holds a mask where nothing is stored. The message names the part and is safe to show. */
export class MaskedValueError extends Error {
  constructor(part: string) {
    super(`There is no stored value to keep for ${part}. Type the value.`);
    this.name = "MaskedValueError";
  }
}

const sameValue = (a: unknown, b: unknown): boolean => canonicalMcpDefinition(a) === canonicalMcpDefinition(b);
const hasScheme = (s: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(s);

function withoutMask(text: string, part: string): string {
  if (text.includes(EXT_MASK)) throw new MaskedValueError(part);
  return text;
}

const queryName = (p: string): string => (p.includes("=") ? p.slice(0, p.indexOf("=")) : "");

/** An edited address with its masked user part, path tokens, query values and fragment put back: each by its place or name. */
function mergeUrl(stored: string, sent: string, part: string): string {
  if (sent === maskUrl(stored, ignore)) return stored;
  const was = splitUrl(stored);
  const now = splitUrl(sent);
  const wasQuery = was.query.slice(1).split("&");
  const seen = new Map<string, number>();
  const query = now.query.slice(1).split("&").map((p) => {
    const name = queryName(p);
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    if (p !== EXT_MASK && p !== `${name}=${EXT_MASK}`) return withoutMask(p, part);
    const old = was.query === "" ? undefined : wasQuery.filter((q) => queryName(q) === name && q.includes("=") === p.includes("="))[nth];
    if (old === undefined) throw new MaskedValueError(part);
    return old;
  }).join("&");
  let fragment = now.fragment;
  if (fragment === `#${EXT_MASK}`) {
    if (was.fragment.length < 2) throw new MaskedValueError(part);
    fragment = was.fragment;
  }
  let userInfo = now.userInfo;
  if (userInfo === EXT_MASK) {
    if (was.userInfo === null) throw new MaskedValueError(part);
    userInfo = was.userInfo;
  }
  const path = mergePath(was.path, now.path, part);
  const before = now.scheme + (userInfo === null ? "" : `${withoutMask(userInfo, part)}@`) + withoutMask(now.host, part) + path;
  return before + (now.query === "" ? "" : `?${query}`) + withoutMask(fragment, part);
}

/** Masks in an edited path that could each stand for another stored token. */
class AmbiguousMaskError extends MaskedValueError {
  constructor(part: string) {
    super(part);
    this.message = `The hidden parts of ${part} cannot be matched to the stored ones. Keep them where they were, or type the values.`;
  }
}

/**
 * An edited path with its masked tokens put back. With as many masks as stored tokens, each mask is the token of its rank, so
 * parts can be added and removed around them. Else a mask is the token at its place counted from the start or from the end,
 * and is refused when those two are different tokens.
 */
function mergePath(stored: string, sent: string, part: string): string {
  const was = stored.split("/");
  const now = sent.split("/");
  const tokens = was.filter((p) => isPathToken(p));
  const masks = now.filter((p) => p === EXT_MASK).length;
  let rank = 0;
  return now.map((p, i) => {
    if (p !== EXT_MASK) return withoutMask(p, part);
    rank += 1;
    if (masks === tokens.length) return tokens[rank - 1]!;
    const near = [was[i], was[i + was.length - now.length]].filter((t): t is string => t !== undefined && isPathToken(t));
    if (near.length === 0) throw new MaskedValueError(part);
    if (near.some((t) => t !== near[0])) throw new AmbiguousMaskError(part);
    return near[0]!;
  }).join("/");
}

/**
 * Edited arguments. One that reads as a stored one was shown is that stored one, found by its own text and the flag before it,
 * so arguments can be added, removed and moved around it. Two stored secrets that were shown alike are told apart only while
 * both are still there.
 */
function mergeArgs(stored: readonly unknown[], sent: readonly unknown[], part: string): unknown[] {
  const shown = maskArgs(stored, ignore);
  const keyAt = (list: readonly unknown[], i: number): string => {
    const prev = i > 0 ? list[i - 1] : null;
    return JSON.stringify([typeof prev === "string" && FLAG_RE.test(prev) ? prev : null, list[i]]);
  };
  const places = (list: readonly unknown[]): Map<string, number[]> => {
    const out = new Map<string, number[]>();
    list.forEach((_, i) => {
      const key = keyAt(list, i);
      const at = out.get(key);
      if (at) at.push(i);
      else out.set(key, [i]);
    });
    return out;
  };
  const storedAt = places(shown);
  const sentAt = places(sent);
  const used = new Map<string, number>();
  return sent.map((arg, i) => {
    const here = `argument ${i + 1}${part === "args" ? "" : ` of ${part}`}`;
    const key = keyAt(sent, i);
    const from = storedAt.get(key);
    const nth = used.get(key) ?? 0;
    used.set(key, nth + 1);
    if (from) {
      const alike = from.every((p) => sameValue(stored[p], stored[from[0]!]));
      if (alike) return stored[from[0]!];
      if (from.length === sentAt.get(key)!.length) return stored[from[nth]!];
      throw new MaskedValueError(here);
    }
    if (typeof arg !== "string") return mergeNode(undefined, arg, "", here, false);
    // Same place, same number of arguments: only the flag before the value was renamed.
    if (arg === EXT_MASK && stored.length === sent.length && shown[i] === EXT_MASK) return stored[i];
    if (hasScheme(arg)) {
      const now = splitUrl(arg);
      const urls = stored.filter((s): s is string => typeof s === "string" && hasScheme(s));
      const same = urls.filter((s) => splitUrl(s).host.toLowerCase() === now.host.toLowerCase());
      if (same.length === 1) return mergeUrl(same[0]!, arg, here);
    }
    return withoutMask(arg, here);
  });
}

/** `secretMap`: below a `headers` or `env` key, where every value was masked. */
function mergeNode(stored: unknown, sent: unknown, key: string, part: string, secretMap: boolean): unknown {
  if (stored !== undefined && sameValue(secretMap ? maskAll(stored, ignore) : maskNode(stored, key, ignore), sent)) return stored;
  if (typeof sent === "string") {
    return !secretMap && /url$/i.test(key) && typeof stored === "string" ? mergeUrl(stored, sent, part) : withoutMask(sent, part);
  }
  if (Array.isArray(sent)) {
    const was = Array.isArray(stored) ? stored : [];
    return key === "args" && !secretMap ? mergeArgs(was, sent, part) : sent.map((v, i) => mergeNode(was[i], v, key, part, secretMap));
  }
  if (typeof sent === "object" && sent !== null) {
    const was = asRecord(stored) ?? {};
    const below = secretMap || SECRET_MAP_KEY_RE.test(key);
    // A header's name is the same in any case; a variable's is not (`maskedPlaces` reads them the same way).
    const caseless = !secretMap && below && !/^env/i.test(key);
    const own = (k: string): unknown => {
      if (Object.hasOwn(was, k)) return was[k];
      const other = caseless ? Object.keys(was).filter((w) => w.toLowerCase() === k.toLowerCase()) : [];
      return other.length === 1 ? was[other[0]!] : undefined;
    };
    return mapObject(sent, (v, k) => mergeNode(own(k), v, k, part === "" ? k : `${part}.${k}`, below));
  }
  return sent;
}

/**
 * The definition to store for an edit that began from `redactMcpConfig(stored)`. What is sent is what is stored, with one
 * exception: a mask (`EXT_MASK`) stands for the stored value at its place (a header, a variable, a query value, the address's
 * user name and password, an argument found by its own text and the flag before it), and nothing else does. A key, header,
 * variable or argument that is left out is removed. Throws `MaskedValueError` for a mask with nothing stored behind it, so a
 * mask is never written to a file. A mask keeps its value when the address or command changes: show
 * `keptSecretsForNewAddress` first.
 */
export function mergeMaskedDefinition(stored: unknown, sent: McpServerDefinition): McpServerDefinition {
  // A copy: parts that read as they were shown are the stored objects themselves.
  return structuredClone(mergeNode(asRecord(stored) ?? {}, sent, "", "", false)) as McpServerDefinition;
}

/** The same for a hook's object and `redactHookConfig`: only its headers and its address were ever masked. */
export function mergeMaskedHook(stored: Record<string, unknown>, sent: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(mapObject(sent, (v, k) => (SECRET_MAP_KEY_RE.test(k) || k === "url" ? mergeNode(stored[k], v, k, k, false) : v)));
}

/** Scheme, host and port of an address, without the default port; null when it is none. */
function origin(url: unknown): string | null {
  if (typeof url !== "string" || !hasScheme(url)) return null;
  const { scheme, host } = splitUrl(url);
  return (scheme + host).toLowerCase().replace(/^(https:\/\/[^/]*):443$|^(http:\/\/[^/]*):80$/, "$1$2");
}

/** What a mask in an address stands for, each as a phrase. `stored` is the masked address the edit began from, if any. */
function maskedInUrl(url: string, stored: unknown): string[] {
  const { userInfo, path, query, fragment } = splitUrl(url);
  const storedUser = typeof stored === "string" && splitUrl(stored).userInfo !== null;
  return [
    ...(userInfo?.includes(EXT_MASK) && storedUser ? ["user name and password in the address"] : []),
    ...(path.includes(EXT_MASK) ? ["part of the address"] : []),
    ...query.slice(1).split("&").filter((p) => p.includes(EXT_MASK)).map((p) => (queryName(p) ? `${queryName(p)} value of the address` : "value after the ? of the address")),
    ...(fragment.includes(EXT_MASK) ? ["value after the # of the address"] : []),
  ];
}

/** What a mask among a program's arguments stands for, each as a phrase. */
function maskedInArgs(args: readonly unknown[]): string[] {
  return args.flatMap((arg, i) => {
    if (typeof arg !== "string" || !arg.includes(EXT_MASK)) return [];
    const prev = i > 0 ? args[i - 1] : null;
    const named = /^(?:-[eH]|--env=|--header=)?([A-Za-z_][\w-]*)(?:=|\s*:)/.exec(arg)?.[1] ?? /^(--?[\w.-]+)=/.exec(arg)?.[1];
    if (named !== undefined) return [`${named} argument`];
    return [typeof prev === "string" && FLAG_RE.test(prev) ? `${prev} argument` : `argument ${i + 1}`];
  });
}

/**
 * Every place of `sent` that holds a mask, each as a phrase. A header, a variable or an address's user part with nothing
 * stored in `stored` (the masked definition the edit began from) is left out: the save refuses that mask anyway.
 */
function maskedPlaces(sent: unknown, stored: unknown, key: string, path: string): string[] {
  if (typeof sent === "string") {
    if (!sent.includes(EXT_MASK)) return [];
    if (/url$/i.test(key) && hasScheme(sent)) return maskedInUrl(sent, stored);
    return [`${path} value`];
  }
  if (Array.isArray(sent)) return key === "args" ? maskedInArgs(sent) : sent.flatMap((v) => maskedPlaces(v, undefined, key, path));
  const map = asRecord(sent);
  if (!map) return [];
  const was = asRecord(stored) ?? {};
  if (SECRET_MAP_KEY_RE.test(key)) {
    const what = /^env/i.test(key) ? "variable" : "header";
    const names = new Set(Object.keys(was).map((n) => (what === "header" ? n.toLowerCase() : n)));
    return Object.entries(map)
      .filter(([name, v]) => JSON.stringify(v ?? null).includes(EXT_MASK) && names.has(what === "header" ? name.toLowerCase() : name))
      .map(([name]) => `${name} ${what}`);
  }
  return Object.entries(map).flatMap(([k, v]) => maskedPlaces(v, was[k], k, path === "" ? k : `${path}.${k}`));
}

/** Words of a name that says its value is an address: `API_BASE_URL`, `--host`, `authServerMetadataUrl`. */
const ADDRESS_WORDS: ReadonlySet<string> = new Set([
  "url", "uri", "host", "hostname", "endpoint", "address", "addr", "origin", "domain", "pghost", "pghostaddr",
]);
/** Words of a name whose value is an address when it reads as one (`--server h:443`, `HTTPS_PROXY`), and else a word (`--api v2`). */
const SERVER_WORDS: ReadonlySet<string> = new Set(["server", "proxy", "registry", "api", "remote", "upstream", "gateway"]);
/** Whether a word, or the one it is the plural of (`BOOTSTRAP_SERVERS`, `ES_HOSTS`, `ADDRESSES`), is one of `set`. */
const isOneOf = (set: ReadonlySet<string>, word: string): boolean =>
  set.has(word) || (word.endsWith("s") && (set.has(word.slice(0, -1)) || (word.endsWith("es") && set.has(word.slice(0, -2)))));
const IP = String.raw`(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\]`;
/** A host name with a dot and a top-level name of letters, as `api.example.com`; not a version (`1.2.3`). */
const HOST_NAME = String.raw`localhost|[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z][a-z\d-]*`;
/** A version that ends in a name's letters and is no host: `1.x`, `v1.x`, `1.2.x.x`, `1.0.post1`, `1.0rc1.dev3`. No top-level domain is `x`, `postN` or `devN`. */
const LETTERED_VERSION = String.raw`v?\d+(?:\.\d+)*(?:(?:\.x)+(?:-[a-z\d-]+)?|(?:(?:a|b|rc)\d+)?(?:\.post\d+|(?:\.post\d+)?\.dev\d+))`;
/** A version of three numbers with a pre-release: `1.0.0-next.canary`. It could be a host's name too, so it counts as a version only after a package's `@`. */
const PRE_RELEASE = String.raw`v?\d+\.\d+\.\d+-[a-z\d-]+(?:\.[a-z\d-]+)*`;
/** A bare host, with or without a port. */
const HOST_RE = new RegExp(`^(?!${LETTERED_VERSION}$)(?:${IP}|${HOST_NAME})(?::\\d{1,5})?$`, "i");
/** A host of any name with its port, as the value of a server's name: `kafka:9092`. */
const NAMED_HOST_PORT_RE = /^[a-z\d][a-z\d-]*:\d{1,5}$/i;
/** What is an address wherever it stands: an IP address, or a host name with a port (`10.0.0.1:8080`, `h.example:443`). */
const BARE_ADDRESS_RE = new RegExp(`^(?:(?:${IP})(?::\\d{1,5})?|(?:${HOST_NAME}):\\d{1,5})$`, "i");
/** A login at a host, as ssh and scp take it: `deploy@good.example`, `root@10.0.0.1:22`. */
const USER_HOST_RE = new RegExp(`^[^@\\s/]+@(?!(?:${LETTERED_VERSION}|${PRE_RELEASE})$)(?:${IP}|${HOST_NAME})(?::\\d{1,5})?$`, "i");
/** What an email looks like: as `USER_HOST_RE`, with a host name that has a top-level domain, and no port. */
const EMAIL_RE = /^[^@\s/:]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z][a-z\d-]*$/i;
/** Last words of a name that say it holds who somebody is: `JIRA_USERNAME`, `--user`, `gitEmail` (and `USER_NAME`), `SMTP_FROM`. */
const PERSON_WORDS: ReadonlySet<string> = new Set([
  "user", "username", "email", "mail", "login", "account", "owner", "author", "contact", "from", "sender", "recipient",
]);
/** A word anywhere in a name that says its value belongs to a mail (`EMAIL_TO`, `smtpReplyTo`). */
const MAIL_WORDS: ReadonlySet<string> = new Set(["email", "mail", "smtp", "imap"]);
/** Words that say a user is one at a host: `SSH_USER` may hold `deploy@h.example`. */
const LOGIN_WORDS: ReadonlySet<string> = new Set([
  "ssh", "scp", "sftp", "ftp", "rsync", "deploy", "target", "jump", "bastion", "tunnel", "machine", "node",
  "server", "proxy", "registry", "remote", "upstream", "gateway",
]);
/** The comma between two addresses of a list: `https://a.example,https://b.example`. */
const URL_LIST_RE = /,(?=[a-z][a-z0-9+.-]{0,20}:\/\/)/i;
/** Where a shell line or a sentence splits into words. */
const WORD_GAP_RE = /[\s"'`;|&()<>]+/;

const nameWords = (name: string): string[] => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);

/** Whether a flag, variable or key is named for a person or a mail and not for a way to log in somewhere. Its email is no address. */
function namesPerson(name: string, words: readonly string[]): boolean {
  if (words.some((w) => LOGIN_WORDS.has(w))) return false;
  const last = words[words.length - 1]!;
  return USER_FLAGS.has(name) || isOneOf(PERSON_WORDS, last) || (last === "name" && words[words.length - 2] === "user") || words.some((w) => isOneOf(MAIL_WORDS, w));
}

const isWordCode = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/**
 * Where a `--flag=` or `NAME=` that starts at `at` ends (after its `=`), or -1. By hand and forward only, so a word of many
 * (`A=B=…=v`) is read in linear time.
 */
function nameEnd(text: string, at: number): number {
  let i = at;
  if (text.charCodeAt(i) === 45) {
    // `-` and then letters, digits, `_`, `.` or `-` (which takes the second dash of `--flag`).
    for (i += 1; isWordCode(text.charCodeAt(i)) || text.charCodeAt(i) === 46 || text.charCodeAt(i) === 45; i += 1);
    return i > at + 1 && text.charCodeAt(i) === 61 ? i + 1 : -1;
  }
  const first = text.charCodeAt(i);
  if (!(isWordCode(first) && !(first >= 48 && first <= 57))) return -1;
  for (i += 1; isWordCode(text.charCodeAt(i)); i += 1);
  return text.charCodeAt(i) === 61 ? i + 1 : -1;
}

/** The addresses one word (no spaces) holds: one, or several with commas between them (`h1:9092,h2:9092`). `name` is the flag or key it is the value of. */
function addressOfWord(word: string, name: string): string[] {
  let at = 0;
  // `--host=h`, `NAME=h`: the value, named by its own name; the last name of `A=B=h`.
  for (let end = nameEnd(word, at); end > 0; end = nameEnd(word, at)) {
    name = word.slice(at, end - 1);
    at = end;
  }
  const text = word.slice(at);
  if (text === "" || text.includes(EXT_MASK)) return [];
  const words = nameWords(name);
  const named = words.some((w) => isOneOf(ADDRESS_WORDS, w));
  const server = words.some((w) => isOneOf(SERVER_WORDS, w));
  const person = namesPerson(name, words);
  return text.split(",").filter((one) => one !== "" && (named
    || (server && (HOST_RE.test(one) || NAMED_HOST_PORT_RE.test(one)))
    || BARE_ADDRESS_RE.test(one)
    || (USER_HOST_RE.test(one) && !(person && EMAIL_RE.test(one))))).map((one) => one.toLowerCase());
}

/**
 * Where a definition sends to, as texts to compare: the scheme, host and port of every address in any of its values; the
 * value of an argument, a variable or a key whose name says it is an address (`--host h`, `--host=h`, `API_HOST: h`), or names
 * a server and holds a host (`--server h:443`, `HTTPS_PROXY: h:3128`); and an IP address, a host and port or a login at a host
 * (`deploy@h.example`) anywhere, a word of a shell line included, but not an email in a value named for a person or a mail
 * (`JIRA_USERNAME`, `--user`, `SMTP_FROM`). A list with commas is read item by item. A masked value counts for none: it is the
 * stored one.
 */
function addressesOf(value: unknown, name = ""): string[] {
  if (typeof value === "string") {
    const urls = value.match(TEXT_URL_RE) ?? [];
    if (urls.length > 0) return urls.flatMap((u) => u.split(URL_LIST_RE)).map((u) => origin(u) ?? u);
    const text = value.trim();
    if (!/\s/.test(text)) return addressOfWord(text, name);
    // A value with spaces that is named for an address is one, whole; else each of its words is read on its own.
    if (nameWords(name).some((w) => isOneOf(ADDRESS_WORDS, w))) return text.includes(EXT_MASK) ? [] : [text.toLowerCase()];
    return text.split(WORD_GAP_RE).flatMap((w) => addressOfWord(w, ""));
  }
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => {
      const prev: unknown = value[i - 1];
      return addressesOf(v, typeof prev === "string" && FLAG_RE.test(prev) ? prev : name);
    });
  }
  const map = asRecord(value);
  return map ? Object.entries(map).flatMap(([k, v]) => addressesOf(v, k)) : [];
}

/** True when `sent` sends to an address that `stored` has nowhere (`addressesOf`). One removed takes nothing anywhere. */
function hasNewAddress(stored: unknown, sent: unknown): boolean {
  const before = new Set(addressesOf(stored));
  return addressesOf(sent).some((a) => !before.has(a));
}

/**
 * How the package or image a launcher runs names its version: npm's `pkg@1.2`, pip's `pkg==1.2` (and uv's `pkg@1.2`), `img:1.2`.
 * `requirement`: pip's, with the ranges it takes (`pkg>=1,<2`), for a word that reaches the launcher through no shell.
 */
type VersionForm = "npm" | "pip" | "requirement" | "image";

/**
 * A command that runs another program, named by its first argument that is no option: a package, a script, a module, an image
 * or a command. `sub`: words before it, which are not it (`docker run`, `uv tool run`); `needsSub`: without one of them next it is
 * another program of that name; `value`: options whose value is the next argument; `names`: options whose value is (part of) what
 * runs (`npx --package p`, a folder: `uv --directory /p`); `extras`: options whose value is loaded beside it (`uv run --with p`);
 * `loads`: options whose value decides what else runs or is read there, which a sentence does not name: a file of code, of
 * settings or of variables, the program it runs with, a folder of this computer it is given (`npx --node-options …`,
 * `docker run -v /p:/app`); `joined`: the same, with a value only after `=`;
 * `runs`: options whose value is the word that runs (`python -m mod`); `ends`: options whose value is code or a line and stands
 * for the whole program (`node -e code`); `line`: an option after which everything, itself included, is the program (`sh -c`,
 * `bash -lc`); `plus`: `+o` is an option too. `booleans`: the options known to take no value. Any other option may take the next
 * word or not, so both readings are part of the program: a change of either counts, at the cost of one more press when the next
 * word was the program's own argument.
 * `command`: its arguments are a command line of its own after its own words, which `own` matches (`cmd /c`, `env A=1`). What
 * runs may be a launcher itself (`uv run python s.py`), and is read the same way. `form`: the word it runs is a package or an
 * image, which names its version so; `subForm`: a word of `sub` that says it does (`npm exec`, `uv tool`). `direct`: it hands its
 * words on as they are, through no shell, so `>` and `<` in one are no redirect.
 */
interface Launcher {
  sub?: readonly string[];
  needsSub?: true;
  value?: readonly string[];
  names?: readonly string[];
  extras?: readonly string[];
  loads?: readonly string[];
  joined?: readonly string[];
  runs?: readonly string[];
  ends?: readonly string[];
  line?: RegExp;
  plus?: true;
  booleans?: RegExp;
  command?: true;
  own?: RegExp;
  form?: VersionForm;
  subForm?: Readonly<Record<string, VersionForm>>;
  direct?: true;
}
/** uv's options with a value, for `uv` and `uvx`, those that say which folder or package runs, and those that add packages to it. */
const UV_VALUE = [
  "--index", "-i", "--index-url", "--default-index", "--extra-index-url", "--cache-dir",
  "--color", "--python-preference", "--index-strategy", "--keyring-provider", "--resolution", "--prerelease", "--exclude-newer", "-P", "--upgrade-package",
  "--reinstall-package", "--refresh-package", "--no-binary-package", "--no-build-package", "-C", "--config-setting", "--link-mode", "--allow-insecure-host",
  "--extra", "--group", "--only-group", "--no-group", "--python-platform", "--torch-backend", "--fork-strategy", "-b", "--build-constraints",
];
const UV_NAMES = ["--directory", "--project", "--package", "--from"];
const UV_EXTRAS = ["--with", "--with-editable", "--with-requirements"];
const UV_LOADS = ["-p", "--python", "-f", "--find-links", "--config-file", "--env-file"];
/** Which Python uv or pipx runs with, when it is only a version (`3.12`, `cpython@3.12`, `>=3.11`) and no program's path. */
const PYTHON_FLAGS: ReadonlySet<string> = new Set(["-p", "--python"]);
const PYTHON_VERSION_RE = /^(?:(?:cpython|python|pypy|graalpy|cp|py|pp)[@-]?)?(?:\d[\w.+-]*|[<>=!~][\d\s.,<>=!~*]*)$/i;
const UV_BOOLEANS = new RegExp(`^(?:-[qvnU]+|--(?:${[
  "quiet", "verbose", "no-cache", "offline", "isolated", "no-sync", "frozen", "locked", "no-project", "no-config", "native-tls", "no-progress",
  "no-python-downloads", "managed-python", "no-managed-python", "preview", "no-preview", "all-extras", "no-dev", "dev", "only-dev", "no-default-groups",
  "all-groups", "all-packages", "no-editable", "exact", "active", "no-env-file", "refresh", "reinstall", "upgrade", "compile-bytecode", "no-build",
  "no-binary", "no-build-isolation", "no-sources", "script", "gui-script", "system",
].join("|")}))$`);
const NPM_EXEC: Launcher = {
  value: ["--registry", "--cache", "--loglevel", "--before", "--location"],
  loads: ["--node-options", "--userconfig", "--globalconfig", "--shell", "--script-shell", "--git"],
  names: ["-w", "--workspace", "--prefix", "-p", "--package"], ends: ["-c", "--call"],
  booleans: /^(?:-[yqsd]+|-ws|--(?:yes|no|quiet|silent|verbose|no-install|ignore-existing|prefer-offline|prefer-online|offline|no-audit|no-fund|legacy-peer-deps|force|workspaces|include-workspace-root|no-update-notifier|no-progress))$/,
  form: "npm",
};
const DOCKER: Launcher = {
  sub: ["container", "run", "exec", "compose"],
  value: [
    "-c", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey", "--add-host", "--annotation", "-a", "--attach",
    "--blkio-weight", "--blkio-weight-device", "--cap-add", "--cap-drop", "--cgroup-parent", "--cgroupns", "--cidfile", "--cpu-period", "--cpu-quota",
    "--cpu-rt-period", "--cpu-rt-runtime", "--cpu-shares", "--cpus", "--cpuset-cpus", "--cpuset-mems", "--detach-keys", "--device", "--device-cgroup-rule",
    "--device-read-bps", "--device-read-iops", "--device-write-bps", "--device-write-iops", "--dns", "--dns-option", "--dns-search", "--domainname", "-e",
    "--env", "--expose", "--gpus", "--group-add", "--health-interval", "--health-retries", "--health-start-interval",
    "--health-start-period", "--health-timeout", "-h", "--hostname", "--ip", "--ip6", "--ipc", "--isolation", "--kernel-memory", "--label", "--label-file",
    "--link", "--link-local-ip", "--log-driver", "--log-opt", "--mac-address", "-m", "--memory", "--memory-reservation", "--memory-swap",
    "--memory-swappiness", "--name", "--network", "--net", "--network-alias", "--net-alias", "--oom-score-adj", "--pid", "--pids-limit",
    "--platform", "-p", "--publish", "--pull", "--restart", "--security-opt", "--shm-size", "--stop-signal", "--stop-timeout", "--storage-opt",
    "--sysctl", "--tmpfs", "--ulimit", "-u", "--user", "--userns", "--uts", "--volume-driver", "-w", "--workdir",
  ],
  names: ["--entrypoint"],
  loads: [
    "-v", "--volume", "--mount", "--volumes-from", "--env-file", "--runtime", "--health-cmd", "--config", "--context", "-f", "--file", "--project-directory",
  ],
  booleans: /^(?:-[dDPqit]+|--(?:debug|detach|help|init|interactive|no-healthcheck|oom-kill-disable|privileged|publish-all|quiet|read-only|rm|sig-proxy|tls|tlsverify|tty|use-api-socket|disable-content-trust))$/,
  form: "image",
};
/** A shell: after `-c` (or `-lc`, `-ec`) stand more options, the line it runs and the words it gives to that line; `-o pipefail` takes a value. */
const SHELL: Launcher = {
  value: ["-o", "+o", "-O", "+O"],
  loads: ["--rcfile", "--init-file"],
  line: /^-[a-zA-Z]*c[a-zA-Z]*$/,
  plus: true,
  booleans: /^(?:[-+][abefhikmnprstuvxBCEHPTl]+|--(?:login|norc|noprofile|posix|verbose|restricted|noediting|debugger|protected))$/,
};
const NODE: Launcher = {
  value: ["-C", "--conditions", "--input-type", "--inspect-port", "--title"],
  extras: ["-r", "--require", "--import", "--loader", "--experimental-loader"],
  loads: ["--env-file", "--env-file-if-exists", "--experimental-config-file", "--snapshot-blob"],
  ends: ["-e", "--eval", "-p", "--print"],
  booleans: new RegExp(`^(?:-i|--(?:${[
    "inspect(?:-brk|-wait)?", "enable-source-maps", "no-warnings", "no-deprecation", "throw-deprecation", "pending-deprecation", "trace-[\\w-]+",
    "experimental-[\\w-]+", "no-experimental-[\\w-]+", "harmony[\\w-]*", "expose-gc", "preserve-symlinks(?:-main)?", "watch", "watch-preserve-output", "test",
    "abort-on-uncaught-exception", "frozen-intrinsics", "no-addons", "no-global-search-paths", "disable-proto", "use-openssl-ca", "use-bundled-ca",
    "zero-fill-buffers", "insecure-http-parser",
  ].join("|")}))$`),
};
/** PowerShell: an option may take the next word or all the rest (`-Command npx …`, `-ExecutionPolicy Bypass -File s.ps1`), so from the first one on all of it is the program. */
const POWERSHELL: Launcher = { command: true, line: /^-/ };
const LAUNCHERS: Readonly<Record<string, Launcher>> = {
  npx: NPM_EXEC,
  npm: { ...NPM_EXEC, sub: ["exec", "x", "run", "run-script"], form: undefined, subForm: { exec: "npm", x: "npm" } },
  pnpm: {
    sub: ["dlx", "exec", "run"], value: ["--registry", "--reporter", "--loglevel", "--allow-build", "--resume-from"], names: ["-C", "--dir", "-F", "--filter", "--package"],
    loads: ["--pnpmfile", "--global-pnpmfile", "--node-options", "--script-shell", "--userconfig", "--globalconfig"],
    booleans: /^(?:-[srwc]+|--(?:silent|recursive|workspace-root|shell-mode|parallel|stream|aggregate-output|use-stderr|no-bail|bail|if-present|reporter-hide-prefix|prefer-offline|offline|verbose))$/,
    subForm: { dlx: "npm" },
  },
  yarn: { sub: ["dlx", "exec", "run"], names: ["-p", "--package", "--cwd"], loads: ["--use-yarnrc"], booleans: /^(?:-q|--(?:quiet|silent|verbose|offline|prefer-offline|top-level))$/, subForm: { dlx: "npm" } },
  bunx: { names: ["-p", "--package"], booleans: /^(?:-b|--(?:bun|silent|verbose|no-install|force|no-cache))$/, form: "npm" },
  pnpx: { ...NPM_EXEC, names: ["--prefix", "-p", "--package"], ends: ["-c"] },
  uvx: { value: UV_VALUE, names: UV_NAMES, extras: UV_EXTRAS, loads: UV_LOADS, booleans: UV_BOOLEANS, form: "pip", direct: true },
  uv: { sub: ["run", "tool"], value: UV_VALUE, names: UV_NAMES, extras: UV_EXTRAS, loads: UV_LOADS, runs: ["-m", "--module"], booleans: UV_BOOLEANS, subForm: { tool: "pip" }, direct: true },
  pipx: {
    sub: ["run"], value: ["--index-url", "-i"], names: ["--spec"], loads: ["--python", "--pip-args"],
    booleans: /^(?:-[vq]+|--(?:verbose|quiet|no-cache|system-site-packages|pypackages|include-deps|force))$/, subForm: { run: "pip" }, direct: true,
  },
  node: NODE,
  tsx: { ...NODE, sub: ["watch"], loads: [...NODE.loads!, "--tsconfig"] },
  "ts-node": {
    ...NODE, value: [], loads: [...NODE.loads!, "-P", "--project", "-O", "--compiler-options", "--compilerOptions", "-C", "--compiler", "--cwd"],
    booleans: /^(?:-[TFHs]+|--(?:esm|files|swc|pretty|transpile-only|transpileOnly|prefer-ts-exts))$/,
  },
  python: { value: ["-W", "-X", "--check-hash-based-pycs"], runs: ["-m"], ends: ["-c"], booleans: /^-[bBdEhiIOPqRsSuvVx]+$/ },
  bun: {
    sub: ["run", "x"], value: ["-l", "--loader", "--port"], names: ["--cwd"],
    extras: ["-r", "--preload", "--require", "--import"], loads: ["-c", "--config", "--env-file", "--tsconfig-override", "-d", "--define"],
    booleans: /^(?:-b|--(?:bun|watch|hot|smol|silent|no-install|if-present|inspect(?:-brk|-wait)?|no-clear-screen|verbose|no-env-file|no-deprecation|throw-deprecation|prefer-offline|prefer-latest|no-macros|no-addons))$/,
    subForm: { x: "npm" },
  },
  deno: {
    sub: ["run"], value: ["-L", "--log-level", "--lock", "--cert", "--location"], extras: ["--preload"], loads: ["-c", "--config", "--import-map"], joined: ["--env-file", "--env"],
    booleans: /^(?:-[AqrRWNSE]+|--(?:allow-[\w-]+|deny-[\w-]+|quiet|unstable[\w-]*|no-check|check|watch|reload|no-prompt|no-remote|no-npm|cached-only|node-modules-dir|no-lock|no-config|frozen|no-code-cache|inspect(?:-brk|-wait)?))$/,
  },
  docker: DOCKER,
  podman: DOCKER,
  cmd: { command: true, own: /^\/[a-z](?::\w+)?$/i },
  powershell: POWERSHELL,
  pwsh: POWERSHELL,
  // `-C` and `-P` say where the command is found; `-S` is a whole command line.
  env: {
    command: true, direct: true,
    own: /^(?:[A-Za-z_][\w.-]*=|-$|-[i0v]+$|--(?:ignore-environment|null|debug|list-signal-handling)$|--(?:block|default|ignore)-signal(?:=|$))/,
    value: ["-u", "--unset"], names: ["-C", "--chdir", "-P"], ends: ["-S", "--split-string"],
  },
  sh: SHELL,
  bash: SHELL,
  zsh: SHELL,
  // Many a server's own file is called `mcp`.
  mcp: { sub: ["run", "dev"], needsSub: true },
  fastmcp: { sub: ["run", "dev"], needsSub: true },
};

/**
 * The launcher a command is, by its own name: `/usr/bin/python3.12` is `python`, `npx.cmd` is `npx`; `@scope/mcp` is a package, not
 * a path. `next`: the word after it. `form`: how the word names its version, when it is a package or an image (`tsx@4`, `mcp[cli]`, `node:20`).
 */
function launcherOf(command: string, next: string | undefined, form?: VersionForm): Launcher | undefined {
  if (command.startsWith("@")) return undefined;
  const word = form === undefined ? command : unversioned(command, form).replace(/\[[\w.,-]*\]$/, "");
  const base = word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  const name = /^python\d*(?:\.\d+)?$/.test(base) ? "python" : base;
  const l = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : undefined;
  return l?.needsSub && !(next !== undefined && l.sub!.includes(next)) ? undefined : l;
}

/** An option as its flag and the value joined to it, if any: `--a=b`, `-eA=1`, `-mmod`, `-v/a:/b`. */
function optionOf(arg: string): { flag: string; value: string | undefined } {
  const eq = arg.indexOf("=");
  const flag = eq < 0 ? arg : arg.slice(0, eq);
  if (!flag.startsWith("--") && flag.length > 2) return { flag: arg.slice(0, 2), value: arg.slice(2) };
  return { flag, value: eq < 0 ? undefined : arg.slice(eq + 1) };
}

/**
 * A word of a program, and how it names a version when it is the package or image a launcher runs. Each word is a part of its
 * own and the parts are compared as a list, so a space inside a word never reads as one between two.
 */
interface ProgramPart {
  text: string;
  form?: VersionForm;
  /** No word: the reading went on past where it was unsure (`commandWords`). */
  on?: true;
  /** Compared, and not named in a sentence (`launchedProgram`): an option that loads something beside the program (`Launcher.loads`). */
  unsaid?: true;
  /**
   * The program this word names for sure, without its version: only another one lets a sentence say "another program". Absent
   * for a command line, code, an option's extra and every word that only an unsure reading takes for a program.
   */
  named?: string;
}

const isOption = (word: string | undefined, plus = false): boolean =>
  word !== undefined && word.length > 1 && (word.startsWith("-") || (plus && word.startsWith("+")));

/** What a launcher's own words lead to: the `word` it runs, if one is named, its version form, and where the words after it begin. */
interface LauncherRead {
  word?: string;
  form?: VersionForm;
  at: number;
  /** The word is a whole line or code. */
  line?: true;
  /** Every option before the word is one the launcher is known to have. */
  sure: boolean;
}

/** Reads a launcher's own words from `i`, adding what is part of the program to `parts`. `sure`: whether it is known to be started at all. */
function launcherWords(l: Launcher, list: readonly string[], i: number, parts: ProgramPart[], sure: boolean): LauncherRead {
  let form = l.form;
  /** How an option that names a package names its version. */
  const packages = l.form ?? Object.values(l.subForm ?? {})[0];
  const all = (from: number): LauncherRead => {
    for (const word of list.slice(from)) parts.push({ text: word });
    return { at: list.length, sure: false };
  };
  const wordAt = (at: number): LauncherRead => ({ word: list[at], form, at: at + 1, sure });
  for (; i < list.length; i += 1) {
    const arg = list[i]!;
    if (l.own?.test(arg)) continue;
    if (l.line?.test(arg)) return all(i);
    if (arg === "--") return wordAt(i + 1);
    if (!isOption(arg, l.plus)) {
      if (!l.sub?.includes(arg)) return wordAt(i);
      if (l.subForm && Object.hasOwn(l.subForm, arg)) form = l.subForm[arg];
      continue;
    }
    const next = list[i + 1];
    const listed = (f: string): boolean => [l.value, l.names, l.extras, l.loads, l.runs, l.ends].some((known) => known?.includes(f) === true);
    const eq = arg.indexOf("=");
    // The flag as written first (`-it`, `--rm`, `-o`), and only then with a value joined to it (`-eA=1`, `-mmod`).
    const whole = eq < 0 ? arg : arg.slice(0, eq);
    if (l.joined?.includes(whole)) {
      parts.push({ text: arg, unsaid: true });
      continue;
    }
    let option: { flag: string; value: string | undefined };
    if (listed(whole)) option = { flag: whole, value: eq < 0 ? undefined : arg.slice(eq + 1) };
    else if (l.booleans?.test(whole)) continue;
    else option = optionOf(arg);
    const flag = option.flag;
    let value = option.value;
    if (!listed(flag)) {
      // A command line's own option it does not know: what follows may be its value or the command, so all of it is the program.
      if (l.command) return all(i);
      // `--flag=value` holds its own value.
      if (flag.startsWith("--") && value !== undefined) continue;
      // Any other option it does not know may take the next word or not. Both readings are kept: a change of either is another
      // program, at the cost of one more press when the next word was the program's own argument.
      sure = false;
      parts.push({ text: arg });
      if (next !== undefined && !isOption(next, l.plus)) {
        parts.push({ text: next });
        i += 1;
      }
      continue;
    }
    value ??= list[++i] ?? "";
    if (l.names?.includes(flag)) parts.push({ text: flag }, { text: value, ...(sure ? { named: nameOfProgram(value, packages) } : {}) });
    else if (l.extras?.includes(flag)) parts.push({ text: flag }, { text: value });
    else if (l.loads?.includes(flag)) {
      // Another version of Python runs the same program, as another version of the package does.
      if (!(PYTHON_FLAGS.has(flag) && PYTHON_VERSION_RE.test(value))) parts.push({ text: flag, unsaid: true }, { text: value, unsaid: true });
    }
    else if (l.runs?.includes(flag) || l.ends?.includes(flag)) {
      parts.push({ text: flag });
      return { word: value, at: i + 1, sure, ...(l.ends?.includes(flag) ? { line: true } : {}) };
    }
  }
  return { at: list.length, sure };
}

/** A subcommand or a command's name: `run`, `serve`, `python`. A file, a package with a scope or version, or a host is not one. */
const BARE_WORD_RE = /^[a-z][a-z0-9_-]*$/;

/**
 * Where the first word from each place that is no option stands, when options take no value (`a`) and when each takes the next
 * word (`b`). After `--` the next word is it. Read once for a list, from its end, so a long one takes linear time.
 */
function firstWords(list: readonly string[]): { a: number[]; b: number[] } {
  const end = list.length;
  const a = new Array<number>(end + 1).fill(end);
  const b = new Array<number>(end + 1).fill(end);
  for (let i = end - 1; i >= 0; i -= 1) {
    if (!isOption(list[i])) a[i] = b[i] = i;
    else if (list[i] === "--") a[i] = b[i] = i + 1;
    else {
      a[i] = a[i + 1]!;
      b[i] = b[list[i]!.includes("=") || isOption(list[i + 1]) ? i + 1 : Math.min(i + 2, end)]!;
    }
  }
  return { a, b };
}

/** The command of a line of two words or more, after the variables it sets, and the word after it. */
const COMMAND_LINE_RE = /^\s*(?:[A-Za-z_]\w*=\S*\s+)*(?![A-Za-z_]\w*=)(\S+)\s+(\S+)/;
/** A word that ends a command for the shell that `cmd` and `ssh` hand their words to: `&`, `&&`, `|`, `;`, `one;`. */
const COMMAND_END_RE = /(?:^|[^\\])(?:&&?|\|\|?|;)$/;
/** A file of code, by its name's end. */
const CODE_FILE_RE = /\.(?:[cm]?[jt]sx?|py|rb|pl|php|lua|sh|bash|zsh|ps1|cmd|bat|exe|jar|go)$/i;

/**
 * True for one word that names something to start: a file of code (`x.js`), or a whole command line begun by a launcher
 * (`npx good`, `A=1 npx good`); in an option after its first `=` (`--command=npx good`).
 */
function holdsCommand(word: string): boolean {
  const value = isOption(word) ? word.slice(word.indexOf("=") + 1 || word.length) : word;
  if (!/\s/.test(value)) return CODE_FILE_RE.test(value);
  const line = COMMAND_LINE_RE.exec(value);
  return line !== null && launcherOf(line[1]!, line[2]) !== undefined;
}

/**
 * Reads a command outside `LAUNCHERS` from `i`: its first word that is no option is part of the program, in both readings of
 * its options (an option it has may take the next word or not: `ssh -l deploy good.example`, `java -cp lib.jar Main`). When
 * both readings name the same word and it is a subcommand (`go run main.go`, `podman run … img`), the words after it are read
 * the same way. Returns where a launcher is named that runs the rest (`poetry run python s.py`), or `list.length`.
 *
 * Where the readings differ, or the word is no subcommand, the rest may be the command's own or what it runs, so `sure` is false
 * from there on: the words are only looked through, to the end, for a launcher (`nix shell nixpkgs#nodejs -c npx p`,
 * `timeout 30 npx p`), for the command after `--` (`dotenv -e .env -- my-tool`) or after the sign that ends one command and begins
 * the next (`cmd /c npx p & other`), which is read as above again, for the word after `run` or `exec`, and for a file of code or a
 * command line in one word (`nix-shell --run "npx p"`), which is part of the program whole. What a launcher runs is read on from
 * there (`sure` false from the start): its own options and folders are not looked at, what it may start is
 * (`npx supergateway --stdio "npx p"`, `docker run node:20 npx p`).
 */
function commandWords(
  list: readonly string[], i: number, parts: ProgramPart[], first: { a: number[]; b: number[] }, sure: boolean,
): { at: number; sure: boolean } {
  const end = list.length;
  const on: ProgramPart = { text: "", on: true };
  while (i < end) {
    if (sure) {
      const a = first.a[i]!;
      const b = first.b[i]!;
      for (; i < a; i += 1) if (holdsCommand(list[i]!)) parts.push(on, { text: list[i]! });
      if (a >= end) break;
      const word = list[a]!;
      if (a === b && launcherOf(word, list[a + 1]) !== undefined) return { at: a, sure };
      parts.push({ text: word });
      if (a !== b && b < end) parts.push({ text: list[b]! });
      sure = a === b && BARE_WORD_RE.test(word);
      // Where the readings differ, the word of the first one may be a launcher itself, so it is looked at again.
      if (a === b) i += 1;
      continue;
    }
    const word = list[i]!;
    const next = list[i + 1];
    if (next !== undefined && !isOption(next)) {
      if (word === "--" || COMMAND_END_RE.test(word)) {
        parts.push(on);
        sure = true;
        i += 1;
        continue;
      }
      // Only that word: what stands after it is looked through again.
      if (word === "run" || word === "exec") parts.push(on, { text: next });
    }
    if (!isOption(word) && launcherOf(word, next) !== undefined) {
      parts.push(on);
      return { at: i, sure };
    }
    if (holdsCommand(word)) parts.push(on, { text: word });
    i += 1;
  }
  return { at: end, sure };
}

/**
 * The program a definition runs, as its parts: its command and, under a launcher (`LAUNCHERS`), what the launcher runs
 * (`npx @scope/pkg`, `python -m mod`, `docker ghcr.io/o/img`, `uv --directory /p server.py`). Options and the program's own
 * arguments are not part of it. `commands`: a command outside the table, what `cmd` or `env` runs when it is none, and what
 * stands after the program any launcher runs are read by `commandWords`, one reader for all of them; without it, only the words
 * launchers name for sure one after another are.
 */
function programParts(command: string, args: unknown, commands: boolean): ProgramPart[] {
  const list = Array.isArray(args) ? args.map((a) => (typeof a === "string" ? a : canonicalMcpDefinition(a))) : [];
  const parts: ProgramPart[] = [{ text: command }];
  let first: ReturnType<typeof firstWords> | undefined;
  let l = launcherOf(command, list[0]);
  /** What `commandWords` is told, and whether launchers alone led here, so that a word one of them runs is a program for sure. */
  let sure = true;
  let named = true;
  /** Whether every word so far hands the next ones on through no shell: a `.cmd` or `.bat` file runs in one. */
  let direct = true;
  const inShell = (word: string): boolean => /\.(?:cmd|bat)$/i.test(word);
  let i = 0;
  // A loop, not a call of its own: `cmd /c env uv run …` may be long.
  while (i < list.length) {
    if (l === undefined) {
      if (!commands) break;
      const read = commandWords(list, i, parts, (first ??= firstWords(list)), sure);
      ({ at: i, sure } = read);
      named = direct = false;
      if (i >= list.length) break;
      parts.push({ text: list[i]! });
      l = launcherOf(list[i]!, list[i + 1]);
      i += 1;
      continue;
    }
    direct &&= l.direct === true && !inShell(parts[parts.length - 1]!.text);
    const read: LauncherRead = launcherWords(l, list, i, parts, named);
    i = read.at;
    if (read.word === undefined) break;
    const word = read.word;
    const form = read.form === "pip" && direct ? "requirement" : read.form;
    // `cmd /c "npx p"`: one word, a whole line.
    const line = read.line === true || (l.command === true && /\s/.test(word));
    named = read.sure && !line;
    parts.push({ text: word, form, ...(named ? { named: nameOfProgram(word, form) } : {}) });
    sure = l.command === true && !line;
    l = line ? undefined : launcherOf(word, list[i], form);
    if (form === "image" && commands) {
      // What stands after an image or a container is the command that runs in it, or an argument of the one it has.
      if (i < list.length && !isOption(list[i])) parts.push({ text: list[i]! });
      named = false;
    }
  }
  return parts;
}

/** A version: never empty, never starting with `.` (npm's `pkg@.` is a folder), never with `|`, `<`, `>`, `/`, `:` or `@` in it. */
const VERSION = String.raw`[\w^~=*+!-][\w.^~=*+!-]*`;
const NPM_VERSIONED_RE = new RegExp(String.raw`^((?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*)@(${VERSION})$`);
const PIP_VERSIONED_RE = new RegExp(String.raw`^([A-Za-z0-9][\w.-]*(?:\[[\w.,-]*\])?)(?:===?|~=|@)(${VERSION})$`);
const SPECIFIER = String.raw`\s?(?:===?|~=|!=|<=?|>=?)\s?(\d[\w.*+!-]*)`;
const REQUIREMENT_RE = new RegExp(String.raw`^([A-Za-z0-9][\w.-]*(?:\[[\w.,-]*\])?)((?:${SPECIFIER},)*${SPECIFIER})$`);
const IMAGE_VERSIONED_RE = /^((?:[\w.-]+(?::\d{1,5})?\/)?[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*)(?::(\w[\w.-]{0,127}))?(?:@sha256:[a-f0-9]{64})?$/;
const PRE_RELEASE_RE = new RegExp(`^${PRE_RELEASE}$`, "i");

/**
 * The package or image a launcher runs without its version or tag: `files-mcp` of `files-mcp@2`, `@scope/pkg` of
 * `@scope/pkg@^1.2`, `mcp-tool` of `mcp-tool==1.4`, `mcp-tool@1.4` or `mcp-tool>=1,<2`, `ghcr.io/o/img` of `ghcr.io/o/img:1.2@sha256:…`. Another
 * version of one package is the same program to keep a secret for. Only a plain version is dropped: `pkg@git+https://…`,
 * `pkg@npm:other`, `pkg@.`, `pkg@1|nc`, and a "version" or a whole word that reads as a host or a host and port
 * (`deploy@evil.example`, `good.example:443`) stay as written.
 */
function unversioned(word: string, form: VersionForm): string {
  const range = form === "requirement" ? REQUIREMENT_RE.exec(word) : null;
  if (range) return [...range[2]!.matchAll(new RegExp(SPECIFIER, "g"))].some((v) => HOST_RE.test(v[1]!)) ? word : range[1]!;
  const m = (form === "npm" ? NPM_VERSIONED_RE : form === "image" ? IMAGE_VERSIONED_RE : PIP_VERSIONED_RE).exec(word);
  if (!m) return word;
  // After an image's `:` stands a tag or a port, never a host (`img:22.04.lts`).
  if (form !== "image" && m[2] !== undefined && HOST_RE.test(m[2]) && !PRE_RELEASE_RE.test(m[2])) return word;
  if (BARE_ADDRESS_RE.test(word) || USER_HOST_RE.test(word)) return word;
  return m[1]!;
}

/** A package from a Git address, and the branch, tag or commit it names: `git+https://h.example/o/p@v1`. */
const GIT_SOURCE_RE = /^(git\+[a-z]+:\/\/[^\s#]+\/[^\s/@#]+)@[^\s@#]+(#\S*)?$/i;

/** The program a word names, whatever version of it: for the words of a note alone. Another commit of one source is noted, and is no other program. */
function nameOfProgram(word: string, form: VersionForm | undefined): string {
  const git = GIT_SOURCE_RE.exec(word);
  if (git) return git[1]! + (git[2] ?? "");
  return form === undefined ? word : unversioned(word, form === "pip" ? "requirement" : form);
}

/** How two definitions' programs compare: the same one (whatever version of the package or image a launcher runs), another one for sure, or only that their command lines or arguments differ. Unsure is a difference. */
function compareProgram(a: Record<string, unknown>, b: Record<string, unknown>): "same" | "program" | "arguments" {
  const read = (d: Record<string, unknown>): ProgramPart[] | null => (typeof d.command !== "string" ? null : programParts(d.command, d.args, true));
  const was = read(a);
  const now = read(b);
  const key = (parts: ProgramPart[] | null): string =>
    JSON.stringify(parts?.map((p) => (p.on ? null : p.form ? unversioned(p.text, p.form) : p.text)) ?? null);
  if (key(was) === key(now)) return "same";
  const names = (parts: ProgramPart[] | null): string[] => parts?.flatMap((p) => p.named ?? []) ?? [];
  const named = names(now);
  return named.length > 0 && JSON.stringify(named) !== JSON.stringify(names(was)) ? "program" : "arguments";
}

/**
 * What the launcher of a definition runs, for a sentence: `@scope/pkg` for `npx -y @scope/pkg`, `-m mod` for `python -m mod`,
 * `ghcr.io/o/img` for `docker run -i ghcr.io/o/img`. Null when its command is no launcher or runs nothing named yet. The same
 * reading decides when a kept secret goes to another program (`keptSecretsForNewAddress`, `sameEndpoint`).
 */
export function launchedProgram(definition: unknown): string | null {
  const d = asRecord(definition);
  if (d === null || typeof d.command !== "string") return null;
  const parts = programParts(d.command, d.args, false).filter((p) => p.unsaid !== true);
  return parts.length === 1 ? null : parts.slice(1).map((p) => p.text).join(" ");
}

/**
 * True when `sent` goes somewhere else than `stored`: another kind, another address (scheme, host, port), another command or
 * another program under it (`compareProgram`), or an address it did not have anywhere else: among the arguments, in
 * a variable, in `oauth`.
 */
function goesElsewhere(stored: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  const remote = (d: Record<string, unknown>): boolean => typeof d.url === "string";
  if (remote(stored) !== remote(sent)) return true;
  if (remote(sent) ? origin(stored.url) !== origin(sent.url) : compareProgram(stored, sent) !== "same") return true;
  return hasNewAddress(stored, sent);
}

/**
 * The stored secrets an edit keeps (it sends their masks back) while the server they go to changes: another address (scheme,
 * host or port) for a server at an address, another command for a program or another package, script or image under the same
 * launcher (`npx @other/mcp`), a server that changes from one to the other, or a new address anywhere else in it: an argument
 * (`https://other.example`, `--host other.example`, `--proxy 10.0.0.1:3128`), a variable (`API_BASE_URL`, `HTTPS_PROXY`), the
 * sign-in server's (`oauth.authServerMetadataUrl`). An address removed or left as it was moves nothing.
 * Empty when nothing moves, and when nothing is stored at a mask's place (the save refuses that mask). Takes the masked stored definition the client holds
 * (`redactMcpConfig`), so the web form and the CLI can say it before saving: "The stored Authorization header will be sent to
 * other.example". Each item is a phrase that fits that sentence: `Authorization header`, `API_KEY variable`, `--token argument`,
 * `argument 3`, `user name and password in the address`, `k value of the address`, `oauth.clientSecret value`.
 * `mergeMaskedDefinition` keeps exactly these.
 */
export function keptSecretsForNewAddress(storedMasked: unknown, sent: McpServerDefinition): string[] {
  const was = asRecord(storedMasked);
  return was && goesElsewhere(was, sent) ? maskedPlaces(sent, was, "", "") : [];
}

/**
 * The same for a hook and `redactHookConfig`: its headers and address, when its type, its address (scheme, host, port) or its
 * command changes, or one of its values holds an address it did not have.
 */
export function keptHookSecretsForNewAddress(storedMasked: Record<string, unknown>, sent: Record<string, unknown>): string[] {
  const same = storedMasked.type === sent.type && origin(storedMasked.url) === origin(sent.url) && storedMasked.command === sent.command;
  if (same && !hasNewAddress(storedMasked, sent)) return [];
  return Object.entries(sent).flatMap(([k, v]) => (SECRET_MAP_KEY_RE.test(k) || k === "url" ? maskedPlaces(v, storedMasked[k], k, k) : []));
}

/** A definition's kind. A hand-written entry often has none: it is an address's (`http`) with a `url` and no `command`, else a program's. */
const kindOf = (d: Record<string, unknown>): unknown =>
  d.type !== undefined ? d.type : d.url !== undefined && d.command === undefined ? "http" : "stdio";

/**
 * True when an edited server or hook still goes where it went (the same kind, the same address's scheme, host and port, the same
 * command and the same program under it), so a kept secret moves only because another of its values names a new address. A note
 * about it then names no host or program, which would be the unchanged one.
 */
export function sameEndpoint(storedMasked: unknown, sent: Record<string, unknown>): boolean {
  const was = asRecord(storedMasked);
  if (!was) return false;
  return kindOf(was) === kindOf(sent) && typeof was.url === typeof sent.url && origin(was.url) === origin(sent.url)
    && compareProgram(was, sent) === "same";
}

/**
 * What an edit that keeps secrets (`keptSecretsForNewAddress`) changed about where they go, for the words of the note, which
 * claim nothing else: `setting`, another of its values names a new address, and the server goes where it went; `program`, its
 * command starts another program, as a launcher's own words say; `arguments`, the same command with another command line or
 * other arguments, which may start another program or not; `target`, another address, another command or another kind.
 */
export function whatMoved(storedMasked: unknown, sent: Record<string, unknown>): "setting" | "program" | "arguments" | "target" {
  if (sameEndpoint(storedMasked, sent)) return "setting";
  const was = asRecord(storedMasked);
  if (was === null || typeof sent.url === "string" || typeof sent.command !== "string" || was.command !== sent.command) return "target";
  return compareProgram(was, sent) === "program" ? "program" : "arguments";
}

/* ── Identity of a definition and of an address ─────────────────────────── */

/**
 * One string per definition, for the fingerprint an approval binds to (the core hashes it). It holds the whole entry, every key
 * at every depth, known or not, before any `${VAR}` is expanded; only the order of keys is ignored.
 */
export function canonicalMcpDefinition(entry: unknown): string {
  if (Array.isArray(entry)) return `[${entry.map(canonicalMcpDefinition).join(",")}]`;
  if (typeof entry === "object" && entry !== null) {
    const body = Object.entries(entry)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalMcpDefinition(v)}`);
    return `{${body.join(",")}}`;
  }
  return JSON.stringify(entry) ?? "null";
}

/**
 * An MCP address for comparing two: the case of scheme and host, a default port, a trailing slash, the query, the fragment and
 * any user name are ignored, so a redacted copy equals the original. `null` when it is no address; two nulls are not a match.
 */
export function normalizeMcpUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.host === "") return null;
  // Not a regular expression: `/\/+$/` takes quadratic time on a long run of slashes.
  const path = u.pathname;
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return `${u.protocol}//${u.host}${path.slice(0, end)}`;
}

/* ── Addresses given to git ─────────────────────────────────────────────── */

/** Names of an address's parameters that hold a credential, besides those of `isSecretName`: `?code=`, `?session=`, `X-Amz-Signature`. */
const CREDENTIAL_PARAMETERS: ReadonlySet<string> = new Set(["code", "session", "sid", "sas", "ticket", "pin", "passcode", "signature", "cred", "creds", "private"]);
/** Names of parameters that say which version or folder is meant: a long hash there is a commit. */
const VERSION_PARAMETERS: ReadonlySet<string> = new Set(["ref", "refs", "rev", "revision", "branch", "tag", "commit", "sha", "version", "path", "dir", "subdir", "subdirectory"]);
/** A folder of this computer: `/srv/x`, `~/x`, `./x`, `C:\x`, `\\server\share`. */
const LOCAL_PATH_RE = /^(?:[/~\\]|\.\.?(?:[\\/]|$)|[A-Za-z]:[\\/])/;
const DOTTED_HOST_START_RE = new RegExp(`^(?:${IP}|${HOST_NAME})(?=[:/?#]|$)`, "i");

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // A `%` that encodes nothing: what is written is all there is.
    return text;
  }
}

/** Whether `a=b&c=d` (or `;` between them) holds a credential: by a parameter's name, or by what its value looks like. */
function parametersHoldCredential(text: string): boolean {
  return text.split(/[?&;]/).some((pair) => {
    const eq = pair.indexOf("=");
    const value = decoded(eq < 0 ? pair : pair.slice(eq + 1));
    if (value.trim() === "" || value === EXT_MASK) return false;
    if (value.split("/").some(isPathToken)) return true;
    if (eq < 0) return false;
    const name = decoded(pair.slice(0, eq));
    const words = nameWords(name);
    if (isSecretName(name) || words.some((w) => CREDENTIAL_PARAMETERS.has(w))) return true;
    return !words.some((w) => VERSION_PARAMETERS.has(w)) && value.split(/[^A-Za-z0-9]+/).some((run) => run.length >= 20 && /\d/.test(run) && /[A-Za-z]/.test(run));
  });
}

/** The user part of an address without a scheme (`git@h:o/r`), and what follows it; no user for `owner/repo@v1` or `h:o/r@v1`. */
function splitPlainAddress(text: string): { user: string | null; rest: string } {
  const at = text.indexOf("@");
  if (at < 0) return { user: null, rest: text };
  const colon = text.indexOf(":");
  const slash = text.indexOf("/");
  // `user@host:path`: whatever the host is called.
  if (colon > at && (slash < 0 || at < slash)) return { user: text.slice(0, at), rest: text.slice(at + 1) };
  // `user@host.example/path`, and `user:password@host…`, whose password may hold any sign: an `@` that a host stands behind.
  const last = text.lastIndexOf("@");
  const rest = text.slice(last + 1);
  const user = colon >= 0 && colon < last ? text.slice(0, last) : slash < 0 || at < slash ? text.slice(0, at) : null;
  // With nothing behind it, what stands after `h:o/r@` is a branch (`release.next`), and no host.
  const branch = user !== null && user.includes("/") && !/[:/]/.test(rest);
  const host = user !== null && !branch && (DOTTED_HOST_START_RE.test(rest) || (user.includes(":") && /^[\w.-]{1,253}:/.test(rest)));
  return host ? { user, rest: user.length === at ? text.slice(at + 1) : rest } : { user: null, rest: text };
}

/**
 * What of a credential an address given to git holds, in words that never repeat it (`a user name or password`), or null. An
 * address goes to `claude` and `git` as an argument, which every program on this computer can read, so every surface that takes
 * one refuses it by this rule. It covers `https://`, `git+https://`, `ssh://` and `user@host:path`: a user name or password, one
 * with an unencoded `/`, `?` or `#` included; a token in the path; and a query or fragment that holds one, by its name or its
 * looks. `git`, the user every Git host shares, is no name in that sense. A folder of this computer holds none.
 */
export function gitAddressCredentials(source: string): string | null {
  // `git::https://…` hands the rest on.
  const text = source.trim().replace(/^[a-z][a-z0-9+.-]{0,20}::(?=[a-z][a-z0-9+.-]{0,20}:\/\/)/i, "");
  if (LOCAL_PATH_RE.test(text)) return null;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text)?.[0].toLowerCase() ?? "";
  let user: string | null;
  let rest: string;
  if (scheme === "") ({ user, rest } = splitPlainAddress(text));
  else {
    const parts = splitUrl(text);
    user = parts.userInfo;
    rest = parts.path + parts.query + parts.fragment;
  }
  const shared = scheme === "" || /^(?:git\+)?ssh:/.test(scheme);
  if (user !== null && !/^:?$/.test(user) && !(shared && /^git:?$/.test(user))) return "a user name or password";
  const [, , path = "", query = "", fragment = ""] = URL_PARTS_RE.exec(scheme === "" ? `/${rest}` : `h${rest}`)!;
  if (scheme !== "file://" && path.split(/[/:]/).some((segment) => {
    const [first, ...parameters] = segment.split(";");
    return isPathToken(decoded(first!)) || (parameters.length > 0 && parametersHoldCredential(parameters.join(";")));
  })) return "a token in its path";
  if (parametersHoldCredential(query.slice(1))) return "a token after its ?";
  return parametersHoldCredential(fragment.slice(1)) ? "a token after its #" : null;
}
