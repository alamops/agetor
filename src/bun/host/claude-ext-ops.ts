// What the core may ask of a Claude session beside its turns: servers, plugins, skills, rules, hooks, status and sign-in
// (docs/plans/claude-mcp-plugins-parity.md §3.4). This is the only file that calls the SDK's control methods for them
// (invariant 3 of §7.0). Two callers: `claude-sdk` mode for a task's live session, and `claude-ext-session.ts` for the
// child that answers for an account with no task.
//
// Nothing secret leaves here: every status row goes through `redactMcpStatus`, and every error message is scrubbed of the
// values the request or a server connected live carried.
//
// The SDK is imported for its types only, so this module costs nothing to load.

import type { McpServerConfig, Query } from "@anthropic-ai/claude-agent-sdk";
import {
  mcpSecretValues,
  redactHookConfig,
  redactMcpStatus,
  redactUrl,
  scrubSecrets,
  type AuthStartResult,
  type CapabilitiesResult,
  type ClaudeAccountInfo,
  type ClaudeExtOp,
  type ClaudeExtOpArgs,
  type ClaudeExtOpResult,
  type HooksOpResult,
  type LaunchHoldReason,
  type McpServerDefinition,
  type McpStatusRow,
  type ReloadPluginsResult,
  type RulesOpResult,
  type SkillsOpResult,
  type StatusSection,
} from "../../shared/claude-ext.ts";
import { ExtOpError } from "./mode.ts";
import { errText } from "./pipe-mode.ts";

/** Control methods `sdk.mjs` has and `sdk.d.ts` leaves out (fact F15). What they answer is read without trusting its shape. */
interface UntypedControls {
  mcpAuthenticate(name: string): Promise<unknown>;
  mcpSubmitOAuthCallbackUrl(name: string, url: string): Promise<unknown>;
  mcpClearAuth(name: string): Promise<unknown>;
  getSkillsDialog(): Promise<unknown>;
  listPermissionRules(): Promise<unknown>;
  getHooksListing(): Promise<unknown>;
  getStatus(): Promise<unknown>;
  claudeAuthenticate(loginWithClaudeAi: boolean): Promise<unknown>;
  claudeOAuthCallback(code: string, state: string): Promise<unknown>;
  claudeOAuthWaitForCompletion(): Promise<unknown>;
}

type Controls = UntypedControls &
  Pick<
    Query,
    | "mcpServerStatus"
    | "toggleMcpServer"
    | "reconnectMcpServer"
    | "setMcpServers"
    | "applyFlagSettings"
    | "reloadPlugins"
    | "reloadSkills"
    | "accountInfo"
  >;

/** A server connected live, as it was approved. */
interface DynamicServer {
  definition: McpServerDefinition;
  fingerprint: string;
}

/** What one session was launched with and what ops changed since. It lives as long as the session's process, so a core that restarted asks for it (`capabilities`). */
export interface ClaudeExtState {
  claudeVersion: string | null;
  readonly launch: CapabilitiesResult["launch"];
  readonly held: Set<string>;
  hold: string[] | null;
  /** Each `setMcpServers` call replaces the set of the one before (F6), so the whole set is kept here. */
  readonly dynamic: Map<string, DynamicServer>;
  /** The end of the queue of ops that change the session. */
  changes: Promise<unknown>;
}

export function createClaudeExtState(launch: {
  claudeVersion: string | null;
  settings: { disabledMcpjsonServers?: readonly string[]; deniedMcpServers?: readonly { serverName: string }[] };
  extraArgs: Record<string, string | null>;
  reason?: LaunchHoldReason;
}): ClaudeExtState {
  const held = [...(launch.settings.disabledMcpjsonServers ?? [])];
  return {
    claudeVersion: launch.claudeVersion,
    launch: {
      disabledMcpjsonServers: held,
      deniedMcpServers: (launch.settings.deniedMcpServers ?? []).map((s) => ({ serverName: s.serverName })),
      strict: "strict-mcp-config" in launch.extraArgs,
      ...(launch.reason ? { reason: launch.reason } : {}),
    },
    held: new Set(held),
    hold: null,
    dynamic: new Map(),
    changes: Promise.resolve(),
  };
}

// -- reading arguments and answers ------------------------------------------------------------------------------

type Rec = Record<string, unknown>;

const rec = (v: unknown): Rec => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");

function text(args: unknown, key: string): string {
  const v = rec(args)[key];
  if (typeof v !== "string" || v === "") throw new ExtOpError("invalid", `\`${key}\` must be a text that is not empty`);
  return v;
}

function flag(args: unknown, key: string): boolean {
  const v = rec(args)[key];
  if (typeof v !== "boolean") throw new ExtOpError("invalid", `\`${key}\` must be true or false`);
  return v;
}

function names(args: unknown, key: string): string[] {
  const v = rec(args)[key];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ExtOpError("invalid", `\`${key}\` must be a list of names`);
  return [...(v as string[])];
}

function definitionOf(args: unknown): McpServerDefinition {
  const v = rec(rec(args).definition);
  if (typeof v.command !== "string" && typeof v.url !== "string") throw new ExtOpError("invalid", "`definition` must have a command or a url");
  return v as McpServerDefinition;
}

/** An answer without the part the op is for: the caller is told so instead of getting an empty list it would believe. */
function part(answer: unknown, key: string, ok: (v: unknown) => boolean): Rec {
  const r = rec(answer);
  if (!ok(r[key])) throw new ExtOpError("failed", `Claude answered without \`${key}\``);
  return r;
}

/** The secret values a request brought, which Claude may repeat in an error. */
function secretsOfRequest(op: ClaudeExtOp, args: unknown): string[] {
  const a = rec(args);
  if (op === "dynamic-add") return mcpSecretValues(a.definition);
  if (op === "auth-callback" && typeof a.url === "string") return [a.url, ...mcpSecretValues({ url: a.url })];
  if (op === "login-code") return strings([a.code, a.state]);
  return [];
}

const secretsOfDynamic = (state: ClaudeExtState): string[] => [...state.dynamic.values()].flatMap((s) => mcpSecretValues(s.definition));

/** Claude leaves `env` out of a stdio server's row, so an error that repeats one of its values is scrubbed with the definition this process holds. */
function statusRows(rows: unknown, state: ClaudeExtState): McpStatusRow[] {
  const secrets = secretsOfDynamic(state);
  return list(rows).map((r) => {
    const row = redactMcpStatus(r);
    return row.error === undefined ? row : { ...row, error: scrubSecrets(row.error, secrets) };
  });
}

// -- servers connected live (F6) --------------------------------------------------------------------------------

/**
 * Change the set of live servers and give Claude the whole of it. A call Claude refuses changes nothing there, so the set goes
 * back to what it was: one entry that cannot be sent must not fail every later call.
 */
async function applyDynamic(q: Controls, state: ClaudeExtState, name: string, next: DynamicServer | null): Promise<Rec> {
  const before = state.dynamic.get(name);
  if (next) state.dynamic.set(name, next);
  else state.dynamic.delete(name);
  try {
    return rec(await q.setMcpServers(Object.fromEntries([...state.dynamic].map(([n, s]) => [n, s.definition as McpServerConfig]))));
  } catch (e) {
    if (before) state.dynamic.set(name, before);
    else state.dynamic.delete(name);
    throw e;
  }
}

async function addDynamic(q: Controls, args: unknown, state: ClaudeExtState): Promise<{ connected: boolean; error?: string }> {
  const name = text(args, "name");
  const definition = definitionOf(args);
  const answer = await applyDynamic(q, state, name, { definition, fingerprint: text(args, "fingerprint") });
  const errors = rec(answer.errors);
  if (Object.hasOwn(errors, name)) return { connected: false, error: scrubSecrets(String(errors[name]), secretsOfDynamic(state)) };
  // No error is not yet "connected": a server that needs a sign-in or is switched off has none, nor has one that failed at
  // an earlier call and was not tried again.
  let rows: McpStatusRow[];
  try {
    rows = statusRows(await q.mcpServerStatus(), state);
  } catch {
    return { connected: true };
  }
  const row = rows.find((r) => r.name === name);
  return { connected: row?.status === "connected", ...(row?.error ? { error: row.error } : {}) };
}

// -- the op table -------------------------------------------------------------------------------------------------

interface OpDef<O extends ClaudeExtOp> {
  /** Every SDK method it needs; one that is missing makes the op `unsupported`. */
  methods: readonly (keyof Controls)[];
  /** It changes the session, so it waits for the changes asked before it. */
  change?: true;
  run(q: Controls, args: unknown, state: ClaudeExtState): Promise<ClaudeExtOpResult<O>>;
}

const OPS: { readonly [O in ClaudeExtOp]: OpDef<O> } = {
  capabilities: {
    methods: [],
    run: async (q, _args, state) => ({
      ops: Object.fromEntries(Object.entries(OPS).map(([op, def]) => [op, hasMethods(q, def.methods)])) as CapabilitiesResult["ops"],
      claudeVersion: state.claudeVersion,
      launch: structuredClone(state.launch),
      dynamic: [...state.dynamic].map(([name, s]) => ({ name, fingerprint: s.fingerprint })),
      held: [...state.held],
      hold: state.hold === null ? null : [...state.hold],
    }),
  },
  status: {
    methods: ["mcpServerStatus"],
    run: async (q, _args, state) => statusRows(await q.mcpServerStatus(), state),
  },
  toggle: {
    methods: ["toggleMcpServer"],
    change: true,
    run: async (q, args) => {
      await q.toggleMcpServer(text(args, "name"), flag(args, "enabled"));
      return null;
    },
  },
  reconnect: {
    methods: ["reconnectMcpServer"],
    change: true,
    run: async (q, args) => {
      await q.reconnectMcpServer(text(args, "name"));
      return null;
    },
  },
  "auth-start": {
    methods: ["mcpAuthenticate"],
    run: async (q, args) => {
      const r = rec(await q.mcpAuthenticate(text(args, "name")));
      const url = typeof r.authUrl === "string" && r.authUrl !== "" ? r.authUrl : undefined;
      const out: AuthStartResult = {
        callbackExpected: r.callbackExpected === true,
        requiresUserAction: typeof r.requiresUserAction === "boolean" ? r.requiresUserAction : url !== undefined,
      };
      if (url !== undefined) out.authUrl = url;
      return out;
    },
  },
  // A callback, a sign-out and a reload of skills change what the session runs, so they wait for the change before them like every
  // other change. None of them waits on a sign-in: `auth-start` is not a change and answers with the address at once, and the
  // sign-in it opens ends inside Claude, not in a queued op.
  "auth-callback": {
    methods: ["mcpSubmitOAuthCallbackUrl"],
    change: true,
    run: async (q, args) => {
      await q.mcpSubmitOAuthCallbackUrl(text(args, "name"), text(args, "url"));
      return null;
    },
  },
  "auth-clear": {
    methods: ["mcpClearAuth"],
    change: true,
    run: async (q, args) => {
      await q.mcpClearAuth(text(args, "name"));
      return null;
    },
  },
  "dynamic-add": { methods: ["setMcpServers"], change: true, run: addDynamic },
  "dynamic-remove": {
    methods: ["setMcpServers"],
    change: true,
    run: async (q, args, state) => {
      const name = text(args, "name");
      if (state.dynamic.has(name)) await applyDynamic(q, state, name, null);
      return null;
    },
  },
  hold: {
    methods: ["applyFlagSettings"],
    change: true,
    run: async (q, args, state) => {
      const held = names(args, "disabledMcpjsonServers");
      await q.applyFlagSettings({ disabledMcpjsonServers: held });
      // Only now: a list Claude refused holds nothing back.
      state.hold = held;
      for (const name of held) state.held.add(name);
      return null;
    },
  },
  "reload-plugins": {
    methods: ["reloadPlugins"],
    change: true,
    run: async (q, args, state) => {
      // `refuseIfBusy` is for a request that may arrive after a turn started: Claude then reloads nothing and answers busy, which
      // the caller asks again when the session is idle. Absent means as before.
      const options: { holdOnCacheImpact: boolean; refuseIfBusy?: boolean } = { holdOnCacheImpact: flag(args, "holdOnCacheImpact") };
      if (rec(args).refuseIfBusy !== undefined) options.refuseIfBusy = flag(args, "refuseIfBusy");
      const r = rec(await q.reloadPlugins(options));
      const impact = rec(r.cache_impact);
      const out: ReloadPluginsResult = {
        held: r.held === true,
        errorCount: typeof r.error_count === "number" ? r.error_count : 0,
        servers: statusRows(r.mcpServers, state),
      };
      if (out.held) {
        out.cacheImpact = {
          serversAdded: strings(impact.mcp_servers_added),
          serversRemoved: strings(impact.mcp_servers_removed),
          lspToolChange: typeof impact.lsp_tool_change === "string" ? impact.lsp_tool_change : null,
        };
      }
      return out;
    },
  },
  "reload-skills": {
    methods: ["reloadSkills"],
    change: true,
    run: async (q) => ({ count: list(rec(await q.reloadSkills()).skills).length }),
  },
  skills: {
    methods: ["getSkillsDialog"],
    run: async (q) => {
      const r = part(await q.getSkillsDialog(), "skills", Array.isArray);
      return { skills: r.skills as SkillsOpResult["skills"] };
    },
  },
  rules: {
    methods: ["listPermissionRules"],
    run: async (q) => {
      const r = part(await q.listPermissionRules(), "state", (v) => Array.isArray(rec(v).rules));
      return { state: r.state as RulesOpResult["state"] };
    },
  },
  hooks: {
    methods: ["getHooksListing"],
    run: async (q) => {
      const r = part(await q.getHooksListing(), "hooks", Array.isArray);
      return {
        events: list(r.events) as HooksOpResult["events"],
        hooks: (r.hooks as HooksOpResult["hooks"]).map(hookRow),
        eventCatalog: list(r.eventCatalog) as HooksOpResult["eventCatalog"],
        ...(r.policy ? { policy: rec(r.policy) as HooksOpResult["policy"] } : {}),
      };
    },
  },
  info: {
    methods: ["getStatus", "accountInfo"],
    run: async (q) => {
      const [status, account] = await Promise.all([q.getStatus(), q.accountInfo()]);
      const { sections } = part(status, "sections", Array.isArray);
      return { sections: (sections as unknown[]).map(statusSection), account: accountOf(account) };
    },
  },
  "login-start": {
    methods: ["claudeAuthenticate"],
    run: async (q) => {
      const r = rec(await q.claudeAuthenticate(true));
      if (typeof r.manualUrl !== "string" || typeof r.automaticUrl !== "string") throw new ExtOpError("failed", "Claude gave no sign-in address");
      return { manualUrl: r.manualUrl, automaticUrl: r.automaticUrl };
    },
  },
  "login-code": {
    methods: ["claudeOAuthCallback"],
    run: async (q, args) => {
      await q.claudeOAuthCallback(text(args, "code"), text(args, "state"));
      return null;
    },
  },
  "login-wait": {
    methods: ["claudeOAuthWaitForCompletion"],
    run: async (q) => {
      await q.claudeOAuthWaitForCompletion();
      return { done: true };
    },
  },
};

/** A hook with its header values and its address's secrets masked; the command stays as written. */
function hookRow(h: HooksOpResult["hooks"][number]): HooksOpResult["hooks"][number] {
  const address = (v: string): string => (h.type === "http" && /^https?:\/\//i.test(v) ? redactUrl(v) : v);
  return {
    ...h,
    displayText: address(h.displayText),
    commandText: address(h.commandText),
    ...(h.editable ? { editable: { ...h.editable, config: redactHookConfig(rec(h.editable.config)) } } : {}),
  };
}

function statusSection(v: unknown): StatusSection {
  const s = rec(v);
  return {
    title: String(s.title ?? ""),
    // A line may show a proxy or gateway address with its password.
    rows: list(s.rows).map((r) => ({ label: String(rec(r).label ?? ""), value: scrubSecrets(String(rec(r).value ?? ""), []) })),
  };
}

const ACCOUNT_FIELDS = ["email", "organization", "subscriptionType", "tokenSource", "apiKeySource", "apiProvider"] as const satisfies readonly (keyof ClaudeAccountInfo)[];

function accountOf(v: unknown): ClaudeAccountInfo {
  const a = rec(v);
  return Object.fromEntries(ACCOUNT_FIELDS.flatMap((k) => (typeof a[k] === "string" ? [[k, a[k]]] : [])));
}

// -- running one --------------------------------------------------------------------------------------------------

const hasMethods = (q: Controls, methods: readonly (keyof Controls)[]): boolean => methods.every((m) => typeof q[m] === "function");

/** What the SDK says when `claude` has gone or never came: the request was not refused, there is nobody to ask. */
const SESSION_GONE_RE =
  /^(?:Query closed|Operation aborted|ProcessTransport is not ready|Cannot write to |Failed to write to process|Failed to spawn Claude Code|Claude Code (?:process|executable|native binary) )/;

function asExtOpError(e: unknown, secrets: () => string[]): ExtOpError {
  if (e instanceof ExtOpError) return e;
  const raw = errText(e);
  const message = scrubSecrets(raw, secrets());
  if (raw.startsWith("Unsupported control request subtype")) return new ExtOpError("unsupported", message);
  if (e instanceof Error && "errorCode" in e && e.errorCode === "reload_plugins_busy") return new ExtOpError("busy", message);
  if (SESSION_GONE_RE.test(raw)) return new ExtOpError("no-session", message);
  return new ExtOpError("failed", message);
}

/**
 * Do one op of the table on a session. Ops that change the session run one at a time, in the order they were asked; the others
 * run at once. There is no clock here: a connect takes as long as the user's own MCP timeout lets it, and the core stops
 * waiting by itself. Throws `ExtOpError` and nothing else.
 */
export async function runClaudeExtOp<O extends ClaudeExtOp>(
  q: Query,
  op: O,
  args: ClaudeExtOpArgs<O> | unknown,
  state: ClaudeExtState,
): Promise<ClaudeExtOpResult<O>> {
  const def = OPS[op] as OpDef<O>;
  const controls = q as unknown as Controls;
  if (!hasMethods(controls, def.methods)) throw new ExtOpError("unsupported", `this version of the Agent SDK has no request for "${op}"`);
  try {
    if (!def.change) return await def.run(controls, args, state);
    const mine = state.changes.then(() => def.run(controls, args, state));
    state.changes = mine.catch(() => {});
    return await mine;
  } catch (e) {
    throw asExtOpError(e, () => [...secretsOfRequest(op, args), ...secretsOfDynamic(state)]);
  }
}
