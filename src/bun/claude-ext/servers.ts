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
  type StrictReason,
} from "../../shared/claude-ext.ts";
import { isValidMcpServerName, parseClaudeMcpAddLine, parseMcpJsonPaste } from "../../shared/claude-ext-parse.ts";
import { PIPELINE_MCP_SERVER_NAME } from "../../shared/pipeline.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { discoveryFs } from "../discovery-fs.ts";
import { extProbeCwd } from "../discovery/probe-cwd.ts";
import { claudeJsonDirFor } from "../harness-config-root.ts";
import { taskDirRealpath } from "../task-dir-fs.ts";
import { connectsLive } from "./approvals.ts";
import { cliFolderFor } from "./claude-cli.ts";
import {
  ConnectionDownError,
  ExtError,
  type AccountWrite,
  type AfterChange,
  type Approvals,
  type Census,
  type ClaimServerSwitch,
  type ClassifiedEntry,
  type ClaudeCli,
  type CliFolders,
  type ConfigRead,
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
  sessions: Pick<ExtSessions, "get" | "turnOpen" | "hasConversation" | "holdOpen">;
  /** A `manager` child of another account in the folder of `acting`, for a switch made on a stack's backup (§3.11). */
  childOnAccount(harnessId: string, acting: ExtSession): Promise<ExtSession>;
  approvals: Pick<Approvals, "chainFor" | "approve" | "reject" | "guardedReconnect" | "mayEnable">;
  census: Pick<Census, "stored" | "scheduleRefresh">;
  notices: Pick<Notices, "noteStatus">;
  config: Pick<ConfigRead, "readStoredServer">;
  cli: ClaudeCli & Pick<CliFolders, "during">;
  accountWrite: AccountWrite;
  afterChange: AfterChange;
  claimServerSwitch: ClaimServerSwitch;
  getTask(id: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  isTrusted(task: Task): Promise<boolean>;
  /**
   * Who is asked and what is offered there; `project` and `scopes` decide here too. It starts no session, and throws `ExtError`
   * for a scope that is not a Claude one.
   */
  context(scope: ExtScope): Promise<ExtContext>;
  /** Tests only, like the three below. */
  resolveFolder?: typeof taskDirRealpath;
  readAccountJson?: (file: string) => Promise<unknown>;
  now?: () => number;
  timers?: { set(fn: () => void, ms: number): unknown; clear(timer: unknown): void };
}

export interface Servers {
  list(scope: ExtScope): Promise<ServersResponse>;
  add(scope: ExtScope, request: ServerAddRequest): Promise<ServerAddResponse>;
  edit(scope: ExtScope, name: string, request: ServerEditRequest): Promise<ExtChangeResult>;
  remove(scope: ExtScope, name: string, from: ExtConfigScope): Promise<ExtChangeResult>;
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
}

interface OpenSignIn {
  session: ExtSession;
  name: string;
  expiresAt: number;
  expiry?: unknown;
  look?: unknown;
}

/* ── Small helpers ──────────────────────────────────────────────────────── */

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** An own member that is an object, else `{}`. */
const member = (o: unknown, key: string): Json => {
  const v = isObject(o) && Object.hasOwn(o, key) ? o[key] : undefined;
  return isObject(v) ? v : {};
};
const invalid = (message: string): ExtError => new ExtError("invalid", message);
const claudeFailed = (message: string): ExtError => new ExtError("ext-claude-failed", message || "Claude Code could not make the change.");
const hasCode = (err: unknown, ...codes: ExtError["code"][]): err is ExtError => err instanceof ExtError && codes.includes(err.code);

/** Claude says "http" where the file leaves the type out, and "stdio" for a command. */
const sameDefinition = (a: unknown, b: unknown): boolean => {
  const typed = (v: unknown): unknown => (isObject(v) ? { type: typeof v.url === "string" ? "http" : "stdio", ...v } : v);
  return canonicalMcpDefinition(typed(a)) === canonicalMcpDefinition(typed(b));
};

const sameSession = (a: ExtSession, b: ExtSession): boolean =>
  a.kind === b.kind && a.harnessId === b.harnessId && a.taskId === b.taskId && a.cwd === b.cwd;

const isRemote = (config: unknown): boolean => isObject(config) && typeof config.url === "string" && config.type !== "ws" && config.type !== "claudeai-proxy";
/** It signs in with a header the user typed, so there is no sign-in of Claude's to take back. */
const hasOwnCredential = (config: unknown): boolean => Object.keys(member(config, "headers")).some((k) => k.toLowerCase() === "authorization");

const clientIdOf = (config: unknown): unknown => member(config, "oauth").clientId;

/** `claude mcp remove` takes a server's sign-in and its OAuth client secret along, and says neither. Which of them it had cannot be read. */
const lostClientSecret = (name: string): string =>
  `If "${name}" used a client secret, type it again: Claude Code removed it with the old entry, and Agetor cannot see whether there was one.`;

/** What an edit that was stored leaves for the user to do. */
function lostByEdit(name: string, old: unknown, next: McpServerDefinition, clientSecret: string | undefined): string | undefined {
  const signsIn = (d: unknown): boolean => isRemote(d) && !hasOwnCredential(d);
  const lines = [
    ...(signsIn(old) && signsIn(next) ? [`If "${name}" used a sign-in, sign in to it again: Claude Code removed it with the old entry.`] : []),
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
      return pipelineStep && row.name === PIPELINE_MCP_SERVER_NAME ? "pipeline" : "dynamic";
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
  stored: { user: Json; local: Json };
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

  const out: ServerRow[] = [];
  const shownEntries = new Set<ClassifiedEntry>();

  for (const r of rows) {
    const source = sourceOf(r, caps, input.pipelineStep);
    const running: ServerRow = {
      name: r.name,
      source,
      sourceLabel: source === "plugin" ? pluginOf(r.name) : source === "project" ? SCOPE_LABELS.project : SOURCE_LABELS[source],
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
      running.displayName = "Pipeline step tools";
      // Switched off in a terminal: the one thing to do here is to take that back.
      if (r.status === "disabled" && canToggle) running.actions.push("enable");
      continue;
    }
    const actions = running.actions;
    let mayStart = true;

    if (source === "user" || source === "local") {
      const definition = Object.hasOwn(stored[source], r.name) ? stored[source][r.name] : undefined;
      running.scope = source;
      if (definition !== undefined) {
        // The stored entry, not the running one: an edit begins from it, and a status row leaves `env` out.
        running.config = redactMcpConfig(definition);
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
    // Claude's own callback connects the server when the sign-in is done, and that starts the current definition.
    if (r.status === "needs-auth" && mayStart) actions.push("sign-in");
    if (r.status === "connected" && isRemote(r.config) && !hasOwnCredential(r.config)) actions.push("sign-out");
  }

  const reported = new Set(rows.map((r) => r.name));
  for (const [name, entries] of byName) {
    const runs = entries.some((e) => shownEntries.has(e));
    for (const [i, e] of entries.entries()) {
      if (shownEntries.has(e)) continue;
      // Two files define it and both are approved: one row says when it starts.
      if (e.state === "approved" && (runs || entries.slice(0, i).some((x) => x.state === "approved"))) continue;
      const info = infoOf(e);
      if (e.state === "approved") info.connects = connectsWhen({ context, session, strict: caps.launch.strict, live: info.liveConnect });
      out.push({
        name,
        source: "project",
        sourceLabel: e.folder,
        scope: e.folder === realCwd ? "project" : null,
        status: HELD_STATUS[e.state],
        config: redactMcpConfig(e.entry),
        toolCount: null,
        project: info,
        // A held server offers the decision and nothing else.
        actions: [...(e.state === "approved" ? fileActions(e) : []), ...decisions(e)],
      });
    }
  }

  const denied = new Set(caps.launch.deniedMcpServers.map((d) => d.serverName));
  for (const h of census?.hidden ?? []) {
    // Hidden is what this session was started without; a stored entry alone may belong to another repository or be newer.
    if (!denied.has(h.connector) || reported.has(h.connector)) continue;
    out.push({
      name: h.connector, source: "claudeai", sourceLabel: SOURCE_LABELS.claudeai, scope: null, status: "hidden", config: null, toolCount: null,
      hidden: { plugin: h.plugin, server: h.server, picked: h.picked }, actions: [],
    });
  }
  const free = (census?.connectors ?? []).filter((c) => !census!.hidden.some((h) => h.connector === c));
  for (const u of census?.unidentified ?? []) {
    if (reported.has(u.server)) continue;
    out.push({
      name: u.server, source: "plugin", sourceLabel: u.plugin, scope: null, status: "unidentified", config: null, toolCount: null,
      candidates: free, actions: free.length > 0 ? ["pick-connector"] : [],
    });
  }
  return out;
}

/** When an approved server that does not run yet starts, by the rules of `Approvals.reconcileSession`. */
function connectsWhen(a: { context: Pick<ExtContext, "turnOpen" | "hasConversation">; session: ExtSession; strict: boolean; live: boolean }): ApprovedConnects {
  // A child is not the task's session; that one starts with everything approved by then.
  if (a.session.kind === "child" || a.strict || !a.live) return "restart";
  if (a.context.turnOpen) return "turn-end";
  return a.context.hasConversation ? "apply" : "now";
}

const strictReason = (launch: CapabilitiesResult["launch"]): StrictReason | null =>
  // No reason: the user's own AGETOR_CLAUDE_ARGS asked for it, and there is nothing to explain.
  launch.strict && launch.reason !== undefined && launch.reason !== "switched-off" ? launch.reason : null;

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
      if (sameSession(flow.session, session) && rows.some((r) => r.name === flow.name && r.status === "connected")) void signedIn(key, flow);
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
      neutral ? [] : harnessOf(session.harnessId).then((h) => approvals.chainFor(session.cwd, h, o)).catch(() => []),
    ]);
    return (name) => {
      const own = [user, local].flatMap((at) => (Object.hasOwn(at, name) ? [at[name]] : []));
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
    const json = await accountJson(harness);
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
    const [chain, census, stored] = await Promise.all([
      inFolder ? approvals.chainFor(session.cwd, harness) : null,
      deps.census.stored(harness.id),
      storedDefinitions(context.stack?.writeAccount ?? harness.id, session, realCwd),
    ]);
    const answered: ExtContext = {
      ...context,
      answeredBy: session.kind,
      turnOpen: sessions.turnOpen(session),
      hasConversation: sessions.hasConversation(session),
      claudeVersion: caps.claudeVersion ?? context.claudeVersion,
    };
    return {
      context: answered,
      servers: buildRows({ context: answered, session, caps, rows, chain, census, stored, realCwd, pipelineStep: !!task?.pipelineParentId }),
      strict: strictReason(caps.launch),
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
  }

  /** A command that could not be run at all is an answer like a failed one: an edit has an entry to put back. */
  async function claude(at: Place, a: { args: string[]; stdin?: string; env?: Record<string, string>; secrets: string[]; restores?: boolean }): Promise<CliResult> {
    try {
      return await cli.run(at.harness, { ...a, ...(at.cwd === undefined ? {} : { cwd: at.cwd }) });
    } catch (err) {
      if (hasCode(err, "ext-not-trusted")) throw err;
      return { ok: false, exitCode: -1, message: scrubSecrets(err instanceof Error ? err.message : String(err), a.secrets) };
    }
  }

  const readStored = (at: Place, name: string): Promise<unknown> => deps.config.readStoredServer(at.harness, at.scope, name, at.cwd);

  /** The one way a definition is stored: on stdin, and a client secret in the environment. */
  async function store(at: Place, { name, definition }: NewServer, clientSecret: string | undefined, secrets: string[], restores = false): Promise<CliResult> {
    const res = await claude(at, {
      ...(restores ? { restores } : {}),
      args: ["mcp", "add-json", name, "-", "--scope", at.scope, ...(clientSecret === undefined ? [] : ["--client-secret"])],
      stdin: JSON.stringify(definition),
      ...(clientSecret === undefined ? {} : { env: { MCP_CLIENT_SECRET: clientSecret } }),
      secrets,
    });
    // Stopped before it answered: what is stored tells whether it was done.
    if (res.ok || res.exitCode !== -1) return res;
    const there = await readStored(at, name).catch(() => null);
    return there !== null && sameDefinition(there, definition) ? { ...res, ok: true } : res;
  }

  const secretsOf = (...values: unknown[]): string[] => values.flatMap((v) => (typeof v === "string" ? [v] : v === undefined ? [] : mcpSecretValues(v)));

  async function add(scope: ExtScope, request: ServerAddRequest): Promise<ServerAddResponse> {
    const asked = readAddRequest(request);
    if (asked.kind === "connector") return { ...(await addConnector(scope, asked)), added: [asked.name], failed: [] };
    const clientSecret = checkClientSecret(request.clientSecret, asked.servers[0]!.definition);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, asked.scope, context);
    const added: string[] = [];
    const failed: { name: string; error: string }[] = [];
    await deps.accountWrite(context.harnessId, async ({ writeAccount }) => {
      const at: Place = { harness: await harnessOf(writeAccount), scope: asked.scope, cwd };
      for (const server of asked.servers) {
        const res = await store(at, server, clientSecret, secretsOf(server.definition, clientSecret));
        if (res.ok) added.push(server.name);
        else failed.push({ name: server.name, error: res.message });
      }
      // Nothing was stored, so there is nothing to copy to the stack either.
      if (added.length === 0) throw claudeFailed(failed.length === 1 ? failed[0]!.error : failed.map((f) => `${f.name}: ${f.error}`).join("\n"));
    });
    return { ...(await told(scope, context.harnessId, { kind: "config" })), added, failed };
  }

  /** Removes an entry. True as well when Claude did not say so but the entry is gone. */
  async function removeEntry(at: Place, name: string, secrets: string[]): Promise<void> {
    const res = await claude(at, { args: ["mcp", "remove", name, "--scope", at.scope], secrets });
    if (!res.ok && (await readStored(at, name)) !== null) throw claudeFailed(res.message);
  }

  const notStored = (name: string, scope: ExtConfigScope, harness: Harness): ExtError =>
    new ExtError("not-found", `There is no server "${name}" under "${SCOPE_LABELS[scope]}"${scope === "project" ? "" : ` on ${harness.label}`}.`);

  async function edit(scope: ExtScope, name: string, request: ServerEditRequest): Promise<ExtChangeResult> {
    checkName(name);
    const to = checkScope(request.scope);
    // Claude takes no other name back, and by then the old entry would be gone.
    if (!isValidMcpServerName(name)) throw invalid(`"${name}" can't be edited here, because Claude Code accepts no new server with that name.`);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, to, context);
    let changed = true;
    let note: string | undefined;
    await deps.accountWrite(context.harnessId, async ({ writeAccount }) => {
      const at: Place = { harness: await harnessOf(writeAccount), scope: to, cwd };
      const old = await readStored(at, name);
      if (old === null || old === undefined) throw notStored(name, to, at.harness);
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
      await cli.during(cwd, async () => {
        // F31: a name that exists is refused, so the old entry goes first.
        await removeEntry(at, name, secrets);
        const res = await store(at, { name, definition: next }, clientSecret, secrets);
        if (res.ok) {
          note = lostByEdit(name, old, next, clientSecret);
          return;
        }
        const back = await store(at, { name, definition: old as McpServerDefinition }, undefined, secrets, true);
        throw claudeFailed(back.ok
          ? `${res.message}\nThe server was put back as it was. If it used a sign-in, sign in again.${clientIdOf(old) ? `\n${lostClientSecret(name)}` : ""}`
          : `${res.message}\nThe server could not be put back either, so it is removed: ${back.message}`);
      });
    });
    if (!changed) return { ok: true, waiting: 0, held: false };
    // A changed project server needs its approval before it can start; the others run their old definition until reconnected (F9).
    const result = await told(scope, context.harnessId, to === "project" ? { kind: "config" } : { kind: "config", reconnect: [name] });
    return note === undefined ? result : { ...result, note };
  }

  async function remove(scope: ExtScope, name: string, from: ExtConfigScope): Promise<ExtChangeResult> {
    checkName(name);
    checkScope(from);
    // It would be read as an option.
    if (name.startsWith("-")) throw invalid(`"${name}" can be removed only in a terminal.`);
    const context = await deps.context(scope);
    const cwd = await folderFor(scope, from, context);
    await deps.accountWrite(context.harnessId, async ({ writeAccount }) => {
      const at: Place = { harness: await harnessOf(writeAccount), scope: from, cwd };
      const old = await readStored(at, name);
      if (old === null || old === undefined) throw notStored(name, from, at.harness);
      await removeEntry(at, name, secretsOf(old));
    });
    cancelSignIn(scope, name);
    return told(scope, context.harnessId, { kind: "config" });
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
    const res = await cli.run(harness, { args: ["mcp", "add", "--web", name, url] }).catch((err: unknown) => {
      if (err instanceof ExtError) return { ok: false, message: err.message };
      throw err;
    });
    if (!res.ok) throw new ExtError("ext-claude-failed", res.message || "Claude Code could not add the connector.", { link: CLAUDE_CONNECTORS_URL });
    const result = await told(scope, harness.id, { kind: "config" });
    deps.census.scheduleRefresh(harness.id);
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
    throw new ExtError("ext-changed", `${refusal}: the definition of "${name}" in this repository's .mcp.json is not approved, or the file could not be read.`);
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

  async function toggle(scope: ExtScope, name: string, enabled: boolean): Promise<ExtChangeResult> {
    checkName(name);
    if (typeof enabled !== "boolean") throw invalid("Say whether the server is on or off.");
    if (!("task" in scope)) throw invalid("Servers are switched on and off for one repository. Open this from a task.");
    if ((await deps.context(scope)).project === "not-started") throw invalid("Start the task once first: the switch is stored for its repository, and it has no folder of it yet.");
    const session = await sessions.get(scope);
    if (session.cwd === extProbeCwd()) throw new ExtError("ext-not-trusted", "Trust this task's folder first: the switch is stored for its repository.");
    // Off in a terminal, it must be possible to switch it on again here.
    if (!enabled) await refusePipelineServer(scope, session, name);
    const harness = await harnessOf(session.harnessId);
    await switchIn(session, name, enabled);
    if (!enabled) cancelSignIn(scope, name);

    let note: string | undefined;
    const notCopied = new Error("the switch stayed on the backup account");
    await deps.accountWrite(harness.id, async ({ writeAccount }) => {
      // Claude stored it on the session's own account, which is the one the mirror copies from.
      if (writeAccount === harness.id) return;
      const first = await harnessOf(writeAccount);
      // Outside a repository Claude files the switch under the folder's real path.
      const repoKey = session.repoKey ?? (await resolveFolder(session.cwd)) ?? session.cwd;
      try {
        const there = await deps.childOnAccount(first.id, session);
        // The mirror leaves an entry alone that only the backup has.
        if (await absentOn(first, there, name, repoKey)) return;
        await switchIn(there, name, enabled);
      } catch (err) {
        note = `"${name}" is ${enabled ? "on" : "off"} on ${harness.label} only. It could not be switched on ${first.label}, the stack's first account, `
          + `so the next copy to ${harness.label} may switch it back: ${err instanceof ExtError ? err.message : "Claude Code did not answer."}`;
        // A copy made now could undo the switch the user just made.
        throw notCopied;
      }
      await deps.claimServerSwitch(harness.id, repoKey, name);
    }).catch((err: unknown) => {
      if (err !== notCopied) throw err;
    });
    const result = await told(scope, harness.id, { kind: "toggle", name, enabled, key: session.repoKey ?? session.cwd }, session);
    return note === undefined ? result : { ...result, note };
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
    return reconnectIn(session, name);
  }

  /* ── Sign-in ──────────────────────────────────────────────────────────── */

  /** Open sign-ins by scope and server. In memory only: they end with Claude's own callback, which a restart cannot find again. */
  const open = new Map<string, OpenSignIn>();
  /** Addresses pasted so far: two of one server at once each keep the session. */
  let callbacks = 0;
  const flowKey = (scope: ExtScope, name: string): string => JSON.stringify(["task" in scope ? { task: scope.task } : { harness: scope.harness }, name]);

  /** Keeps the session for this server's sign-in until then; 0 lets go of it. */
  const hold = (flow: OpenSignIn, until: number): void => sessions.holdOpen(flow.session, until, `server:${flow.name}`);

  function endFlow(key: string, flow: OpenSignIn): boolean {
    if (open.get(key) !== flow) return false;
    open.delete(key);
    timers.clear(flow.expiry);
    timers.clear(flow.look);
    hold(flow, 0);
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

  /** Looks at an open sign-in until it ends, one look at a time: the manager may be closed when the user finishes. */
  function watch(key: string, flow: OpenSignIn): void {
    flow.look = timers.set(() => {
      void (async () => {
        try {
          await statusOf(flow.session);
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
    try {
      await checkMayStart(session, name, "Not signed in");
      answer = await session.call<AuthStartResult>("auth-start", { name });
    } catch (err) {
      throw await signInError(err, session, name);
    }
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
    const flow: OpenSignIn = { session, name, expiresAt: now() + MCP_SIGN_IN_MS };
    open.set(key, flow);
    flow.expiry = timers.set(() => endFlow(key, flow), MCP_SIGN_IN_MS);
    hold(flow, flow.expiresAt);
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
    await approvals[verdict](scope, { name, folder: request.folder, fingerprint: request.fingerprint });
    const session = await sessions.get(scope).catch(() => undefined);
    const harnessId = session?.harnessId ?? (await deps.context(scope)).harnessId;
    return { session, result: await told(scope, harnessId, { kind: "approval" }, session) };
  }

  async function approve(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse> {
    const { session, result } = await decide(scope, name, request, "approve");
    if (!session) return { ...result, connects: "restart" };
    try {
      const [caps, rows, chain] = await Promise.all([
        session.call<CapabilitiesResult>("capabilities"),
        statusOf(session),
        harnessOf(session.harnessId).then((h) => approvals.chainFor(session.cwd, h)),
      ]);
      const row = rows.find((r) => r.name === name && (r.scope === "project" || caps.dynamic.some((d) => d.name === name)));
      const entries = chain === "unknown" ? [] : chain.filter((e) => e.name === name);
      const live = entries.length === 1 && connectsLive(entries, entries[0]!);
      const connects = row?.status === "connected" && session.kind === "live" && !sessions.turnOpen(session)
        ? "now"
        : connectsWhen({
            // The user asked for it here, so its cost is accepted (§3.7, reconcileSession step 4).
            context: { turnOpen: sessions.turnOpen(session), hasConversation: false },
            session,
            strict: caps.launch.strict,
            live,
          });
      return { ...result, connects, ...(connects === "now" && row?.status === "failed" ? { error: row.error ?? "The server did not connect." } : {}) };
    } catch {
      // The approval is stored; only what came of it here could not be read. A new session loads it in any case.
      return { ...result, connects: "restart" };
    }
  }

  async function reject(scope: ExtScope, name: string, request: ProjectServerDecisionRequest): Promise<ProjectServerDecisionResponse> {
    return { ...(await decide(scope, name, request, "reject")).result, connects: null };
  }

  return { list, add, edit, remove, toggle, reconnect, startSignIn, submitCallback, cancelSignIn, signOut, addConnector, approve, reject };
}

/** Never the text of an error Claude wrote: it can hold what a definition held. */
function warn(what: string, err: unknown): void {
  console.warn(`[claude-ext] ${what}: ${err instanceof ExtError ? err.code : err instanceof Error ? err.name : "unknown error"}`);
}
