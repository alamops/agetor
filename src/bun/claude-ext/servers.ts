/**
 * The Servers tab of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.7 to §3.11, §7.1 to §7.3): MCP
 * servers, claude.ai connectors, a repository's own servers and MCP sign-ins.
 *
 * A list is what the session reports plus what it cannot: a held server is absent from its status (F4), a hidden connector too.
 * A definition is stored only by `claude mcp add-json … -`, so it is never in an argument, and with a mask in it never at all.
 * Starting a definition is `approvals`' decision: a reconnect goes through `guardedReconnect`, switching on asks `mayEnable`.
 */

import path from "node:path";
import {
  canonicalMcpDefinition,
  CLAUDE_CONNECTORS_URL,
  EXT_MASK,
  MaskedValueError,
  mcpSecretValues,
  mergeMaskedDefinition,
  redactMcpConfig,
  redactUrl,
  scrubSecrets,
  type ApprovedConnects,
  type AuthStartResult,
  type CapabilitiesResult,
  type CensusRecord,
  type ConnectorAddRequest,
  type ExtChangeResult,
  type ExtConfigScope,
  type ExtContext,
  type McpConnectionStatus,
  type McpServerDefinition,
  type McpStatusRow,
  type ProjectServerDecisionRequest,
  type ProjectServerDecisionResponse,
  type ProjectServerInfo,
  type ServerAction,
  type ServerAddRequest,
  type ServerAddResponse,
  type ServerEditRequest,
  type ServerRow,
  type ServerRowStatus,
  type ServerSource,
  type ServersResponse,
  type ServerStatusResponse,
  type SignInStartResponse,
} from "../../shared/claude-ext.ts";
import { isValidMcpServerName, parseClaudeMcpAddLine, parseMcpJsonPaste } from "../../shared/claude-ext-parse.ts";
import { LEAD_MCP_SERVER_NAME } from "../../shared/crew-lead.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { isRepository } from "../claude-trust.ts";
import { discoveryFs } from "../discovery-fs.ts";
import { extProbeCwd } from "../discovery/probe-cwd.ts";
import { claudeJsonDirFor } from "../harness-config-root.ts";
import type { ProcessTable } from "../host/process-tree.ts";
import { taskDirRealpath } from "../task-dir-fs.ts";
import { maySignIn } from "./account.ts";
import { connectsLive, NO_REPOSITORY, unjudged } from "./approvals.ts";
import { strictReasonOf } from "./launch-hold.ts";
import { cliFolderFor, type SpawnedCommand, type WatchedCli } from "./claude-cli.ts";
import {
  dropServerEdits,
  leftoverServerEdits,
  openServerCommand,
  openServerEdit,
  ServerEditTooBig,
  UnreadServerEdits,
  serverEditsRunning,
  sameServersHome,
  serversHomeOf,
  settleServerEdits,
  withServerFileLock,
  type CommandNotes,
  type JournalDeps,
  type LeftoverEdit,
  type OpenEdit,
  type ServerKey,
  type SettledEdits,
  type WhichEdits,
} from "./server-edit-journal.ts";
import {
  ConnectionDownError,
  ExtError,
  type AccountWrite,
  type AccountWriteOptions,
  type AfterChange,
  type Approvals,
  type Census,
  type ClaimServerSwitch,
  type ClassifiedEntry,
  type ClaudeCli,
  type CliFolders,
  type ConfigRead,
  type CopyOutcome,
  type ExtChange,
  type ExtScope,
  type ExtSession,
  type ExtSessions,
  type Notices,
} from "./types.ts";

/** How long a session is kept for an open sign-in. Finishing later fails in the browser, and the user starts again. */
export const MCP_SIGN_IN_MS = 10 * 60_000;
/** How often an open sign-in is looked at: Claude's own callback connects the server and tells nobody. */
const SIGN_IN_LOOK_MS = 3_000;
/** A status read that only looks for secrets to leave out of an error may use a read of the files this young. */
const RECENT_CHAIN_MS = 5_000;
/** How long a server missing from a session that may just have started is looked for: connectors arrive after the start. */
const SETTLE_MS = 3_000;
const SETTLE_LOOK_MS = 250;
/** How often a switch made for a stack's backup looks for the stack's first account, when the stack's order changes under it. */
const ORDER_TRIES = 3;
/** What `claude mcp add-json` reads from stdin at most. */
const DEFINITION_MAX_BYTES = 1024 * 1024;
const CALLBACK_URL_MAX_CHARS = 16 * 1024;

const SCOPES: readonly ExtConfigScope[] = ["user", "local", "project"];
const SCOPE_LABELS: Record<ExtConfigScope, string> = {
  user: "All my projects",
  local: "Only me, this repository",
  project: "Shared with the project",
};

type Json = Record<string, unknown>;

export interface ServersDeps {
  sessions: Pick<ExtSessions, "get" | "turnOpen" | "hasConversation" | "holdOpen" | "live">;
  /** A `manager` child of another account in the folder of `acting`, for a switch made on a stack's backup (§3.11). */
  childOnAccount(harnessId: string, acting: ExtSession): Promise<ExtSession>;
  approvals: Pick<Approvals, "chainFor" | "approve" | "reject" | "guardedReconnect" | "mayEnable">;
  census: Pick<Census, "stored" | "scheduleRefresh">;
  notices: Pick<Notices, "noteStatus" | "changed">;
  /** `resolveRepoRoots`: the repository's main checkout, under which Claude files a server of "Only me, this repository". */
  config: Pick<ConfigRead, "readStoredServer" | "resolveRepoRoots">;
  cli: WatchedCli & Pick<CliFolders, "during">;
  accountWrite: AccountWrite;
  /** `withAccountConfigLock`: one account's own queue, for what a stack's backup has of its own and the mirror never copies. */
  lockAccount<T>(harnessId: string, fn: () => Promise<T>): Promise<T>;
  afterChange: AfterChange;
  claimServerSwitch: ClaimServerSwitch;
  /** Where an edit keeps the old entry until the new one is stored (`server-edit-journal.ts`). */
  dataDir: string;
  getTask(id: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  isTrusted(task: Task): Promise<boolean>;
  /**
   * Who is asked and what is offered there; `project` and `scopes` decide here too. It starts no session, and throws `ExtError`
   * for a scope that is not a Claude one.
   */
  context(scope: ExtScope): Promise<ExtContext>;
  /** Tests only, like the ones below. */
  resolveFolder?: typeof taskDirRealpath;
  readAccountJson?: (file: string) => Promise<unknown>;
  now?: () => number;
  timers?: { set(fn: () => void, ms: number): unknown; clear(timer: unknown): void };
  processTable?: ProcessTable;
  commandWaitMs?: number;
}

export interface Servers {
  list(scope: ExtScope): Promise<ServersResponse>;
  add(scope: ExtScope, request: ServerAddRequest): Promise<ServerAddResponse>;
  edit(scope: ExtScope, name: string, request: ServerEditRequest): Promise<ExtChangeResult>;
  /** `own`: the entry a stack's backup has of its own (`ServerRow.own`), on that account alone. */
  remove(scope: ExtScope, name: string, from: ExtConfigScope, own?: boolean): Promise<ExtChangeResult>;
  toggle(scope: ExtScope, name: string, enabled: boolean): Promise<ExtChangeResult>;
  reconnect(scope: ExtScope, name: string): Promise<ServerStatusResponse>;
  startSignIn(scope: ExtScope, name: string): Promise<SignInStartResponse>;
  /** The address the browser ended on, for a browser that could not reach Claude's own callback. */
  submitCallback(scope: ExtScope, name: string, url: string): Promise<ServerStatusResponse>;
  cancelSignIn(scope: ExtScope, name: string): void;
  signOut(scope: ExtScope, name: string): Promise<ExtChangeResult>;
  addConnector(scope: ExtScope, request: ConnectorAddRequest): Promise<ExtChangeResult>;
  approve(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse>;
  reject(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse>;
  /** A server's sign-in is open in some session, or a stopped one is still guarded until it would have expired: a quit or a hand-off ends it. */
  signInOpen(): boolean;
  /** The account was removed from Agetor: its open and guarded sign-ins end, with their timers and holds, and nobody is told. */
  forgetHarness(harnessId: string): void;
}

/**
 * What a sign-in was started for, so each look can tell whether Claude's own callback may now start something else. A
 * repository's server: the approved definition; the user's own: the stored entry. Null: nothing of the files decides it.
 */
type SignInBasis =
  /** `folder` and `fileKey`: the nearest file's, as read at the start; a later read that gives that file another key cannot judge. */
  | { kind: "project"; fingerprint: string; folder: string; fileKey: string }
  | { kind: "stored"; scope: "user" | "local"; definition: string }
  | null;

interface OpenSignIn {
  session: ExtSession;
  name: string;
  expiresAt: number;
  basis: SignInBasis;
  expiry?: unknown;
  look?: unknown;
  /** A look is judging the definition: a second one waits for the next. */
  judging?: boolean;
  /** Raised by a decision on the server: a look that read the files before it decides nothing. */
  epoch: number;
}

/** What a look found: what the sign-in would start is what it was started for, a change (and what it is), or it cannot tell. */
type Judged = "same" | "unknown" | { changed: string };
/** Whether what would run under the name now is something the user accepted; "unknown" when that cannot be told. */
type Accepted = "accepted" | "unaccepted" | "unknown";

/* ── Small helpers ──────────────────────────────────────────────────────── */

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** An own member that is an object, else `{}`. */
const member = (o: unknown, key: string): Json => {
  const v = isObject(o) && Object.hasOwn(o, key) ? o[key] : undefined;
  return isObject(v) ? v : {};
};
const invalid = (message: string): ExtError => new ExtError("invalid", message);
const claudeFailed = (message: string): ExtError => new ExtError("ext-claude-failed", message || "Claude Code could not make the change.");

const CHECK_FIRST = "The change may have been made: check before you try again.";
/** A message that tells the person to look first, said once. */
const withCheck = (message: string): string => (message.includes(CHECK_FIRST) ? message : `${message} ${CHECK_FIRST}`.trim());

/**
 * A command whose end nobody saw (`ClaudeCli.run`'s `unknown`) may have made its change, or may still make it: the sessions
 * and the stack follow it as a change, an edit keeps the old entry's file, and the answer tells the person to check first.
 */
class OutcomeUnknown extends ExtError {
  constructor(message: string, extra?: Record<string, unknown>) {
    super("ext-claude-failed", withCheck(message), extra);
  }
}
/** A change of a server whose command was not started, so nothing was changed. */
class NotStarted extends ExtError {}
const hasCode = (err: unknown, ...codes: ExtError["code"][]): err is ExtError => err instanceof ExtError && codes.includes(err.code);

/**
 * The answer's part about the copy to the stack's other accounts (`ExtChangeResult.mirrored`, `kept`, `note`), with `note`, the
 * change's own, first. Null: no copy followed the change (a backup's own entry).
 */
function copyPart(copy: CopyOutcome | null, note?: string): Pick<ExtChangeResult, "mirrored" | "kept" | "note"> {
  const stacked = copy?.stacked === true ? copy : null;
  const notes = [note, stacked?.note].filter((n): n is string => n !== undefined && n !== "");
  return {
    ...(stacked ? { mirrored: stacked.copied, ...(stacked.kept.length > 0 ? { kept: stacked.kept } : {}) } : {}),
    ...(notes.length > 0 ? { note: notes.join("\n") } : {}),
  };
}

/** `holder[key]` as an object, made one when it is not. */
function objectAt(holder: Json, key: string): Json {
  const v = Object.hasOwn(holder, key) ? holder[key] : undefined;
  if (isObject(v)) return v;
  const made: Json = {};
  holder[key] = made;
  return made;
}

/**
 * What storing each named definition does to the first account's `.claude.json`, or, where the function gives undefined, what
 * removing it does (`PredictedChange`, R2-M1). Each function is given the entry stored now. A user's server is in `mcpServers`,
 * one of "Only me, this repository" in `projects.<repo>.mcpServers`, `repo` being the main checkout Claude files it under. A
 * repository's own `.mcp.json` belongs to no account: nothing of the account changes, so nothing is asked about or copied. A local
 * one whose repository is not known names the whole file: the gate after the change finds what it touched.
 */
function serverPrediction(scope: ExtConfigScope, repo: string | null | undefined, changes: [string, (old: unknown) => unknown][]): AccountWriteOptions {
  if (scope === "project") return { touched: [] };
  if (scope === "local" && !repo) return { touched: [".claude.json"] };
  const serversIn = (doc: Json, create: boolean): Json => {
    if (scope === "user") return create ? objectAt(doc, "mcpServers") : member(doc, "mcpServers");
    return create ? objectAt(objectAt(objectAt(doc, "projects"), repo!), "mcpServers") : member(member(member(doc, "projects"), repo!), "mcpServers");
  };
  return {
    predict: {
      ".claude.json": (doc) => {
        let changed = false;
        for (const [name, definition] of changes) {
          const old = serversIn(doc, false);
          const next = definition(Object.hasOwn(old, name) ? old[name] : undefined);
          if (next !== undefined) serversIn(doc, true)[name] = structuredClone(next);
          else if (Object.hasOwn(old, name)) delete old[name];
          else continue;
          changed = true;
        }
        return changed ? doc : null;
      },
    },
  };
}

/** What a switch does to the first account's `.claude.json`: Claude files it in the repository's on/off lists. `repoKey` null: not known, as above. */
function switchPrediction(repoKey: string | null, name: string, enabled: boolean): AccountWriteOptions {
  if (repoKey === null) return { touched: [".claude.json"] };
  return {
    predict: {
      ".claude.json": (doc) => {
        const project = objectAt(objectAt(doc, "projects"), repoKey);
        const without = (key: string): void => {
          if (Array.isArray(project[key])) project[key] = (project[key] as unknown[]).filter((n) => n !== name);
        };
        without("disabledMcpServers");
        if (!enabled) {
          without("enabledMcpServers");
          project.disabledMcpServers = [...(project.disabledMcpServers as unknown[] | undefined ?? []), name];
        }
        return doc;
      },
    },
  };
}

/** Claude says "http" where the file leaves the type out, and "stdio" for a command. */
const sameDefinition = (a: unknown, b: unknown): boolean => {
  const typed = (v: unknown): unknown => (isObject(v) ? { type: typeof v.url === "string" ? "http" : "stdio", ...v } : v);
  return canonicalMcpDefinition(typed(a)) === canonicalMcpDefinition(typed(b));
};

const sameSession = (a: ExtSession, b: ExtSession): boolean =>
  a.kind === b.kind && a.harnessId === b.harnessId && a.taskId === b.taskId && a.cwd === b.cwd;

const clientIdOf = (config: unknown): unknown => member(config, "oauth").clientId;

/** `claude mcp remove` takes a server's sign-in and its OAuth client secret along, and says neither. Which of them it had cannot be read. */
const lostClientSecret = (name: string): string =>
  `If "${name}" used a client secret, type it again: Claude Code removed it with the old entry, and Agetor cannot see whether there was one.`;

/** What an edit that was stored leaves for the user to do. */
function lostByEdit(name: string, old: unknown, next: McpServerDefinition, clientSecret: string | undefined): string | undefined {
  const lines = [
    ...(maySignIn(old) && maySignIn(next) ? [`If "${name}" used a sign-in, sign in to it again: Claude Code removed it with the old entry.`] : []),
    ...(clientIdOf(old) && clientIdOf(next) && clientSecret === undefined ? [lostClientSecret(name)] : []),
  ];
  return lines.length > 0 ? lines.join("\n") : undefined;
}

function checkName(name: unknown): string {
  if (typeof name !== "string" || name === "" || name.length > 512) throw invalid("Name a server.");
  return name;
}

function checkScope(scope: unknown): ExtConfigScope {
  if (!SCOPES.includes(scope as ExtConfigScope)) throw invalid("Choose where the server is stored: user, local or project.");
  return scope as ExtConfigScope;
}

/** One name and definition as Claude would take them, and with no mask in them. */
function checkDefinition(name: string, definition: unknown): McpServerDefinition {
  const read = parseMcpJsonPaste(JSON.stringify({ mcpServers: { [name]: definition ?? null } }));
  if (!read.ok) throw invalid(read.error);
  const checked = withMasks({}, read.servers[0]!.definition);
  if (Buffer.byteLength(JSON.stringify(checked)) > DEFINITION_MAX_BYTES) throw invalid("The server's definition is larger than 1 MB.");
  return checked;
}

/** The definition with its stored values put back; a mask with nothing behind it is refused, never stored. */
function withMasks(stored: unknown, definition: McpServerDefinition): McpServerDefinition {
  try {
    return mergeMaskedDefinition(stored, definition);
  } catch (err) {
    if (err instanceof MaskedValueError) throw invalid(err.message);
    throw err;
  }
}

function checkClientSecret(secret: unknown, definition: McpServerDefinition): string | undefined {
  if (secret === undefined || secret === "") return undefined;
  if (typeof secret !== "string" || /[\0\r\n]/.test(secret)) throw invalid("The client secret must be one line of text.");
  if (secret.includes(EXT_MASK)) throw invalid("Type the client secret. The stored one is not shown.");
  if (typeof definition.url !== "string") throw invalid("A client secret works only with a server at an address.");
  return secret;
}

interface NewServer {
  name: string;
  definition: McpServerDefinition;
}

/** What an add request asks for: a connector, or one or more servers and where they go. */
function readAddRequest(request: ServerAddRequest):
  | { kind: "connector"; name: string; url: string }
  | { kind: "servers"; servers: NewServer[]; scope: ExtConfigScope } {
  const given = [request.definition, request.json, request.line].filter((v) => v !== undefined);
  if (given.length !== 1) throw invalid("Send one of a definition, JSON and a command line.");
  const name = request.name === undefined || request.name === "" ? undefined : checkName(request.name);
  const asked = request.scope === undefined ? undefined : checkScope(request.scope);

  if (request.line !== undefined) {
    if (typeof request.line !== "string") throw invalid("Paste a command line.");
    const line = parseClaudeMcpAddLine(request.line);
    if (!line.ok) throw invalid(line.error);
    if (line.kind === "connector") {
      if (asked === "local" || asked === "project") throw invalid("A claude.ai connector belongs to the account, not to a project.");
      if (request.clientSecret) throw invalid("A claude.ai connector takes no client secret here.");
      return { kind: "connector", name: name ?? line.name, url: line.url };
    }
    if (line.needsClientSecret && !request.clientSecret) throw invalid("This line uses --client-secret. Type the client secret too.");
    const to = name ?? line.name;
    return { kind: "servers", servers: [{ name: to, definition: checkDefinition(to, line.definition) }], scope: asked ?? line.scope ?? "user" };
  }

  let found: { name: string | null; definition: unknown }[];
  if (request.json !== undefined) {
    if (typeof request.json !== "string") throw invalid("Paste JSON.");
    const read = parseMcpJsonPaste(request.json);
    if (!read.ok) throw invalid(read.error);
    found = read.servers;
  } else {
    found = [{ name: null, definition: request.definition }];
  }
  if (found.length > 1 && name !== undefined) throw invalid("The JSON holds several servers, each with its own name. Leave the name out.");
  if (found.length > 1 && request.clientSecret) throw invalid("Add the server that needs the client secret on its own.");
  const servers = found.map((s) => {
    const to = name ?? s.name;
    if (to === null) throw invalid("Give the server a name.");
    return { name: to, definition: checkDefinition(to, s.definition) };
  });
  return { kind: "servers", servers, scope: asked ?? "user" };
}

/* ── Rows ───────────────────────────────────────────────────────────────── */

/** The plugin's name in `plugin:<plugin>:<server>`. */
const pluginOf = (name: string): string => /^plugin:([^:]+):/.exec(name)?.[1] ?? name;

function sourceOf(row: McpStatusRow, caps: CapabilitiesResult, pipelineStep: boolean): ServerSource {
  // `source` is Claude's word for who defined it; a name proves nothing, and only an older `claude` leaves `source` out.
  if (row.source === "plugin" || (row.source === undefined && row.name.startsWith("plugin:"))) return "plugin";
  switch (row.scope) {
    case "user":
    case "local":
    case "project":
    case "claudeai":
      return row.scope;
    case "managed":
    case "enterprise":
      return "managed";
    default:
      // F6: a project server connected live has scope `dynamic`, as one given with --mcp-config has.
      if (caps.dynamic.some((d) => d.name === row.name)) return "project";
      return (pipelineStep && row.name === PIPELINE_MCP_SERVER_NAME) || row.name === LEAD_MCP_SERVER_NAME ? "pipeline" : "dynamic";
  }
}

const SOURCE_LABELS: Record<Exclude<ServerSource, "plugin" | "project">, string> = {
  user: SCOPE_LABELS.user,
  local: SCOPE_LABELS.local,
  claudeai: "claude.ai connector",
  managed: "Managed by your organization",
  dynamic: "Added for this session",
  pipeline: "Pipeline step",
};

const PROJECT_STATE: Record<ClassifiedEntry["state"], ProjectServerInfo["state"]> = {
  "pending-new": "new",
  "pending-changed": "changed",
  approved: "approved",
  rejected: "rejected",
};
const HELD_STATUS: Record<ClassifiedEntry["state"], ServerRowStatus> = {
  "pending-new": "held-new",
  "pending-changed": "held-changed",
  approved: "approved-waiting",
  rejected: "rejected",
};

interface ListInput {
  context: ExtContext;
  session: ExtSession;
  caps: CapabilitiesResult;
  rows: McpStatusRow[];
  chain: ClassifiedEntry[] | "unknown" | null;
  census: CensusRecord | null;
  /** What edits begin from: the stack's first account's entries, or the account's own outside a stack. */
  stored: { user: Json; local: Json };
  /** On a stack's backup: the entries it has and the first account has not. Null elsewhere. */
  own: { user: Json; local: Json } | null;
  /**
   * Edits of these accounts whose old entry the last start could not put back. `moved`: the account that wrote it keeps its servers
   * in another folder now, so no start does. `of`: the account of this window whose servers the copy is of, when that is not the
   * one that wrote it (it keeps its servers in the same folder, R7-S1); its Remove goes there.
   */
  leftovers: (LeftoverEdit & { moved?: boolean; of?: string })[];
  realCwd: string;
  pipelineStep: boolean;
}

function buildRows(input: ListInput): ServerRow[] {
  const { context, session, caps, rows, census, stored, realCwd } = input;
  // F13: on/off is stored for the working folder's repository, and the neutral folder is nobody's.
  const canToggle = context.taskId !== null && session.cwd !== extProbeCwd();
  const offered = (scope: ExtConfigScope): boolean => context.scopes.includes(scope);
  const held = new Set(caps.launch.disabledMcpjsonServers);
  const byName = new Map<string, ClassifiedEntry[]>();
  for (const e of Array.isArray(input.chain) ? input.chain : []) byName.set(e.name, [...(byName.get(e.name) ?? []), e]);

  const canLive = (entries: ClassifiedEntry[]): boolean => !caps.launch.strict && entries.length === 1 && connectsLive(entries, entries[0]!);
  const infoOf = (e: ClassifiedEntry): ProjectServerInfo => {
    const state = PROJECT_STATE[e.state];
    return {
      folder: e.folder,
      fingerprint: e.fingerprint,
      state,
      // As written in the file: the user approves what they can see.
      ...(state === "approved" ? {} : { entry: e.entry }),
      liveConnect: canLive(byName.get(e.name)!),
    };
  };
  /** A decision needs the file's repository (`fileKey`), which a failed lookup leaves unknown. */
  const decisions = (e: ClassifiedEntry): ServerAction[] => {
    if (e.fileKey === null) return [];
    if (e.state === "approved") return ["reject"];
    return e.state === "rejected" ? ["approve"] : ["approve", "reject"];
  };
  /** Only the `.mcp.json` of the working folder itself: `claude mcp` writes no other. */
  const fileActions = (e: ClassifiedEntry): ServerAction[] => (e.folder === realCwd && offered("project") ? editActions(e.name) : []);
  const editActions = (name: string): ServerAction[] => [...(isValidMcpServerName(name) ? (["edit"] as const) : []), ...(name.startsWith("-") ? [] : (["remove"] as const))];

  const ownOf = (scope: "user" | "local", name: string): unknown =>
    input.own !== null && Object.hasOwn(input.own[scope], name) ? input.own[scope][name] : undefined;
  /** A connector the user chose to hide, for a session that still runs it: the choice can be taken back before a restart. */
  const picked = new Set((census?.hidden ?? []).filter((h) => h.picked).map((h) => h.connector));
  /** The plugin servers a connector was picked for: what a clear-pick names. */
  const pickedFor = (connector: string): string[] => (census?.hidden ?? []).filter((h) => h.picked && h.connector === connector).map((h) => h.server);

  /** Why a server waits with nothing to decide: no answer can be looked up or kept for it now. */
  const undecidable = (entries: readonly ClassifiedEntry[]): string | undefined => (unjudged(entries) ? NO_REPOSITORY : undefined);

  const out: ServerRow[] = [];
  const shownEntries = new Set<ClassifiedEntry>();

  for (const r of rows) {
    const source = sourceOf(r, caps, input.pipelineStep);
    const running: ServerRow = {
      name: r.name,
      source,
      sourceLabel: source === "plugin" ? pluginOf(r.name) : source === "project" ? SCOPE_LABELS.project : r.name === LEAD_MCP_SERVER_NAME ? "Project" : SOURCE_LABELS[source],
      scope: null,
      status: r.status,
      config: r.config ? redactMcpConfig(r.config) : null,
      toolCount: r.tools ? r.tools.length : null,
      ...(r.tools ? { tools: r.tools } : {}),
      ...(r.serverInfo?.version ? { serverVersion: r.serverInfo.version } : {}),
      ...(r.error ? { error: r.error } : {}),
      actions: [],
    };
    out.push(running);
    if (source === "pipeline") {
      running.displayName = r.name === LEAD_MCP_SERVER_NAME ? "Project tools" : "Pipeline step tools";
      // Switched off in a terminal: the one thing to do here is to take that back.
      if (r.status === "disabled" && canToggle) running.actions.push("enable");
      continue;
    }
    const actions = running.actions;
    let mayStart = true;

    if (source === "user" || source === "local") {
      const mine = ownOf(source, r.name);
      const definition = mine ?? (Object.hasOwn(stored[source], r.name) ? stored[source][r.name] : undefined);
      running.scope = source;
      if (definition !== undefined) {
        // The stored entry, not the running one: an edit begins from it, and a status row leaves `env` out.
        running.config = redactMcpConfig(definition);
        if (mine !== undefined) running.own = true;
        if (offered(source)) actions.push(...editActions(r.name));
      }
    } else if (source === "project") {
      const entries = byName.get(r.name) ?? [];
      const live = caps.dynamic.find((d) => d.name === r.name)?.fingerprint;
      // Nearest folder first, which is the one Claude starts.
      const entry = entries.find((e) => e.fingerprint === live) ?? entries[0];
      if (r.scope === "project" && held.has(r.name)) running.violation = true;
      if (entry) {
        shownEntries.add(entry);
        running.project = infoOf(entry);
        running.sourceLabel = entry.folder;
        if (entry.folder === realCwd) running.scope = "project";
        mayStart = entries.every((e) => e.state === "approved");
        const why = undecidable(entries);
        if (why !== undefined) running.error = running.error === undefined ? why : `${why}\n${running.error}`;
        if (mayStart) {
          if (entry.folder === realCwd) running.config = redactMcpConfig(entry.entry);
          actions.push(...fileActions(entry));
        }
        actions.push(...decisions(entry));
      } else {
        mayStart = false;
        // LF14: it stays up through every reload, and nothing can start it again.
        if (Array.isArray(input.chain) && r.status !== "disabled" && r.status !== "failed") running.status = "removed-from-file";
      }
    }

    if (r.status === "disabled") {
      if (canToggle && mayStart) actions.push("enable");
      continue;
    }
    if (canToggle) actions.push("disable");
    if (mayStart) actions.push("reconnect");
    // Claude's own callback connects the server when the sign-in is done. Whether it starts the definition the sign-in was
    // opened for or the one the files give by then is not measured, so a sign-in whose definition changes is stopped.
    if (r.status === "needs-auth" && mayStart) actions.push("sign-in");
    if (r.status === "connected" && maySignIn(r.config)) actions.push("sign-out");
    if (source === "claudeai" && picked.has(r.name)) {
      actions.push("clear-pick");
      running.pickedFor = pickedFor(r.name);
    }
  }

  // What is stored and the session did not load: added outside it, shadowed by another of its name, or a strict launch.
  for (const scope of ["user", "local"] as const) {
    const all: Json = { ...stored[scope], ...input.own?.[scope] };
    for (const [name, definition] of Object.entries(all)) {
      if (!isObject(definition) || rows.some((r) => r.name === name && sourceOf(r, caps, input.pipelineStep) === scope)) continue;
      out.push({
        name, source: scope, sourceLabel: SOURCE_LABELS[scope], scope, status: "not-loaded", config: redactMcpConfig(definition), toolCount: null,
        ...(ownOf(scope, name) === undefined ? {} : { own: true as const }),
        actions: offered(scope) ? editActions(name) : [],
      });
    }
  }

  const reported = new Set(rows.map((r) => r.name));
  for (const [name, entries] of byName) {
    const runs = entries.some((e) => shownEntries.has(e));
    for (const [i, e] of entries.entries()) {
      if (shownEntries.has(e)) continue;
      // Two files define it and both are approved: one row says when it starts.
      if (e.state === "approved" && (runs || entries.slice(0, i).some((x) => x.state === "approved"))) continue;
      const info = infoOf(e);
      if (e.state === "approved") info.connects = connectsWhen({ context, session, launch: caps.launch, live: info.liveConnect });
      out.push({
        name,
        source: "project",
        sourceLabel: e.folder,
        scope: e.folder === realCwd ? "project" : null,
        status: HELD_STATUS[e.state],
        config: redactMcpConfig(e.entry),
        toolCount: null,
        project: info,
        ...(e.fileKey === null ? { error: NO_REPOSITORY } : {}),
        // A held server offers the decision and nothing else.
        actions: [...(e.state === "approved" ? fileActions(e) : []), ...decisions(e)],
      });
    }
  }

  const denied = new Set(caps.launch.deniedMcpServers.map((d) => d.serverName));
  const free = (census?.connectors ?? []).filter((c) => !census!.hidden.some((h) => h.connector === c));
  const hiddenShown = new Set<string>();
  for (const found of census?.hidden ?? []) {
    // Hidden is what this session was started without; a stored entry alone may belong to another repository or be newer.
    if (!denied.has(found.connector) || reported.has(found.connector) || hiddenShown.has(found.connector)) continue;
    // One row per connector, also when it hides for two plugins; the user's own pick of it first, which can be changed.
    hiddenShown.add(found.connector);
    const h = census!.hidden.find((x) => x.connector === found.connector && x.picked) ?? found;
    // One found by its address is a fact; only the user's own choice can be changed or taken back.
    const choice: Pick<ServerRow, "candidates" | "actions" | "pickedFor"> = h.picked
      ? { candidates: [h.connector, ...free], actions: [...(free.length > 0 ? (["pick-connector"] as const) : []), "clear-pick"], pickedFor: pickedFor(h.connector) }
      : { actions: [] };
    out.push({
      name: h.connector, source: "claudeai", sourceLabel: SOURCE_LABELS.claudeai, scope: null, status: "hidden", config: null, toolCount: null,
      hidden: { plugin: h.plugin, server: h.server, picked: h.picked }, ...choice,
    });
  }
  for (const u of census?.unidentified ?? []) {
    if (reported.has(u.server)) continue;
    out.push({
      name: u.server, source: "plugin", sourceLabel: u.plugin, scope: null, status: "unidentified", config: null, toolCount: null,
      candidates: free, actions: free.length > 0 ? ["pick-connector"] : [],
    });
  }

  // A change that ended unseen, could not put an old entry back, or left a command that may still run: the row of its name says so.
  const isStored = (l: LeftoverEdit): boolean => l.scope === "project"
    ? (byName.get(l.name) ?? []).some((e) => e.folder === realCwd)
    : Object.hasOwn(stored[l.scope], l.name) || ownOf(l.scope, l.name) !== undefined;
  for (const l of input.leftovers) {
    const there = isStored(l) ? out.find((r) => r.scope === l.scope && r.name === l.name) : undefined;
    // Of which repository it is a copy is not known, or it is of the folder the account had: nothing says it is of the server
    // stored here, so it has a row of its own.
    const another = there !== undefined && (l.ranIn !== undefined || l.moved === true);
    if (there && !another) {
      const why = l.kind === "edit"
        ? `Agetor did not see an edit of "${l.name}" end. Check that this is the entry you want. Its old entry is kept in ${l.file} until a start of Agetor has looked at it.`
        : `A Claude Code command of an earlier change of "${l.name}" was not seen to end, so it may still change this server. Agetor looks again when you change the server or Agetor starts again.${l.kind === "taken-over" ? ` A copy of this entry is in ${l.file} until then.` : ""}`;
      there.error = there.error === undefined ? why : `${why}\n${there.error}`;
      continue;
    }
    // Asked for: a Remove that took the name away, or an Add that did not store it, which was told then.
    if (l.kind === "command") continue;
    // Remove drops the copy, so the entry does not come back at the next start. A backup's own edit is that account's to remove; a
    // repository's own server is no account's.
    const own = l.scope !== "project" && (l.of ?? l.harnessId) !== (input.context.stack?.writeAccount ?? input.context.harnessId);
    const what = l.ranIn !== undefined
      ? `An edit of "${l.name}" in ${l.ranIn} did not end in sight, and git could not say which repository that folder belongs to, so whether the server is still stored there is not known.`
      : l.kind === "edit"
        ? `An edit of "${l.name}" stopped half way, and its old entry is not back.`
        : `A Claude Code command of an earlier change of "${l.name}" may have taken its entry away after an edit of it had ended.`;
    const next = l.moved
      ? `The account that made the edit keeps its servers in another folder now, so Agetor does not put it back${another ? "." : ": remove it once you need the copy no longer."}`
      : `Agetor tries to put it back at a start, once no command of that edit can still run${another ? "." : ", unless you remove it."}`;
    out.push({
      name: l.name, source: l.scope, sourceLabel: SCOPE_LABELS[l.scope], scope: null, status: "failed", config: null, toolCount: null,
      error: `${what} A copy of it is in ${l.file}. ${next}${another ? ` The "${l.name}" stored here is another server, and Remove would take that one: to drop only the copy, delete the file.` : ""}`,
      ...(own ? { own: true as const } : {}),
      actions: another ? [] : ["remove"],
    });
  }
  return out;
}

/** When an approved server that does not run yet starts, by the rules of `Approvals.reconcileSession`. */
function connectsWhen(a: {
  context: Pick<ExtContext, "turnOpen" | "hasConversation">;
  session: ExtSession;
  launch: Pick<CapabilitiesResult["launch"], "strict" | "reason">;
  live: boolean;
}): ApprovedConnects {
  // Strict by the account's own `--strict-mcp-config`: every session of it starts that way, so a restart would load nothing.
  if (a.launch.strict && strictReasonOf(a.launch) === null) return "not-in-session";
  // A child is not the task's session; that one starts with everything approved by then. Agetor's own strict launch ends with it.
  if (a.session.kind === "child" || a.launch.strict || !a.live) return "restart";
  if (a.context.turnOpen) return "turn-end";
  return a.context.hasConversation ? "apply" : "now";
}

/* ── The service ────────────────────────────────────────────────────────── */

export function makeServers(deps: ServersDeps): Servers {
  const { sessions, approvals, cli } = deps;
  const now = deps.now ?? Date.now;
  const resolveFolder = deps.resolveFolder ?? taskDirRealpath;
  const readAccountJson = deps.readAccountJson ?? ((file: string) => discoveryFs().readJsonCached(file));
  const timers = deps.timers ?? {
    set: (fn: () => void, ms: number): unknown => {
      const timer = setTimeout(fn, ms);
      // An open sign-in never keeps the core from ending.
      timer.unref();
      return timer;
    },
    clear: (timer: unknown): void => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };

  async function harnessOf(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return harness;
  }

  const taskIdOf = (scope: ExtScope): string | undefined => ("task" in scope ? scope.task : undefined);

  async function taskOf(scope: ExtScope): Promise<Task | null> {
    if (!("task" in scope)) return null;
    const task = await deps.getTask(scope.task);
    if (!task) throw new ExtError("not-found", "That task no longer exists");
    return task;
  }

  /** The folder a server of this scope is stored for; undefined for `user`, which belongs to no folder. */
  async function folderFor(scope: ExtScope, to: ExtConfigScope, context: ExtContext): Promise<string | undefined> {
    if (to === "user") return undefined;
    const task = await taskOf(scope);
    if (task === null || context.project === "account") throw invalid("Open this from a task: an account has no repository to store the server for.");
    if (context.project === "multi-repository") throw invalid('This task has several repositories, so a server can be stored only for "All my projects".');
    if (context.project === "not-started") throw invalid("Start the task once first: it has no folder of its repository yet.");
    const folder = await cliFolderFor({ scope: to, task, cwd: task.worktreePath ?? task.workdir, isTrusted: deps.isTrusted });
    if (folder === extProbeCwd()) throw new ExtError("ext-not-trusted", "Trust this task's folder first: the server would belong to its repository.");
    return folder;
  }

  /**
   * Tells the other sessions. The asking one is looked up after the change, so a helper session started here has it already;
   * one that cannot start takes nothing away from a change that is stored.
   */
  async function told(scope: ExtScope, harnessId: string, change: ExtChange, acting?: ExtSession): Promise<ExtChangeResult> {
    const session = acting ?? (await sessions.get(scope).catch(() => undefined));
    try {
      const { waiting, held } = await deps.afterChange(harnessId, change, session);
      return { ok: true, waiting, held };
    } catch (err) {
      // The change is stored, so it must not be reported as failed. The session has not taken it: that is what waiting means.
      warn("a change is stored, but running sessions were not told", err);
      return { ok: true, waiting: 1, held: false };
    }
  }

  /* ── Reading a session ────────────────────────────────────────────────── */

  /** Every status read: what it says about open sign-ins, seen servers and duplicates is noted each time. */
  async function statusOf(session: ExtSession): Promise<McpStatusRow[]> {
    const answered = await session.call<McpStatusRow[]>("status");
    const secretsOf = answered.some((r) => r.error) ? await storedSecrets(session, { recentMs: RECENT_CHAIN_MS }) : null;
    const rows = secretsOf ? answered.map((r) => (r.error ? { ...r, error: scrubSecrets(r.error, secretsOf(r.name)) } : r)) : answered;
    for (const [key, flow] of open) {
      if (sameSession(flow.session, session) && rows.some((r) => r.name === flow.name && r.status === "connected")) void settle(key, flow, true);
    }
    await deps.notices.noteStatus(session, rows).catch((err: unknown) => warn("a status read could not be noted", err));
    return rows;
  }

  /**
   * The secret values of a server by its name, from the files. Claude leaves `env` out of a program's row, and the program's own
   * error may repeat one of them.
   */
  async function storedSecrets(session: ExtSession, o?: { recentMs: number }): Promise<(name: string) => string[]> {
    const neutral = session.cwd === extProbeCwd();
    const [{ user, local }, chain] = await Promise.all([
      (neutral ? Promise.resolve(null) : resolveFolder(session.cwd)).then((real) => storedDefinitions(session.harnessId, session, real ?? session.cwd)),
      neutral ? [] : harnessOf(session.harnessId).then((h) => approvals.chainFor(session.cwd, h, { ...o, taskId: session.taskId })).catch(() => []),
    ]);
    // Not known which repository's servers are the session's: a secret of any one of that name is taken out.
    const anyRepository = !neutral && session.repoUnknown === true
      ? Object.values(member(await harnessOf(session.harnessId).then(accountJson, () => null), "projects")).map((p) => member(p, "mcpServers"))
      : [];
    return (name) => {
      const own = [user, local, ...anyRepository].flatMap((at) => (Object.hasOwn(at, name) ? [at[name]] : []));
      const repository = Array.isArray(chain) ? chain.filter((e) => e.name === name).map((e) => e.entry) : [];
      return [...own, ...repository].flatMap((d) => mcpSecretValues(d));
    };
  }

  /** Claude's refusal may quote what the server said. */
  const withoutSecrets = async (err: ExtError, session: ExtSession, name: string, alsoSecret: readonly string[] = []): Promise<ExtError> =>
    new ExtError(err.code, scrubSecrets(err.message, [...alsoSecret, ...(await storedSecrets(session))(name)]), err.extra);

  /** A server's row after Claude refused something about it; null when it has none, undefined when that could not be read. */
  async function lookAt(session: ExtSession, name: string): Promise<McpStatusRow | null | undefined> {
    try {
      return (await statusOf(session)).find((r) => r.name === name) ?? null;
    } catch {
      return undefined;
    }
  }

  /** Read through the cache: a list is polled. Null when it cannot be read. */
  const accountJson = (harness: Harness): Promise<unknown> =>
    readAccountJson(path.join(claudeJsonDirFor(harness), ".claude.json")).catch(() => null);

  /** The account's own servers by scope, for rows an edit can begin from. */
  async function storedDefinitions(harnessId: string, session: ExtSession, realCwd: string): Promise<{ user: Json; local: Json }> {
    const harness = await deps.getHarness(harnessId);
    if (!harness) return { user: {}, local: {} };
    return definitionsIn(await accountJson(harness), session, realCwd);
  }

  /** The servers of `.claude.json` by scope; "Only me, this repository" as Claude reads it for the session's folder. */
  function definitionsIn(json: unknown, session: ExtSession, realCwd: string): { user: Json; local: Json } {
    const projects = member(json, "projects");
    const local = [session.repoKey, realCwd, session.cwd].map((key) => (key === null ? {} : member(member(projects, key), "mcpServers")));
    return { user: member(json, "mcpServers"), local: Object.assign({}, ...local.reverse()) as Json };
  }

  async function list(scope: ExtScope): Promise<ServersResponse> {
    const [context, task] = await Promise.all([deps.context(scope), taskOf(scope)]);
    const read = async (): Promise<[ExtSession, CapabilitiesResult, McpStatusRow[]]> => {
      const session = await sessions.get(scope);
      return [session, ...(await Promise.all([session.call<CapabilitiesResult>("capabilities"), statusOf(session)]))];
    };
    // A session that ended while it was asked: whoever answers for the scope now is asked once.
    const [session, caps, rows] = await read().catch((err: unknown) => {
      if (hasCode(err, "ext-no-session")) return read();
      throw err;
    });
    const harness = await harnessOf(session.harnessId);
    const inFolder = task !== null && session.cwd !== extProbeCwd();
    const realCwd = inFolder ? ((await resolveFolder(session.cwd)) ?? session.cwd) : session.cwd;
    const writeAccount = context.stack?.writeAccount ?? harness.id;
    const [chain, census, stored, mine] = await Promise.all([
      inFolder ? approvals.chainFor(session.cwd, harness, { taskId: session.taskId }) : null,
      deps.census.stored(harness.id),
      storedDefinitions(writeAccount, session, realCwd),
      writeAccount === harness.id ? null : storedDefinitions(harness.id, session, realCwd),
    ]);
    // The mirror copies the first account's entries over a backup's, and keeps only those the first account has none of.
    const only = (all: Json, first: Json): Json => Object.fromEntries(Object.entries(all).filter(([name]) => !Object.hasOwn(first, name)));
    const own = mine && { user: only(mine.user, stored.user), local: only(mine.local, stored.local) };
    // Edits of another task's folder belong to its list, and one whose folder is gone to nobody's (recovery drops it). One of
    // "Only me, this repository" belongs to the repository, which every worktree of it shares.
    const accounts = new Map([[harness.id, harness], [writeAccount, writeAccount === harness.id ? harness : await harnessOf(writeAccount)]]);
    const found = leftoverServerEdits(
      deps.dataDir,
      [...accounts.values()].map((h) => ({ id: h.id, home: serversHomeOf(h) })),
      inFolder ? [...new Set([realCwd, session.cwd])] : [],
      inFolder && session.repoKey !== null ? [session.repoKey] : [],
    );
    const leftovers = await Promise.all(found.map(async (l) => {
      const account = accounts.get(l.harnessId);
      // A repository's own server's copy records no folder (it is listed by the task's folder): it is no account's.
      if (account !== undefined || l.home === undefined) {
        return { ...l, moved: l.home !== undefined && account !== undefined && !sameServersHome(l.home, serversHomeOf(account)) };
      }
      // Listed by its folder: another account's copy of servers one of these keeps there too (R7-S1), the first account's before a
      // backup's. A start puts it back through the account that wrote it while that one keeps its servers there, or through one of
      // these once it is gone; while it keeps them elsewhere, none does (`recoverOne`). Not told: as a start would try.
      const home = l.home;
      const of = [writeAccount, harness.id].find((id) => sameServersHome(home, serversHomeOf(accounts.get(id)!)))!;
      const writer = await deps.getHarness(l.harnessId).catch(() => null);
      return { ...l, of, moved: writer !== null && writer !== undefined && !sameServersHome(home, serversHomeOf(writer)) };
    }));
    const answered: ExtContext = {
      ...context,
      answeredBy: session.kind,
      turnOpen: sessions.turnOpen(session),
      hasConversation: sessions.hasConversation(session),
      claudeVersion: caps.claudeVersion ?? context.claudeVersion,
    };
    const servers = buildRows({ context: answered, session, caps, rows, chain, census, stored, own, leftovers, realCwd, pipelineStep: !!task?.pipelineParentId });
    for (const row of servers) {
      const why = stopped.get(flowKey(scope, row.name));
      if (why !== undefined) row.error = row.error === undefined ? why : `${why}\n${row.error}`;
    }
    return {
      context: answered,
      servers,
      strict: strictReasonOf(caps.launch),
      holdOff: caps.launch.reason === "switched-off",
      // 0: a live session showed a duplicate, and no check has run yet.
      censusAt: census?.checkedAt || null,
    };
  }

  /* ── Add, edit, remove ────────────────────────────────────────────────── */

  type CliResult = Awaited<ReturnType<ClaudeCli["run"]>>;
  /** Where a command works: the account, the scope and, for a repository's, its folder. */
  interface Place {
    harness: Harness;
    scope: ExtConfigScope;
    cwd: string | undefined;
    /** For `local`, what `repoOf` answered: the key its servers are filed under, null when that could not be told. */
    repo?: string | null;
  }
  /** Told of each command a change starts, before it is awaited, so a later start can wait for one that outlives this core. */
  type OnSpawn = (id: SpawnedCommand) => Promise<void>;
  /** The change's file, told of each of its commands before it starts and once it runs (`WatchedCli`). */
  type Watch = { beforeSpawn: () => Promise<void>; onSpawn: OnSpawn; onExit: (pid: number) => void };
  const watchOf = (notes: CommandNotes): Watch => ({ beforeSpawn: notes.noteSpawning, onSpawn: notes.noteCommand, onExit: notes.noteExit });

  /** A command that could not be run at all is an answer like a failed one: an edit has an entry to put back. */
  async function claude(
    at: Place,
    a: { args: string[]; stdin?: string; env?: Record<string, string>; secrets: string[]; restores?: boolean } & Partial<Watch>,
  ): Promise<CliResult> {
    try {
      return await cli.run(at.harness, { ...a, ...(at.cwd === undefined ? {} : { cwd: at.cwd }) });
    } catch (err) {
      if (hasCode(err, "ext-not-trusted")) throw err;
      return { ok: false, exitCode: -1, message: scrubSecrets(err instanceof Error ? err.message : String(err), a.secrets) };
    }
  }

  /** Null: there is none. Throws when that could not be told: never "there is none", which a change would go on from. */
  async function readStored(at: Place, name: string): Promise<unknown> {
    if (at.scope === "local" && at.repo === null) throw repositoryUnknown(name, "Not read");
    return deps.config.readStoredServer(at.harness, at.scope, name, at.cwd, at.repo ?? undefined);
  }

  /** The one way a definition is stored: on stdin, and a client secret in the environment. */
  async function store(
    at: Place,
    { name, definition }: NewServer,
    clientSecret: string | undefined,
    secrets: string[],
    o: { restores?: boolean; watch?: Watch } = {},
  ): Promise<CliResult> {
    const res = await claude(at, {
      ...(o.restores ? { restores: true } : {}),
      ...(o.watch ?? {}),
      args: ["mcp", "add-json", name, "-", "--scope", at.scope, ...(clientSecret === undefined ? [] : ["--client-secret"])],
      stdin: JSON.stringify(definition),
      ...(clientSecret === undefined ? {} : { env: { MCP_CLIENT_SECRET: clientSecret } }),
      secrets,
    });
    // Ended unseen: the definition stored proves it was done. Anything else proves nothing, for the command may still store it.
    if (res.ok || !res.unknown) return res;
    const there = await readStored(at, name).catch(() => null);
    return there !== null && sameDefinition(there, definition) ? { ...res, ok: true } : res;
  }

  const secretsOf = (...values: unknown[]): string[] => values.flatMap((v) => (typeof v === "string" ? [v] : v === undefined ? [] : mcpSecretValues(v)));

  /**
   * The main checkout a server of "Only me, this repository" is filed under, which is what its edit's copy belongs to: every
   * worktree of the repository shares it. The folder itself where it certainly has no repository; null when git could not say,
   * asked twice, and Agetor does not know it either; undefined for the other scopes.
   */
  async function repoOf(to: ExtConfigScope, cwd: string | undefined, scope: ExtScope): Promise<string | null | undefined> {
    if (to !== "local" || cwd === undefined) return undefined;
    const ask = () => deps.config.resolveRepoRoots(cwd, { known: true, taskId: taskIdOf(scope) }).catch(() => "unknown" as const);
    const first = await ask();
    const said = first === "unknown" ? await ask() : first;
    return said === "unknown" ? null : isRepository(said) ? said.main : cwd;
  }

  /** For a change that begins from what is stored: without the repository, what a read finds or misses says nothing. */
  const repositoryUnknown = (name: string, refusal: string): ExtError =>
    new ExtError("ext-changed", `${refusal}: git could not say which repository this folder belongs to, so which "${name}" is stored for it is not known. Nothing was changed; try again.`);

  /**
   * The names of `names` that are stored in another scope too, for the account and folders of `scope`. A reload keeps the copy a
   * session runs (F9), so such a name is reconnected: it then starts the one that wins now. A scope that cannot be read counts.
   */
  async function storedElsewhere(scope: ExtScope, context: ExtContext, harness: Harness, but: ExtConfigScope, names: readonly string[]): Promise<string[]> {
    const places: Place[] = [];
    for (const other of SCOPES) {
      if (other === but) continue;
      if (other === "user") {
        places.push({ harness, scope: other, cwd: undefined });
        continue;
      }
      const cwd = await folderFor(scope, other, context).catch(() => null);
      if (cwd) places.push({ harness, scope: other, cwd, repo: await repoOf(other, cwd, scope) });
    }
    const found: string[] = [];
    for (const name of names) {
      const there = await Promise.all(places.map((at) => readStored(at, name).then((v) => v !== null, () => true)));
      if (there.some(Boolean)) found.push(name);
    }
    return found;
  }

  /**
   * Runs `work` on the account that stores what is changed: the stack's first account through `accountWrite`, judged with
   * `opts`, or with `own` the asked backup itself, under its own lock and with no copy, for an entry the first account does not
   * have. `copy`: what the copy to the stack's other accounts did; null when none followed.
   */
  async function onAccount<T>(
    context: ExtContext, own: boolean, to: ExtConfigScope, name: string, at: Pick<Place, "cwd" | "repo">, opts: AccountWriteOptions,
    work: (account: string) => Promise<T>,
  ): Promise<{ result: T; copy: CopyOutcome | null }> {
    if (!own) {
      const { result, ...copy } = await deps.accountWrite.withCopy(context.harnessId, ({ writeAccount }) => withServerFileLock(to, at.cwd, () => work(writeAccount)), opts);
      return { result, copy };
    }
    const first = context.stack?.writeAccount;
    if (first === undefined || first === context.harnessId) throw invalid("Only a backup account of a stack has servers of its own.");
    if (to === "project") throw invalid("A repository's server belongs to no account.");
    const firstHarness = await harnessOf(first);
    // The next copy would put the first account's over it.
    if ((await readStored({ harness: firstHarness, scope: to, ...at }, name)) !== null) {
      throw new ExtError("ext-changed", `"${name}" is stored on ${firstHarness.label}, the stack's first account, too. Change it there.`);
    }
    return { result: await deps.lockAccount(context.harnessId, () => work(context.harnessId)), copy: null };
  }

  async function add(scope: ExtScope, request: ServerAddRequest): Promise<ServerAddResponse> {
    const asked = readAddRequest(request);
    if (asked.kind === "connector") return { ...(await addConnector(scope, asked)), added: [asked.name], failed: [] };
    const clientSecret = checkClientSecret(request.clientSecret, asked.servers[0]!.definition);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, asked.scope, context);
    const added: string[] = [];
    const failed: { name: string; error: string }[] = [];
    let unseen = false;
    let replaced: string[] = [];
    const failure = (): string => (failed.length === 1 ? failed[0]!.error : failed.map((f) => `${f.name}: ${f.error}`).join("\n"));
    const repo = await repoOf(asked.scope, cwd, scope);
    if (repo === null) {
      const names = asked.servers.map((s) => `"${s.name}"`).join(", ");
      throw new ExtError("ext-changed", `Not added: git could not say which repository this folder belongs to, so where ${names} would be stored is not known. Nothing was changed; try again.`);
    }
    const settled = new Set((await Promise.all(asked.servers.map((s) => settleEarlier(context, false, asked.scope, cwd, repo, s.name)))).flatMap((s) => [...s]));
    const predicted = serverPrediction(asked.scope, repo, asked.servers.map((s) => [s.name, () => s.definition]));
    const copy: CopyOutcome = await deps.accountWrite.withCopy(context.harnessId, ({ writeAccount }) => withServerFileLock(asked.scope, cwd, async () => {
      const at: Place = { harness: await harnessOf(writeAccount), scope: asked.scope, cwd, repo };
      for (const server of asked.servers) {
        const key = keyFor(at, server.name);
        const res = await refuseWhileRunning(key, settled, "Not added")
          .then(() => traced(key, "Not added", (watch) => store(at, server, clientSecret, secretsOf(server.definition, clientSecret), { watch })))
          .catch((err: unknown): CliResult => {
            if (err instanceof NotStarted) return { ok: false, exitCode: -1, message: err.message };
            throw err;
          });
        // The new entry is what the user decided last: an old one that an edit of the name left must not come back.
        if (res.ok) {
          try {
            dropServerEdits(deps.dataDir, key);
          } catch (err) {
            // The server is stored, and a start puts nothing back for a name that is.
            warn("what earlier changes of a server left could not be read after it was added", err);
          }
          added.push(server.name);
        }
        else failed.push({ name: server.name, error: res.unknown ? withCheck(res.message) : res.message });
        unseen ||= !res.ok && res.unknown === true;
      }
      // Nothing was stored, so there is nothing to copy to the stack either.
      if (added.length === 0 && !unseen) throw claudeFailed(failure());
      replaced = asked.scope === "project" || added.length === 0 ? [] : await storedElsewhere(scope, context, at.harness, asked.scope, added);
    }), predicted);
    // A repository's server waits for its approval. One that comes before another of its name runs only once reconnected.
    const change: ExtChange = replaced.length > 0 ? { kind: "config", reconnect: replaced } : { kind: "config" };
    const result = await told(scope, context.harnessId, change);
    if (added.length === 0) throw new OutcomeUnknown(failure());
    return { ...result, ...copyPart(copy), added, failed };
  }

  /**
   * Removes an entry. Done as well when Claude did not say so but the entry is gone. Throws when the entry is still there: an
   * `OutcomeUnknown` when nobody saw the command end, for then it may still take the entry away, and when what is stored after
   * it could not be read.
   */
  async function removeEntry(at: Place, name: string, secrets: string[], watch?: Watch): Promise<void> {
    const res = await claude(at, { args: ["mcp", "remove", name, "--scope", at.scope], secrets, ...(watch ?? {}) });
    if (res.ok) return;
    const there = await readStored(at, name).then((v) => v !== null, () => "unknown" as const);
    if (there === false) return;
    throw res.unknown || there === "unknown" ? new OutcomeUnknown(res.message) : claudeFailed(res.message);
  }

  const notStored = (name: string, scope: ExtConfigScope, harness: Harness): ExtError =>
    new ExtError("not-found", `There is no server "${name}" under "${SCOPE_LABELS[scope]}"${scope === "project" ? "" : ` on ${harness.label}`}.`);

  const journal: JournalDeps = { dataDir: deps.dataDir, table: deps.processTable, commandWaitMs: deps.commandWaitMs };
  const keyFor = (at: Place, name: string): ServerKey => ({ harnessId: at.harness.id, scope: at.scope, cwd: at.cwd, repo: at.repo, name, home: serversHomeOf(at.harness) });

  /** The account a change is made on, as `onAccount` picks it. */
  const writerFor = (context: ExtContext, own: boolean): string => (own ? context.harnessId : (context.stack?.writeAccount ?? context.harnessId));

  /**
   * Before a change of a server takes its locks: a `claude mcp` command an earlier change of it left running when its core stopped
   * would still change what is stored, so it is waited for and ended. `own`: as in `onAccount`, which picks the account again.
   */
  const settleEarlier = async (context: ExtContext, own: boolean, scope: ExtConfigScope, cwd: string | undefined, repo: string | null | undefined, name: string, o: WhichEdits = {}): Promise<SettledEdits> => {
    const harness = await harnessOf(writerFor(context, own));
    return settleServerEdits(journal, keyFor({ harness, scope, cwd, repo }, name), o);
  };

  /**
   * Runs the one command of a Remove or an Add (`work`) with a trace of it in the data folder, for it can outlive this core. Throws
   * `NotStarted`, with nothing run, when the trace cannot be written. `refusal`: how that error begins. `begun`: called once the
   * command is about to run.
   */
  async function traced<T>(key: ServerKey, refusal: string, work: (watch: Watch) => Promise<T>, begun?: () => void): Promise<T> {
    const trace = await openServerCommand({ ...journal, now }, key).catch((err: unknown) => {
      warn("the command of a server change could not be noted", err);
      throw new NotStarted("ext-claude-failed", `${refusal}: Agetor could not write down the command it was about to start, so nothing was changed.`);
    });
    try {
      begun?.();
      return await work(watchOf(trace));
    } finally {
      await trace.done();
    }
  }

  const unreadEdits = (err: unknown, name: string, refusal: string): ExtError => {
    warn("what earlier changes of a server left could not be read", err);
    const where = err instanceof UnreadServerEdits ? `${err.path}, where it keeps what an earlier change of a server left` : "what earlier changes of servers left";
    return new NotStarted("ext-changed", `${refusal}: Agetor could not read ${where}, so whether one of "${name}" still waits is not known. Nothing was changed; try again, or make it readable for your user.`);
  };

  /** A Remove and an Add hold no entry to put back, so neither can take over a command that may still change the server. */
  async function refuseWhileRunning(key: ServerKey, settled: SettledEdits, refusal: string, o: WhichEdits = {}): Promise<void> {
    const earlier = await serverEditsRunning(journal, key, settled, o).catch((err: unknown) => {
      throw unreadEdits(err, key.name, refusal);
    });
    if (earlier.commands.length === 0 && earlier.spawning === null) return;
    const pids = earlier.commands.map((c) => c.pid).join(", ");
    throw new NotStarted("ext-changed", `${refusal}: a Claude Code command of an earlier change of "${key.name}" may still run${pids === "" ? "" : ` (process ${pids})`} and could change it again. Try again once it has ended.`);
  }

  /** The old entry, kept in the data folder until the new one or the old one is stored again. Throws when it cannot be kept. */
  async function keep(at: Place, name: string, old: Json, settled: SettledEdits): Promise<OpenEdit> {
    try {
      return await openServerEdit({ ...journal, now }, { ...keyFor(at, name), old }, settled);
    } catch (err) {
      if (err instanceof ServerEditTooBig) {
        throw invalid(`The stored entry of "${name}" is too big for Agetor to keep a copy of while it edits it, so nothing was changed. Edit it in a terminal.`);
      }
      if (err instanceof UnreadServerEdits) throw unreadEdits(err, name, "Not edited");
      warn("the old entry of a server could not be kept before an edit", err);
      // Nothing would bring the server back if Agetor stopped between the two commands.
      throw new Error("The old entry could not be saved first, so nothing was changed.");
    }
  }

  async function edit(scope: ExtScope, name: string, request: ServerEditRequest): Promise<ExtChangeResult> {
    checkName(name);
    const to = checkScope(request.scope);
    // Claude takes no other name back, and by then the old entry would be gone.
    if (!isValidMcpServerName(name)) throw invalid(`"${name}" can't be edited here, because Claude Code accepts no new server with that name.`);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, to, context);
    const repo = await repoOf(to, cwd, scope);
    if (repo === null) throw repositoryUnknown(name, "Not edited");
    const own = request.own === true;
    const settled = await settleEarlier(context, own, to, cwd, repo, name);
    let changed = true;
    let note: string | undefined;
    let replaced = false;
    let unknown: OutcomeUnknown | null = null;
    // The new definition as the edit makes it of the entry stored then; one the edit would refuse changes nothing.
    const nextOf = (old: unknown): unknown => {
      if (!isObject(old) || !isObject(request.definition)) return old;
      try {
        return checkDefinition(name, withMasks(old, request.definition));
      } catch {
        return old;
      }
    };
    const make = async (account: string): Promise<void> => {
      const at: Place = { harness: await harnessOf(account), scope: to, cwd, repo };
      const old = await readStored(at, name);
      if (!isObject(old)) throw notStored(name, to, at.harness);
      if (!isObject(request.definition)) throw invalid("Send the server's definition.");
      const next = checkDefinition(name, withMasks(old, request.definition));
      const clientSecret = checkClientSecret(request.clientSecret, next);
      // Removing it would take its sign-in along for nothing.
      if (clientSecret === undefined && sameDefinition(old, next)) {
        changed = false;
        return;
      }
      const secrets = secretsOf(old, next, clientSecret);
      // A delete of the task waits for all three commands, and lets the last one run when it has ended the second: else the entry is lost.
      // The file of the old entry goes only once what is stored is known; after a command that ended unseen, a start looks again.
      try {
        await cli.during(cwd, async () => {
          const kept = await keep(at, name, old, settled);
          // Each command is written into the file before it starts and before it is awaited: a start after this core ended waits
          // for one that may still run.
          const watch = watchOf(kept);
          // Until it ends, the list does not show the missing name as a failed edit; after, a file still there is left over.
          try {
            try {
              // F31: a name that exists is refused, so the old entry goes first.
              await removeEntry(at, name, secrets, watch);
            } catch (err) {
              // Refused while the entry is still there: nothing to bring back.
              if (hasCode(err, "ext-claude-failed", "ext-not-trusted") && !(err instanceof OutcomeUnknown)) await kept.done();
              throw err;
            }
            const res = await store(at, { name, definition: next }, clientSecret, secrets, { watch });
            if (res.ok) {
              await kept.done({ ...next });
              note = lostByEdit(name, old, next, clientSecret);
              return;
            }
            const back = await store(at, { name, definition: old as McpServerDefinition }, undefined, secrets, { restores: true, watch });
            // The put back is seen stored. The command of the new definition was not seen to end, and may still store that one over it.
            if (back.ok && res.unknown) {
              throw new OutcomeUnknown(`${res.message}\nThe server was put back as it was, but the command that was to store the new definition may still do it, so what stays stored is not known. A copy of its old entry is in ${kept.file}.`);
            }
            if (back.ok) {
              await kept.done();
              throw claudeFailed(`${res.message}\nThe server was put back as it was. If it used a sign-in, sign in again.${clientIdOf(old) ? `\n${lostClientSecret(name)}` : ""}`);
            }
            const copy = `A copy of its old entry is in ${kept.file}. Agetor tries to put it back when it starts again`;
            if (res.unknown || back.unknown) {
              throw new OutcomeUnknown(`${res.message}\nThe server could not be put back either: ${back.message}\nWhat is stored for it now is not known. ${copy}, if it is still missing.\n`);
            }
            throw claudeFailed(`${res.message}\nThe server could not be put back either, so it is removed: ${back.message}\n${copy}.`);
          } finally {
            kept.left();
          }
        });
      } catch (err) {
        if (!(err instanceof OutcomeUnknown)) throw err;
        unknown = err;
      }
      replaced = to !== "project";
    };
    const { copy } = await whileChanging(name, async () => {
      const done = await onAccount(context, own, to, name, { cwd, repo }, serverPrediction(to, repo, [[name, nextOf]]), make);
      if (!changed) return done;
      // The old entry took its sign-in along: one that is open would end in nothing. The new one is what the user wrote, so no
      // sign-in to the old one, in whichever task it was started, switches it off. A repository's new one is not approved yet.
      cancelSignIn(scope, name);
      if (to !== "project") for (const [key, flow] of open) if (flow.name === name && flow.session.harnessId === context.harnessId) endFlow(key, flow);
      endGuards(context.harnessId, name);
      return done;
    });
    if (!changed) return { ok: true, waiting: 0, held: false };
    // A changed project server needs its approval before it can start; the others run their old definition until reconnected (F9).
    // A backup's own entry is that account's alone: the stack's other accounts do not have it.
    const result = await told(scope, context.harnessId, { kind: "config", ...(own ? { own: true as const } : {}), ...(replaced ? { reconnect: [name] } : {}) });
    if (unknown !== null) throw unknown;
    return { ...result, ...copyPart(copy, note) };
  }

  async function remove(scope: ExtScope, name: string, from: ExtConfigScope, own = false): Promise<ExtChangeResult> {
    checkName(name);
    checkScope(from);
    // It would be read as an option.
    if (name.startsWith("-")) throw invalid(`"${name}" can be removed only in a terminal.`);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, from, context);
    const repo = await repoOf(from, cwd, scope);
    if (repo === null) throw repositoryUnknown(name, "Not removed");
    // With nothing stored for this repository, the row the user removes may be a copy whose repository could not be told, made in
    // another folder. Its command counts then as well.
    const which = async (): Promise<WhichEdits> => ({
      repoUnknown: from === "local" && (await harnessOf(writerFor(context, own)).then((harness) => readStored({ harness, scope: from, cwd, repo }, name)).catch(() => undefined)) === null,
    });
    const settled = await settleEarlier(context, own, from, cwd, repo, name, await which());
    let still: string[] = [];
    let unknown: OutcomeUnknown | null = null;
    let onlyCopies = false;
    const take = async (account: string): Promise<void> => {
      const at: Place = { harness: await harnessOf(account), scope: from, cwd, repo };
      // Removed on purpose, however the command ends: an old entry an earlier edit left behind must not come back at the next start.
      const key = keyFor(at, name);
      const dropCopies = (o: WhichEdits = {}): number => {
        try {
          return dropServerEdits(deps.dataDir, key, o);
        } catch (err) {
          throw unreadEdits(err, name, "Not removed");
        }
      };
      await refuseWhileRunning(key, settled, "Not removed");
      const old = await readStored(at, name);
      if (old === null || old === undefined) {
        // Only an edit's copy is left of it, which the list shows: that is what goes, also one whose repository is not known. Not
        // while a command of it may still run: the file is the only trace of that one.
        await refuseWhileRunning(key, settled, "Not removed", { repoUnknown: true });
        if (dropCopies({ repoUnknown: true }) > 0) {
          onlyCopies = true;
          return;
        }
        throw notStored(name, from, at.harness);
      }
      try {
        // Dropped before the command: a start while it runs, or after this core ended in it, must not put the old entry back either.
        await traced(key, "Not removed", (watch) => removeEntry(at, name, secretsOf(old), watch), dropCopies);
      } catch (err) {
        if (!(err instanceof OutcomeUnknown)) throw err;
        unknown = err;
      }
      still = await storedElsewhere(scope, context, at.harness, from, [name]);
    };
    const { copy } = await whileChanging(name, async () => {
      const done = await onAccount(context, own, from, name, { cwd, repo }, serverPrediction(from, repo, [[name, () => undefined]]), take);
      if (!onlyCopies) cancelSignIn(scope, name);
      return done;
    });
    if (onlyCopies) return { ok: true, waiting: 0, held: false };
    // A reload takes away a name nothing defines any more (F11), and keeps running the removed copy of one that is defined elsewhere.
    const result = await told(scope, context.harnessId, { kind: "config", ...(own ? { own: true as const } : {}), ...(still.length > 0 ? { reconnect: still } : {}) });
    if (unknown !== null) throw unknown;
    return { ...result, ...copyPart(copy) };
  }

  async function addConnector(scope: ExtScope, request: ConnectorAddRequest): Promise<ExtChangeResult> {
    const name = checkName(request.name);
    if (!isValidMcpServerName(name)) throw invalid("A connector's name can only contain letters, digits, hyphens and underscores.");
    const url = typeof request.url === "string" ? request.url.trim() : "";
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw invalid("Give the connector's http or https address.");
    // The address is an argument of the command, which every program on this computer can read.
    if (redactUrl(url) !== url) {
      throw invalid("This address holds a user name, a password or a value after the ? or # sign, which other programs could read here. Add the connector on claude.ai instead.");
    }
    const context = await deps.context(scope);
    // On the asked account, never a stack's first one: a connector belongs to the claude.ai sign-in.
    const harness = await harnessOf(context.harnessId);
    const res: { ok: boolean; message: string; unknown?: true } = await cli.run(harness, { args: ["mcp", "add", "--web", name, url] }).catch((err: unknown) => {
      if (err instanceof ExtError) return { ok: false, message: err.message };
      throw err;
    });
    if (!res.ok && !res.unknown) throw new ExtError("ext-claude-failed", res.message || "Claude Code could not add the connector.", { link: CLAUDE_CONNECTORS_URL });
    const result = await told(scope, harness.id, { kind: "config" });
    deps.census.scheduleRefresh(harness.id);
    if (!res.ok) throw new OutcomeUnknown(res.message, { link: CLAUDE_CONNECTORS_URL });
    return result;
  }

  /* ── On, off, reconnect ───────────────────────────────────────────────── */

  /** The pipeline's own server serves its step and later ones: Claude would file switching it off for the whole repository. */
  async function refusePipelineServer(scope: ExtScope, session: ExtSession, name: string): Promise<void> {
    if (name !== PIPELINE_MCP_SERVER_NAME || !(await taskOf(scope))?.pipelineParentId) return;
    const [caps, rows] = await Promise.all([session.call<CapabilitiesResult>("capabilities"), statusOf(session)]);
    const row = rows.find((r) => r.name === name);
    if (row && sourceOf(row, caps, true) === "pipeline") throw invalid("These are the pipeline step's own tools. They can't be changed here.");
  }

  /**
   * Before anything that starts the current definition. It also renews the session's hold: while an older one still names an
   * approved server, Claude cannot start it (E5).
   */
  async function checkMayStart(session: ExtSession, name: string, refusal: string): Promise<void> {
    if (await approvals.mayEnable(session, name)) return;
    throw new ExtError("ext-changed", `${refusal}: the definition of "${name}" in this repository's .mcp.json is not approved, or Agetor could not tell whether it is.`);
  }

  /** One switch in one session. Throws when it was not made. */
  async function switchIn(session: ExtSession, name: string, enabled: boolean): Promise<void> {
    if (enabled) await checkMayStart(session, name, "Not switched on");
    try {
      await session.call("toggle", { name, enabled });
    } catch (err) {
      // Claude stores the switch, then connects, and answers with an error when the server needs a sign-in or does not come up.
      if (!hasCode(err, "ext-claude-failed", "ext-not-confirmed")) throw err;
      const row = await lookAt(session, name);
      if (!row || (row.status === "disabled") === enabled) throw await withoutSecrets(err, session, name);
    }
  }

  /**
   * Whether the stack's first account has nothing of this name to switch, as for a connector of the backup's own claude.ai sign-in.
   * Only with every sign of it: a switch wrongly left out there is undone by the next copy, and nobody is told.
   */
  async function absentOn(first: Harness, there: ExtSession, name: string, repoKey: string): Promise<boolean> {
    // Started with no servers at all: its list says nothing.
    if ((await there.call<CapabilitiesResult>("capabilities")).launch.strict) return false;
    for (let waited = 0; ; waited += SETTLE_LOOK_MS) {
      if ((await statusOf(there)).some((r) => r.name === name)) return false;
      if (waited >= SETTLE_MS) break;
      await new Promise<void>((resolve) => void timers.set(resolve, SETTLE_LOOK_MS));
    }
    const json = await accountJson(first);
    if (!isObject(json)) return false;
    const project = member(member(json, "projects"), repoKey);
    return ![project.disabledMcpServers, project.enabledMcpServers].some((list) => Array.isArray(list) && list.includes(name));
  }

  /** The key Claude files a switch under: the repository's main checkout, else the folder's real path. Null when git could not say which. */
  async function switchKeyOf(scope: ExtScope, session: ExtSession): Promise<string | null> {
    if (session.repoKey !== null) return session.repoKey;
    if (session.repoUnknown === true) {
      const repo = await repoOf("local", session.cwd, scope);
      if (repo !== session.cwd) return repo ?? null;
    }
    return (await resolveFolder(session.cwd)) ?? session.cwd;
  }

  async function toggle(scope: ExtScope, name: string, enabled: boolean): Promise<ExtChangeResult> {
    checkName(name);
    if (typeof enabled !== "boolean") throw invalid("Say whether the server is on or off.");
    if (!("task" in scope)) throw invalid("Servers are switched on and off for one repository. Open this from a task.");
    const context = await deps.context(scope);
    if (context.project === "not-started") throw invalid("Start the task once first: the switch is stored for its repository, and it has no folder of it yet.");
    const session = await sessions.get(scope);
    if (session.cwd === extProbeCwd()) throw new ExtError("ext-not-trusted", "Trust this task's folder first: the switch is stored for its repository.");
    // Off in a terminal, it must be possible to switch it on again here.
    if (!enabled) await refusePipelineServer(scope, session, name);
    const harness = await harnessOf(session.harnessId);
    const repoKey = await switchKeyOf(scope, session);
    // Only the switch on a stack's first account, made for a backup's, is looked up and taken over by that key.
    if (repoKey === null && context.stack && context.stack.writeAccount !== harness.id) {
      throw new ExtError("ext-changed", `Not switched ${enabled ? "on" : "off"}: git could not say which repository this folder belongs to, so where the stack's first account keeps the switch is not known. Nothing was changed; try again.`);
    }
    const predicted = switchPrediction(repoKey, name, enabled);
    // The switch is made in the session before the account write, and the copy that follows may be refused.
    await deps.accountWrite.check(harness.id, predicted);
    await switchIn(session, name, enabled);
    if (!enabled) cancelSignIn(scope, name);
    else endGuards(harness.id, name);

    // A stack's first account is switched through a session of its own, started before its lock is taken: starting one waits for
    // the edits a start puts back, which take that lock (`claudeExtRecoverAtBoot`). The stack's order may change before the lock is
    // had: then it is let go again, and a session for the account that is first now is started. The switch above is made once.
    const children = new Map<string, { s: ExtSession } | { e: unknown }>();
    const startOn = async (id: string): Promise<void> => {
      if (id !== harness.id && !children.has(id)) children.set(id, await deps.childOnAccount(id, session).then((s) => ({ s }), (e: unknown) => ({ e })));
    };
    if (context.stack) await startOn(context.stack.writeAccount);

    let note: string | undefined;
    let claim = null as string | null;
    let copy: CopyOutcome | null = null;
    /** The first account found under its lock, with no session of it started yet. */
    let moved = null as string | null;
    const notCopied = new Error("the switch stayed on the backup account");
    for (let tries = 1; ; tries += 1) {
      moved = null;
      await deps.accountWrite.withCopy(harness.id, async ({ writeAccount }) => {
        // Claude stored it on the session's own account, which is the one the mirror copies from.
        if (writeAccount === harness.id) return;
        const first = await harnessOf(writeAccount);
        try {
          const there = children.get(writeAccount);
          if (there === undefined) {
            moved = writeAccount;
            throw new ExtError("ext-changed", "The order of the stack kept changing.");
          }
          if ("e" in there) throw there.e;
          // It was no backup's switch when it was asked for, or git would have had to say this.
          if (repoKey === null) throw new ExtError("ext-changed", "Git could not say which repository this folder belongs to.");
          // The mirror leaves an entry alone that only the backup has.
          if (await absentOn(first, there.s, name, repoKey)) return;
          await switchIn(there.s, name, enabled);
        } catch (err) {
          note = `"${name}" is ${enabled ? "on" : "off"} on ${harness.label} only. It could not be switched on ${first.label}, the stack's first account, `
            + `so the next copy to ${harness.label} may switch it back: ${err instanceof ExtError ? err.message : "Claude Code did not answer."}`;
          // A copy made now could undo the switch the user just made.
          throw notCopied;
        }
        claim = repoKey;
      }, predicted).then((done) => void (copy = done), (err: unknown) => {
        if (err !== notCopied) throw err;
      });
      if (moved === null || tries === ORDER_TRIES) break;
      note = undefined;
      await startOn(moved);
    }
    // Only now, with the first account's lock let go: waiting for the backup's lock while holding it can block both accounts for
    // good, when the stack's order changes and a change on the other account waits the other way round. The copy that ran in
    // between found the two entries equal and left the backup's alone, so the claim takes it over just the same.
    if (claim !== null) {
      await deps.claimServerSwitch(harness.id, claim, name, enabled).catch((err: unknown) => {
        warn("a server switch on a backup account was not taken over for the stack", err);
        note = `"${name}" is ${enabled ? "on" : "off"} on both accounts, but a later switch on the first account may not reach ${harness.label}.`;
      });
    }
    const result = await told(scope, harness.id, { kind: "toggle", name, enabled, key: session.repoKey ?? (session.repoUnknown === true ? repoKey : null) ?? session.cwd }, session);
    return { ...result, ...copyPart(copy, note) };
  }

  /** `guardedReconnect`, and the server's status right after. A server that did not come up is an answer, not an error. */
  async function reconnectIn(session: ExtSession, name: string): Promise<ServerStatusResponse> {
    let failure: ExtError | null = null;
    try {
      await approvals.guardedReconnect(session, name);
    } catch (err) {
      if (!hasCode(err, "ext-claude-failed")) throw err;
      failure = await withoutSecrets(err, session, name);
    }
    const row = await lookAt(session, name);
    if (row === undefined && !failure) return { ok: true, status: null };
    if (row?.status === "disabled") throw new ExtError("ext-server-off", `"${name}" is switched off. Switch it on first.`);
    // Connected although the reconnect failed: that is the old copy, still running.
    if (failure && (!row || row.status === "connected")) throw failure;
    if (!row) throw new ExtError("not-found", `This session has no server "${name}".`);
    const error = row.status === "failed" ? (row.error ?? failure?.message) : undefined;
    return { ok: true, status: row.status, ...(error ? { error } : {}) };
  }

  async function reconnect(scope: ExtScope, name: string): Promise<ServerStatusResponse> {
    checkName(name);
    const session = await sessions.get(scope);
    await refusePipelineServer(scope, session, name);
    const answer = await reconnectIn(session, name);
    endGuards(session.harnessId, name);
    return answer;
  }

  /* ── Sign-in ──────────────────────────────────────────────────────────── */

  /** Open sign-ins by scope and server. In memory only: they end with Claude's own callback, which a restart cannot find again. */
  const open = new Map<string, OpenSignIn>();
  /** Addresses pasted so far: two of one server at once each keep the session. */
  let callbacks = 0;
  const flowKey = (scope: ExtScope, name: string): string => JSON.stringify(["task" in scope ? { task: scope.task } : { harness: scope.harness }, name]);

  /** Keeps the session for this server's sign-in until then; 0 lets go of it. One owner per scope and server: two scopes may sign in to one name. */
  const hold = (key: string, flow: OpenSignIn, until: number): void => sessions.holdOpen(flow.session, until, `server:${key}`);

  /** Servers the user is editing or removing here right now, by name: what is stored meanwhile (nothing, or half of it) judges no sign-in. */
  const changing = new Map<string, number>();
  /** A look at an open sign-in that read the files before this decides nothing. */
  const outdateLooks = (name: string): void => {
    for (const flow of open.values()) if (flow.name === name) flow.epoch += 1;
  };
  async function whileChanging<T>(name: string, work: () => Promise<T>): Promise<T> {
    changing.set(name, (changing.get(name) ?? 0) + 1);
    try {
      return await work();
    } finally {
      outdateLooks(name);
      const left = changing.get(name)! - 1;
      if (left === 0) changing.delete(name);
      else changing.set(name, left);
    }
  }

  function endFlow(key: string, flow: OpenSignIn): boolean {
    if (open.get(key) !== flow) return false;
    open.delete(key);
    timers.clear(flow.expiry);
    timers.clear(flow.look);
    hold(key, flow, 0);
    return true;
  }

  /** The server connected: nobody else tells the account's other sessions. Once per sign-in. */
  async function signedIn(key: string, flow: OpenSignIn): Promise<void> {
    if (!endFlow(key, flow)) return;
    try {
      await deps.afterChange(flow.session.harnessId, { kind: "auth", name: flow.name }, flow.session);
    } catch (err) {
      warn("other sessions could not be told of a sign-in", err);
    }
  }

  /**
   * The stored entry of a user's own server as the session's account has it now: `entry` undefined when there is none, "unknown"
   * when the account's file cannot be read: a file that cannot be read is not taken for one with no servers, for a look decides on it.
   */
  async function storedEntryOf(session: ExtSession, scope: "user" | "local", name: string): Promise<{ entry: unknown } | "unknown"> {
    const harness = await deps.getHarness(session.harnessId);
    if (!harness) return "unknown";
    const json = await readAccountJson(path.join(claudeJsonDirFor(harness), ".claude.json")).catch(() => undefined);
    if (!isObject(json)) return "unknown";
    const neutral = session.cwd === extProbeCwd();
    const real = neutral ? session.cwd : ((await resolveFolder(session.cwd)) ?? session.cwd);
    const at = definitionsIn(json, session, real)[scope];
    return { entry: Object.hasOwn(at, name) ? at[name] : undefined };
  }

  /** `again`: when git is asked again. */
  const noRepository = (name: string, again: string): ExtError =>
    new ExtError("ext-changed", `Not signed in: git could not say which repository this folder belongs to, so which "${name}" would start is not known. ${again}`);

  /** What a sign-in starts from, read as a launch would: the nearest approved `.mcp.json` entry, or the stored entry. */
  async function basisOf(session: ExtSession, name: string): Promise<SignInBasis> {
    const [caps, rows] = await Promise.all([session.call<CapabilitiesResult>("capabilities"), statusOf(session)]);
    const row = rows.find((r) => r.name === name);
    if (!row) return null;
    const source = sourceOf(row, caps, false);
    if (source === "user" || source === "local") {
      const stored = await storedEntryOf(session, source, name);
      if (stored === "unknown") throw new ExtError("ext-changed", `Not signed in: the account's .claude.json could not be read, so which "${name}" would start is not known.`);
      if (stored.entry !== undefined) return { kind: "stored", scope: source, definition: JSON.stringify(stored.entry) };
      // Filed under a repository git has not named for this session: the entry is there, and every later look could not judge it.
      // The session asks git again only a minute after it last did (`RepoKey`).
      if (source === "local" && session.repoUnknown === true) throw noRepository(name, "Try again in a minute.");
      return null;
    }
    // A copy connected live keeps the definition it was given; only one Claude loaded from the file can start another.
    if (source !== "project" || caps.dynamic.some((d) => d.name === name)) return null;
    const chain = await approvals.chainFor(session.cwd, await harnessOf(session.harnessId), { taskId: session.taskId });
    if (chain === "unknown") throw new ExtError("ext-changed", `Not signed in: this repository's .mcp.json could not be read, so which "${name}" would start is not known.`);
    const entries = chain.filter((e) => e.name === name);
    const entry = entries[0];
    if (!entry) return null;
    // Compared with every later look (`projectEntriesOf`): without a key, none of them could tell anything, to the end of the sign-in.
    const { fileKey } = entry;
    if (fileKey === null || entries.some((e) => e.fileKey === null)) throw noRepository(name, "Try again.");
    return { kind: "project", fingerprint: entry.fingerprint, folder: entry.folder, fileKey };
  }

  /**
   * The `.mcp.json` entries of a repository's server as a launch would judge them now, or "unknown" when that cannot be told: a
   * file that cannot be read, or an entry whose repository a git lookup could not give (`fileKey` null) or gave otherwise than at
   * the start. Here, unlike the launch hold, which fails closed, a lookup that failed proves no change.
   */
  async function projectEntriesOf(flow: OpenSignIn & { basis: { kind: "project" } }): Promise<ClassifiedEntry[] | "unknown"> {
    const chain = await approvals.chainFor(flow.session.cwd, await harnessOf(flow.session.harnessId), { taskId: flow.session.taskId });
    if (chain === "unknown") return "unknown";
    const entries = chain.filter((e) => e.name === flow.name);
    const { folder, fileKey } = flow.basis;
    if (entries.some((e) => e.fileKey === null || (e.folder === folder && e.fileKey !== fileKey))) return "unknown";
    return entries;
  }

  /**
   * Whether what the sign-in would start now is still what it was started for, as a launch would judge it. A repository's server
   * has changed only when a definition of it that may start is not approved: a new one the user approved since is theirs.
   */
  const stillSame = async (flow: OpenSignIn): Promise<Judged> => {
    const judged = await judge(flow);
    return changing.has(flow.name) ? "unknown" : judged;
  };
  async function judge(flow: OpenSignIn): Promise<Judged> {
    const { basis, session, name } = flow;
    if (basis === null) return "same";
    if (basis.kind === "stored") {
      const stored = await storedEntryOf(session, basis.scope, name);
      if (stored === "unknown") return "unknown";
      if (stored.entry === undefined) return { changed: "its stored entry was removed while it was open" };
      return sameDefinition(stored.entry, JSON.parse(basis.definition)) ? "same" : { changed: "its stored entry changed while it was open" };
    }
    const entries = await projectEntriesOf({ ...flow, basis });
    if (entries === "unknown") return "unknown";
    if (entries.every((e) => e.state === "approved")) return "same";
    return entries[0]!.fingerprint === basis.fingerprint
      ? { changed: "its definition in this repository's .mcp.json is not approved any more" }
      : { changed: "its definition in this repository's .mcp.json changed while it was open, and the new one is not approved" };
  }

  /** Why a sign-in was stopped, by scope and server, until the next one starts. */
  const stopped = new Map<string, string>();

  /**
   * The definition changed while the sign-in was open: Claude's own callback may start the new one, which nobody approved or
   * saw (which one it starts is not measured). The sign-in ends here, and a server that runs is switched off at once, once a
   * last look right before the switch still finds the change. Between two looks (`SIGN_IN_LOOK_MS`) the new definition can still
   * start, and Claude itself may still finish the sign-in it opened, which is why the server is looked at until the sign-in would
   * have expired.
   */
  async function stopSignIn(key: string, flow: OpenSignIn, what: string): Promise<void> {
    if (!endFlow(key, flow)) return;
    // Guarded from here on, so what the user decides while the server is looked at (`endGuards`, a new sign-in) is heard: the
    // definition is theirs then. It also counts as open work (`signInOpen`) to the end.
    guarded.set(key, flow);
    const ours = (): boolean => guarded.get(key) === flow;
    const why = `The sign-in to "${flow.name}" was stopped: ${what}. Start it again if the new definition is the one you want.`;
    stopped.set(key, why);
    const off = await takeOff(flow, async () => typeof (await stillSame(flow).catch((): Judged => "unknown")) === "object" && ours());
    if (off) {
      if (ours()) guarded.delete(key);
      // A sign-in started since has its own words, or none.
      if (stopped.get(key) === why) stopped.set(key, `${why} It had already started, so it was switched off.`);
    } else if (ours()) guard(key, flow);
    deps.notices.changed(flow.session.harnessId, flow.session.taskId);
  }

  /**
   * Whether what would run under the name now is still nothing the user accepted: a project server with a definition that may
   * start and is not approved, or a user's own server with no entry stored. A definition approved, or stored, since then is
   * theirs to run. What cannot be read is "unknown", which decides nothing.
   */
  const stillUnaccepted = async (flow: OpenSignIn): Promise<Accepted> => {
    const seen = await accepts(flow);
    return changing.has(flow.name) ? "unknown" : seen;
  };
  async function accepts(flow: OpenSignIn): Promise<Accepted> {
    const { basis, session, name } = flow;
    if (basis === null) return "accepted";
    if (basis.kind === "stored") {
      const stored = await storedEntryOf(session, basis.scope, name);
      return stored === "unknown" ? "unknown" : stored.entry === undefined ? "unaccepted" : "accepted";
    }
    const entries = await projectEntriesOf({ ...flow, basis });
    if (entries === "unknown") return "unknown";
    return entries.every((e) => e.state === "approved") ? "accepted" : "unaccepted";
  }

  /**
   * Switches the server off in the session when it runs. True when it was switched off. `still`: asked once the server was seen
   * running, right before the switch, which is stored: false leaves it on.
   */
  async function takeOff(flow: OpenSignIn, still: () => Promise<boolean>): Promise<boolean> {
    const row = await lookAt(flow.session, flow.name);
    if (!row || (row.status !== "connected" && row.status !== "pending")) return false;
    if (!(await still())) return false;
    try {
      await flow.session.call("toggle", { name: flow.name, enabled: false });
      return true;
    } catch (err) {
      warn("a server whose definition changed during its sign-in was not switched off", err);
      return false;
    }
  }

  /** Stopped sign-ins still looked at, by scope and server: each one ends at its expiry, or when the user acts on the server. */
  const guarded = new Map<string, OpenSignIn>();

  /** The user approved, edited, switched on or reconnected the server: what runs now is their choice, and no guard switches it off. */
  function endGuards(harnessId: string, name: string): void {
    for (const [key, flow] of guarded) if (flow.name === name && flow.session.harnessId === harnessId) guarded.delete(key);
  }

  /**
   * After a stopped sign-in: Claude may still finish it, until it would have expired. Only a definition that is still not approved
   * (or no longer stored) is switched off: the user may have approved the new one by then. A look that cannot tell looks again.
   */
  function guard(key: string, flow: OpenSignIn): void {
    if (now() >= flow.expiresAt || open.has(key)) {
      if (guarded.get(key) === flow) guarded.delete(key);
      return;
    }
    guarded.set(key, flow);
    timers.set(() => {
      void (async () => {
        if (guarded.get(key) !== flow) return;
        // Expired by now: Claude can no longer finish it.
        if (open.has(key) || now() >= flow.expiresAt) {
          guarded.delete(key);
          return;
        }
        const end = (): void => void (guarded.get(key) === flow && guarded.delete(key));
        try {
          const verdict = await stillUnaccepted(flow);
          if (verdict === "accepted") return end();
          if (verdict === "unaccepted") {
            // The user may approve or store it while the server is looked at: asked again then, as the last thing before the switch.
            let accepted = false;
            const stillGuarded = async (): Promise<boolean> => {
              if (guarded.get(key) !== flow) return false;
              const seen = await stillUnaccepted(flow).catch((): Accepted => "unknown");
              accepted = seen === "accepted";
              return seen === "unaccepted" && guarded.get(key) === flow;
            };
            if (guarded.get(key) === flow && await takeOff(flow, stillGuarded)) {
              end();
              stopped.set(key, `${stopped.get(key) ?? ""} It started later all the same, so it was switched off.`.trim());
              deps.notices.changed(flow.session.harnessId, flow.session.taskId);
              return;
            }
            if (accepted) return end();
          }
        } catch {
          // Not read this time: the next look reads again.
        }
        // The user acted on the server meanwhile (`endGuards`): what runs now is theirs, and nothing looks at it again.
        if (guarded.get(key) === flow) guard(key, flow);
      })();
    }, SIGN_IN_LOOK_MS);
  }

  /**
   * One look at an open sign-in: judged first, so a server that connected with a definition nobody approved is not taken as
   * signed in. A look that cannot judge, or that read the files before a decision on the server, decides nothing.
   */
  async function settle(key: string, flow: OpenSignIn, connected: boolean): Promise<void> {
    if (flow.judging) return;
    flow.judging = true;
    try {
      const epoch = flow.epoch;
      const same = await stillSame(flow).catch((): Judged => "unknown");
      if (open.get(key) !== flow || flow.epoch !== epoch || same === "unknown") return;
      if (same !== "same") await stopSignIn(key, flow, same.changed);
      else if (connected) await signedIn(key, flow);
    } finally {
      flow.judging = false;
    }
  }

  /** Looks at an open sign-in until it ends, one look at a time: the manager may be closed when the user finishes. */
  function watch(key: string, flow: OpenSignIn): void {
    flow.look = timers.set(() => {
      void (async () => {
        try {
          const rows = await statusOf(flow.session);
          if (open.get(key) === flow) await settle(key, flow, rows.some((r) => r.name === flow.name && r.status === "connected"));
        } catch (err) {
          // The session is over, or its task has gone, and the sign-in with it. Any other failure is looked at again.
          if (hasCode(err, "ext-no-session", "not-found") && !(err instanceof ConnectionDownError)) endFlow(key, flow);
        }
        if (open.get(key) === flow) watch(key, flow);
      })();
    }, SIGN_IN_LOOK_MS);
  }

  /** An error of a sign-in request, for the user. `secrets`: what of the request must not come back in it. */
  async function signInError(err: unknown, session: ExtSession, name: string, secrets: string[] = []): Promise<unknown> {
    if (hasCode(err, "ext-cli-too-old", "ext-signin-unsupported")) {
      return new ExtError("ext-signin-unsupported", "This version of Claude Code can sign in to a server only in a terminal.", { terminal: true });
    }
    if (!hasCode(err, "ext-claude-failed")) return err;
    if ((await lookAt(session, name))?.status === "disabled") return new ExtError("ext-server-off", `"${name}" is switched off. Switch it on first.`);
    return withoutSecrets(err, session, name, secrets);
  }

  async function startSignIn(scope: ExtScope, name: string): Promise<SignInStartResponse> {
    checkName(name);
    const session = await sessions.get(scope);
    await refusePipelineServer(scope, session, name);
    const key = flowKey(scope, name);
    let answer: AuthStartResult;
    let basis: SignInBasis;
    try {
      await checkMayStart(session, name, "Not signed in");
      basis = await basisOf(session, name);
      // What would start is what the user signs in to now: a stopped sign-in to an earlier one switches nothing off any more.
      guarded.delete(key);
      answer = await session.call<AuthStartResult>("auth-start", { name });
    } catch (err) {
      throw await signInError(err, session, name);
    }
    stopped.delete(key);
    guarded.delete(key);
    const before = open.get(key);
    if (before) endFlow(key, before);
    // The address is the server's word, and the app opens it.
    if (answer.authUrl !== undefined && !(/^https?:\/\//i.test(answer.authUrl) && URL.canParse(answer.authUrl))) {
      throw claudeFailed("The server gave a sign-in address that is not a web address, so it is not opened.");
    }
    if (!answer.requiresUserAction) {
      // The account is signed in already, perhaps from another session; this one finds out when it reconnects (F12).
      const row = await lookAt(session, name);
      if (row && row.status !== "connected") await reconnectIn(session, name);
      return { ...answer, expiresAt: now() };
    }
    const flow: OpenSignIn = { session, name, expiresAt: now() + MCP_SIGN_IN_MS, basis, epoch: 0 };
    open.set(key, flow);
    flow.expiry = timers.set(() => endFlow(key, flow), MCP_SIGN_IN_MS);
    hold(key, flow, flow.expiresAt);
    // A connector is signed in on claude.ai, which tells no session: there the user says when it is done.
    if (answer.callbackExpected) watch(key, flow);
    return { ...answer, expiresAt: flow.expiresAt };
  }

  async function submitCallback(scope: ExtScope, name: string, url: string): Promise<ServerStatusResponse> {
    checkName(name);
    const address = typeof url === "string" ? url.trim() : "";
    if (address.length > CALLBACK_URL_MAX_CHARS || !/^https?:\/\//i.test(address) || !URL.canParse(address)) {
      throw invalid("Paste the whole address the browser ended on. It starts with http.");
    }
    const key = flowKey(scope, name);
    const flow = open.get(key);
    if (flow) {
      // As every look at it: Claude would finish the sign-in with the definition the files give now.
      const same = await stillSame(flow).catch((): Judged => "unknown");
      if (same === "unknown") throw new ExtError("ext-changed", `Not signed in: Agetor could not tell whether the definition of "${name}" is still the one this sign-in was started for. Try again.`);
      if (same !== "same") {
        await stopSignIn(key, flow, same.changed);
        throw new ExtError("ext-changed", `Not signed in: ${same.changed}. Start the sign-in again if the new definition is the one you want.`);
      }
    } else if (guarded.has(key)) {
      throw new ExtError("ext-changed", stopped.get(key) ?? `The sign-in to "${name}" was stopped. Start it again.`);
    }
    const session = flow?.session ?? (await sessions.get(scope));
    // The flow may end before this is done, and nothing else may keep an idle session: it would end in the middle of the reconnect.
    const keeper = `server:${name}:callback-${(callbacks += 1)}` as const;
    sessions.holdOpen(session, now() + MCP_SIGN_IN_MS, keeper);
    try {
      try {
        await session.call("auth-callback", { name, url: address });
      } catch (err) {
        throw await signInError(err, session, name, [address, ...new URL(address).searchParams.values()]);
      }
      // Claude has the sign-in now, whatever the reconnect says, so the account's other sessions are told either way.
      if (flow) endFlow(key, flow);
      let answer: ServerStatusResponse | null = null;
      let refused: unknown;
      try {
        answer = await reconnectIn(session, name);
      } catch (err) {
        refused = err;
      }
      await told(scope, session.harnessId, { kind: "auth", name }, session);
      if (answer === null) throw refused;
      return answer;
    } finally {
      sessions.holdOpen(session, 0, keeper);
    }
  }

  function cancelSignIn(scope: ExtScope, name: string): void {
    const key = flowKey(scope, name);
    const flow = open.get(key);
    if (flow) endFlow(key, flow);
  }

  async function signOut(scope: ExtScope, name: string): Promise<ExtChangeResult> {
    checkName(name);
    const session = await sessions.get(scope);
    await refusePipelineServer(scope, session, name);
    cancelSignIn(scope, name);
    try {
      await session.call("auth-clear", { name });
    } catch (err) {
      throw await signInError(err, session, name);
    }
    return told(scope, session.harnessId, { kind: "auth", name }, session);
  }

  /* ── Approving a repository's server ──────────────────────────────────── */

  async function decide(scope: ExtScope, name: string, request: ProjectServerDecisionRequest, verdict: "approve" | "reject") {
    checkName(name);
    if (!("task" in scope)) throw invalid("Open this from a task: an account has no repository.");
    if (typeof request.folder !== "string" || request.folder === "" || typeof request.fingerprint !== "string" || request.fingerprint === "") {
      throw invalid("Send the folder and the fingerprint the server was shown with.");
    }
    // A look at an open sign-in that read the files before the decision is stored, or while it is, decides nothing: its sign-in
    // stays open, and the next look judges the definition by the decision.
    const decided = (): void => outdateLooks(name);
    decided();
    try {
      await approvals[verdict](scope, { name, folder: request.folder, fingerprint: request.fingerprint });
    } finally {
      decided();
    }
    const session = await sessions.get(scope).catch(() => undefined);
    const harnessId = session?.harnessId ?? (await deps.context(scope)).harnessId;
    if (verdict === "approve") endGuards(harnessId, name);
    return { session, result: await told(scope, harnessId, { kind: "approval" }, session) };
  }

  /** The row of a server that is still connecting, once it is not, or after `SETTLE_MS`. */
  async function settledRow(session: ExtSession, find: (rows: McpStatusRow[]) => McpStatusRow | undefined): Promise<McpStatusRow | undefined> {
    for (let waited = 0; ; waited += SETTLE_LOOK_MS) {
      const row = find(await statusOf(session));
      if (row?.status !== "pending" || waited >= SETTLE_MS) return row;
      await new Promise<void>((resolve) => void timers.set(resolve, SETTLE_LOOK_MS));
    }
  }

  async function approve(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse> {
    const { session, result } = await decide(scope, name, request, "approve");
    if (!session) return { ...result, connects: "restart" };
    try {
      const [caps, rows, chain] = await Promise.all([
        session.call<CapabilitiesResult>("capabilities"),
        statusOf(session),
        harnessOf(session.harnessId).then((h) => approvals.chainFor(session.cwd, h, { taskId: session.taskId })),
      ]);
      const ofProject = (all: McpStatusRow[]): McpStatusRow | undefined =>
        all.find((r) => r.name === name && (r.scope === "project" || caps.dynamic.some((d) => d.name === name)));
      const entries = chain === "unknown" ? [] : chain.filter((e) => e.name === name);
      const live = entries.length === 1 && connectsLive(entries, entries[0]!);
      const connects = ofProject(rows)?.status === "connected" && session.kind === "live" && !sessions.turnOpen(session) ? "now" : connectsWhen({
        // The user asked for it here, so its cost is accepted (§3.7, reconcileSession step 4).
        context: { turnOpen: sessions.turnOpen(session), hasConversation: false },
        session,
        launch: caps.launch,
        live,
      });
      if (connects !== "now") return { ...result, connects };
      // It was started with the decision. Only `connected` is connected: it may need a sign-in, or still be on its way.
      const row = await settledRow(session, ofProject);
      const status: McpConnectionStatus | null = row?.status ?? null;
      return { ...result, connects, status, ...(status === "failed" ? { error: row?.error ?? "The server did not connect." } : {}) };
    } catch {
      // The approval is stored; only what came of it here could not be read. A new session loads it in any case.
      return { ...result, connects: "restart" };
    }
  }

  async function reject(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse> {
    return { ...(await decide(scope, name, request, "reject")).result, connects: null };
  }

  function forgetHarness(harnessId: string): void {
    const of = [...open, ...guarded].filter(([, flow]) => flow.session.harnessId === harnessId);
    for (const [key, flow] of of) {
      endFlow(key, flow);
      // Its next look finds it gone and sets no other.
      if (guarded.get(key) === flow) guarded.delete(key);
      stopped.delete(key);
    }
  }

  return {
    forgetHarness,
    list, add, edit, remove, toggle, reconnect, startSignIn, submitCallback, cancelSignIn, signOut, addConnector, approve, reject,
    // A stopped sign-in's guard counts too: Claude may still finish that sign-in, and the guard switches off what it starts.
    signInOpen: () => open.size > 0 || guarded.size > 0,
  };
}

/** Never the text of an error Claude wrote: it can hold what a definition held. */
function warn(what: string, err: unknown): void {
  console.warn(`[claude-ext] ${what}: ${err instanceof ExtError ? err.code : err instanceof Error ? err.name : "unknown error"}`);
}
