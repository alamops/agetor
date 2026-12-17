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
 * worktree's own copy (listed, and edited only where an entry is already there: Claude reads both), `project` the worktree's
 * `.claude/settings.json`.
 */
export type SettingsTargetKind = ExtConfigScope | "local-worktree";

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
  "reload-plugins": { args: { holdOnCacheImpact: boolean }; result: ReloadPluginsResult };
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
  policy?: { disabledByPolicy?: boolean; managedOnly?: boolean; pluginOnly?: boolean; allDisabled?: boolean };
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
  /** A `claude` command failed; `error` is Claude's own message, scrubbed. */
  "ext-claude-failed": 502,
  "ext-settings-unparsable": 409,
  "ext-settings-conflict": 409,
  "ext-settings-symlink": 409,
} as const;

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
  /** The change was made, and something about it is left for the user to know. */
  note?: string;
}

/** An edit of a settings file: a rule, folder, hook or skill switch. */
export interface ExtSettingsResult extends ExtChangeResult {
  /** False: the file already said so, and nothing was written. */
  changed: boolean;
  /** For `/claude-ext/settings/undo`; null when nothing was written. */
  backupId: string | null;
  /** The file that was edited. */
  path: string;
  /** False only when the account is in a stack that does not copy this setting: it stayed on `writeAccount`. */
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
}

/** A settings file that could not be read; the rest of the list is still right. */
export interface ExtFileProblem {
  path: string;
  code: "ext-settings-unparsable" | "ext-settings-symlink";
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
  stack: ExtStackView | null;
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
  | "removed-from-file";

export type ServerAction =
  | "edit" | "remove" | "enable" | "disable" | "reconnect" | "sign-in" | "sign-out" | "approve" | "reject" | "pick-connector";

/** When an approved project server starts. */
export type ApprovedConnects =
  | "now"
  /** When the open turn ends. */
  | "turn-end"
  /** After "Apply now": the session has a conversation. */
  | "apply"
  /** After "Restart session", or in the task's next session. */
  | "restart";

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
  /** On `unidentified`: the connectors the user can choose to hide. */
  candidates?: string[];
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
}
/** `DELETE /claude-ext/servers/:name?scope=`. */
export interface ServerRemoveQuery {
  scope: ExtConfigScope;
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
  connector: string;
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
  source: "user" | "project" | "plugin" | "managed" | "builtin";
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
export interface SkillImportPreview {
  /** Names the snapshot the files were copied to: an import installs exactly these files. */
  previewId: string;
  /** The folder or address it was read from. */
  source: string;
  skills: { name: string; description: string }[];
  files: SkillImportFile[];
  expiresAt: number;
}
export interface SkillImportRequest {
  previewId: string;
  scope: SkillScope;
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
  /** `disableAllHooks` is set somewhere: the list is right and nothing runs. */
  allDisabled: boolean;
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
  "POST /claude-ext/skills": { body: SkillCreateRequest; response: SkillCreateResponse };
  "POST /claude-ext/skills/reload": { body: undefined; response: SkillsReloadResponse };
  "PUT /claude-ext/skills/:name/state": { body: SkillStateRequest; response: ExtSettingsResult };
  "POST /claude-ext/skills/import/preview": { body: SkillImportPreviewRequest; response: ExtReply<SkillImportPreview> };
  "POST /claude-ext/skills/import": { body: SkillImportRequest; response: ExtReply<SkillImportResponse> };

  "GET /claude-ext/rules": { body: undefined; response: RulesResponse };
  "POST /claude-ext/rules": { body: RuleAddRequest; response: ExtSettingsResult };
  "POST /claude-ext/rules/remove": { body: RuleRemoveRequest; response: ExtSettingsResult };
  "POST /claude-ext/folders": { body: FolderAddRequest; response: ExtSettingsResult };
  "POST /claude-ext/folders/remove": { body: FolderRemoveRequest; response: ExtSettingsResult };
  "GET /claude-ext/hooks": { body: undefined; response: HooksResponse };
  "POST /claude-ext/hooks": { body: HookAddRequest; response: ExtSettingsResult };
  "POST /claude-ext/hooks/update": { body: HookUpdateRequest; response: ExtSettingsResult };
  "POST /claude-ext/hooks/remove": { body: HookRemoveRequest; response: ExtSettingsResult };
  "POST /claude-ext/settings/undo": { body: SettingsUndoRequest; response: ExtOk };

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

const SECRET_WORD_RE = /key|token|secret|password|passwd|credential|authorization/i;
/** Keys whose every value is secret, whatever it is called. */
const SECRET_MAP_KEY_RE = /^(?:headers|http_?headers|env|environment)$/i;
const FLAG_RE = /^--?[\w.-]+$/;
const HEADER_FLAGS: ReadonlySet<string> = new Set(["-H", "--header"]);
const ENV_FLAGS: ReadonlySet<string> = new Set(["-e", "--env"]);

const isSecretFlag = (flag: string): boolean => FLAG_RE.test(flag) && SECRET_WORD_RE.test(flag);

function mask(value: string, onSecret: OnSecret, envName?: string): string {
  if (value === "" || value === EXT_MASK) return value;
  onSecret(value, envName);
  return EXT_MASK;
}

/** `Name: value` with the value masked; all of it when there is no colon, because then what it is cannot be told. */
function maskHeader(text: string, onSecret: OnSecret): string {
  const colon = text.indexOf(":");
  if (colon < 0) return mask(text, onSecret);
  const value = text.slice(colon + 1).trim();
  return `${text.slice(0, colon)}: ${mask(value, onSecret)}`;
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

function maskUrl(url: string, onSecret: OnSecret): string {
  const { scheme, userInfo, host, path, query, fragment } = splitUrl(url);
  if (userInfo) {
    onSecret(userInfo);
    const colon = userInfo.indexOf(":");
    if (colon >= 0 && colon < userInfo.length - 1) onSecret(userInfo.slice(colon + 1));
  }
  const maskedQuery = query.slice(1).split("&").map((p) => {
    const eq = p.indexOf("=");
    return eq < 0 ? mask(p, onSecret) : p.slice(0, eq + 1) + mask(p.slice(eq + 1), onSecret);
  }).join("&");
  return scheme + host + path + (query === "" ? "" : `?${maskedQuery}`) + (fragment.length > 1 ? `#${mask(fragment.slice(1), onSecret)}` : fragment);
}

const VALUE = `"[^"]*"|'[^']*'|[^\\s"'\`]+`;
const BEFORE = `(^|[\\s"'\`([{,;&])`;
/** Between a flag and its value: `=`, spaces, or `","` in printed JSON arguments. After the last two, `--…` is the next flag. */
const SEPARATOR = `=|(?:\\s+|["']\\s*,\\s*["'])(?!--)`;
const TEXT_URL_RE = /\b[a-z][a-z0-9+.-]{0,20}:\/\/[^\s"'`<>]+/gi;
const TEXT_AUTH_RE = /\b(Bearer|Basic)(\s+)([^\s"'`,]{8,})/gi;
/** The name must be a secret's before the value is taken: a harmless `a=b;TOKEN=c` would otherwise swallow the next pair. */
const SECRET_AHEAD = (chars: string): string => `(?=${chars}{0,80}(?:key|token|secret|password|passwd|credential|authorization))`;
const TEXT_FLAG_RE = new RegExp(`${BEFORE}(--?${SECRET_AHEAD("[\\w.-]")}[\\w.-]{1,100})(${SEPARATOR})(${VALUE})`, "gi");
/** `-H` and `-e` may have their value attached: `-HName: v`, `-eNAME=v`. */
const TEXT_HEADER_RE = new RegExp(`${BEFORE}(-H|--header)(${SEPARATOR}|(?=[\\w-]{1,100}:))(${VALUE})`, "g");
const TEXT_ENV_RE = new RegExp(`${BEFORE}(-e|--env)(${SEPARATOR}|(?=[A-Za-z_]\\w{0,100}=))((?:[A-Za-z_]\\w{0,100}=)?(?:${VALUE}))`, "g");
const TEXT_ASSIGN_RE = new RegExp(`${BEFORE}(${SECRET_AHEAD("\\w")}[A-Za-z_]\\w{0,100})=(${VALUE})`, "gi");
/** `Name: value`. With no space after the colon only a long value counts: `keycloak:24.0` is an image, not a header. */
const TEXT_NAMED_RE = new RegExp(
  `${BEFORE}(${SECRET_AHEAD("[\\w-]")}[\\w-]{1,100})(\\s*:(?:\\s+|(?=[^\\s"'\`]{16})))((?:(?:Bearer|Basic|Token|Digest)\\s+)?(?:${VALUE}))`, "gi");
/** The start of a JSON property with a text value, at any depth of escaping (`\\"key\\":\\"value\\"`). */
const TEXT_JSON_RE = /(\\{0,63})"([^"\\\n]{1,100})\1"\s*:\s*\1"/g;

/** What follows "token:" in a sentence and not in a header: a word ("expired"), a status number, a variable's name, or an address, which has been masked already. */
const PROSE_RE = /^(?:[A-Za-z]?[a-z]{1,14}[.,;:!?)]*|\d{1,3}[.,;:)]*|[A-Z]+(?:_[A-Z]+)+[.,;:)]*|[a-z][a-z0-9+.-]*:\/\/.*)$/;

/** Masks the text values of secret-named JSON properties. The closing quote is the one escaped as deep as the opening one. */
function maskJsonProperties(text: string, onSecret: OnSecret): string {
  let out = "";
  let done = 0;
  TEXT_JSON_RE.lastIndex = 0;
  for (let m = TEXT_JSON_RE.exec(text); m; m = TEXT_JSON_RE.exec(text)) {
    if (!SECRET_WORD_RE.test(m[2]!)) {
      // Go on inside the value: it may hold escaped JSON of its own.
      continue;
    }
    const depth = m[1]!.length;
    const start = m.index + m[0].length;
    let end = text.length;
    let slashes = 0;
    for (let i = start; i < text.length; i += 1) {
      const c = text[i];
      if (c === "\\") {
        slashes += 1;
        continue;
      }
      if (c === '"' && slashes % (2 * (depth + 1)) === depth) {
        end = i - depth;
        break;
      }
      slashes = 0;
    }
    out += text.slice(done, start) + mask(text.slice(start, end), onSecret);
    done = end;
    TEXT_JSON_RE.lastIndex = end;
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

/** Applies `fn` inside a matched value's quotes, when it has them. */
function inQuotes(value: string, fn: (inner: string) => string): string {
  const q = value[0];
  return (q === '"' || q === "'") && value.length > 1 && value.endsWith(q) ? q + fn(value.slice(1, -1)) + q : fn(value);
}

/** The argument rule for free text: a shell line, an error message, printed JSON. */
function maskText(text: string, onSecret: OnSecret): string {
  const m = (v: string): string => inQuotes(v, (inner) => mask(inner, onSecret));
  return maskJsonText(maskJsonProperties(text, onSecret), onSecret)
    .replace(TEXT_URL_RE, (url) => maskUrl(url, onSecret))
    .replace(TEXT_HEADER_RE, (_all, before: string, flag: string, sep: string, value: string) =>
      before + flag + sep + inQuotes(value, (inner) => maskHeader(inner, onSecret)))
    // "Basic authentication required" is a sentence; a credential has a digit, a capital or a symbol in it.
    .replace(TEXT_AUTH_RE, (all, scheme: string, space: string, value: string) =>
      /[0-9A-Z=_+/-]/.test(value) ? scheme + space + mask(value, onSecret) : all)
    .replace(TEXT_FLAG_RE, (_all, before: string, flag: string, sep: string, value: string) => before + flag + sep + m(value))
    .replace(TEXT_ENV_RE, (_all, before: string, flag: string, sep: string, value: string) =>
      before + flag + sep + inQuotes(value, (inner) => maskAssignment(inner, onSecret) ?? inner))
    .replace(TEXT_ASSIGN_RE, (_all, before: string, name: string, value: string) => `${before}${name}=${m(value)}`)
    .replace(TEXT_NAMED_RE, (all, before: string, name: string, sep: string, value: string) =>
      PROSE_RE.test(value.replace(/^["']|["']$/g, "")) ? all : before + name + sep + m(value));
}

function maskArgs(args: readonly unknown[], onSecret: OnSecret): unknown[] {
  let next: "secret" | "header" | "env" | null = null;
  return args.map((arg) => {
    const expected = next;
    next = null;
    if (typeof arg !== "string") return maskNode(arg, "", onSecret);
    if (expected === "header") return maskHeader(arg, onSecret);
    if (expected === "env") return maskAssignment(arg, onSecret) ?? maskText(arg, onSecret);
    if (expected === "secret" && !arg.startsWith("--")) return mask(arg, onSecret);

    const eq = arg.indexOf("=");
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    const value = eq < 0 ? null : arg.slice(eq + 1);
    if (HEADER_FLAGS.has(flag) || ENV_FLAGS.has(flag)) {
      const header = HEADER_FLAGS.has(flag);
      if (value === null) {
        next = header ? "header" : "env";
        return arg;
      }
      return `${flag}=${header ? maskHeader(value, onSecret) : maskAssignment(value, onSecret) ?? value}`;
    }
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
    if (SECRET_WORD_RE.test(key)) return mask(value, onSecret);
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
 * A copy of a server's config with no secret in it: header and environment values, an address's user name, password, query
 * values and fragment, and an argument that a `--…key|token|secret|password…` flag names. Names are kept. A config with none
 * of these comes back equal, and redacting twice changes nothing.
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

/**
 * An edited address with its masked query values and fragment put back by name. A stored user name and password come back too
 * when the edit names none and the scheme and host are the same: they leave no mask, so their absence says nothing.
 */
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
  const sameHost = (now.scheme + now.host).toLowerCase() === (was.scheme + was.host).toLowerCase();
  const userInfo = now.userInfo ?? (sameHost ? was.userInfo : null);
  const before = now.scheme + (userInfo === null ? "" : `${withoutMask(userInfo, part)}@`) + withoutMask(now.host + now.path, part);
  return before + (now.query === "" ? "" : `?${query}`) + withoutMask(fragment, part);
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
    const own = (k: string): unknown => {
      if (Object.hasOwn(was, k)) return was[k];
      // A header's name is the same in any case.
      const other = below ? Object.keys(was).filter((w) => w.toLowerCase() === k.toLowerCase()) : [];
      return other.length === 1 ? was[other[0]!] : undefined;
    };
    return mapObject(sent, (v, k) => mergeNode(own(k), v, k, part === "" ? k : `${part}.${k}`, below));
  }
  return sent;
}

/** Stored keys the edit left out altogether and that hold a secret: a form that cannot show them does not delete them. */
function keptSecrets(stored: Record<string, unknown>, sent: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(stored).filter(([k, v]) =>
    sent[k] === undefined && !["type", "command", "args", "url"].includes(k) && !sameValue(maskNode(v, k, ignore), v)));
}

/**
 * The definition to store for an edit that began from `redactMcpConfig(stored)`: every part that still reads as it was shown
 * gets its stored value back (headers, environment, query values, arguments, the address with its user name and password). A
 * `headers` or `env` that is left out altogether is kept; one that is sent holds exactly the names to keep. Throws
 * `MaskedValueError` for a mask with nothing stored behind it, so a mask is never written to a file.
 */
export function mergeMaskedDefinition(stored: unknown, sent: McpServerDefinition): McpServerDefinition {
  const was = asRecord(stored) ?? {};
  const merged = mergeNode(was, sent, "", "", false) as McpServerDefinition;
  const sameKind = (typeof was.url === "string") === (typeof sent.url === "string");
  return sameKind ? { ...keptSecrets(was, sent), ...merged } : merged;
}

/** The same for a hook's object and `redactHookConfig`: only its headers and its address were ever masked. */
export function mergeMaskedHook(stored: Record<string, unknown>, sent: Record<string, unknown>): Record<string, unknown> {
  const merged = mapObject(sent, (v, k) =>
    SECRET_MAP_KEY_RE.test(k) || k === "url" ? mergeNode(stored[k], v, k, k, false) : v);
  const maps = Object.fromEntries(Object.entries(stored).filter(([k]) => SECRET_MAP_KEY_RE.test(k)));
  return stored.type === sent.type ? { ...keptSecrets(maps, sent), ...merged } : merged;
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
