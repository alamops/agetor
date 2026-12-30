import { timingSafeEqual } from "node:crypto";
import { levelAtLeast, levelRank, type RemoteLevel } from "@agetor/remote-protocol/levels";
import { API_TOKEN, CLI_TOKEN } from "./api-config.ts";
import { isDbWorkerError } from "./db-core/errors.ts";
import { withGitHelperAuthority } from "./core-spawn.ts";
import type { DevicePrincipal } from "./remote/types.ts";

/**
 * Who may call which HTTP route, and the walker that enforces it
 * (docs/plans/master-token-agent-read.md §3, decisions D3, D9–D14).
 *
 * Agetor has two credentials (`api-config.ts`):
 *
 *   • the MASTER token (`API_TOKEN`) lives in memory and reaches only the app's
 *     own webview (and e2e/dev through `AGETOR_API_TOKEN`) → caller `"app"`;
 *   • the CLI token (`CLI_TOKEN`) is the one written to `agetor-core.json`,
 *     which any program running as the user — agents included — can read →
 *     caller `"cli"`.
 *
 * `ROUTE_POLICY` classifies EVERY route and method of the `routes:` object in
 * `server.ts`, deny by default: `applyRoutePolicy` throws at startup when a
 * route has no entry, an entry has no route, or the methods of a per-method
 * entry don't match the route's, so a route can't ship unclassified. The
 * route-policy test scans `server.ts` for the same facts, so a gap also fails
 * in CI before it can fail a boot.
 *
 * A third credential, the per-step token (`pipeline-mcp.ts`), is good for one
 * thing: the `callers: "step"` MCP route of the pipeline step it was minted for
 * ({@link PIPELINE_MCP_ROUTE}, the only key that may declare it). The token of a
 * project's orchestrator works the same way (`callers: "lead"`,
 * {@link LEAD_MCP_ROUTE}), and neither opens the other's route. That branch of
 * `wrapHandler` never consults `resolveCaller`: it refuses the master and CLI
 * tokens, and no other route accepts a step token because `resolveCaller` only
 * knows the other two.
 *
 * Out of the table by design (P11): the terminal WebSocket upgrade, which lives
 * in `fetch()` and accepts only a single-use ticket minted by
 * `POST /terminals/:id/ws-ticket` (P7).
 *
 * No route in any scope pairs a device, enables remote access or raises a
 * device's permissions — those are native-only (docs/plans/
 * companion-pairing-requirements.md); `route-policy.test.ts` fails on route
 * names that look like it.
 *
 * Remote levels (docs/specs/remote-readiness-spec.md "Remote router and route
 * policy", docs/architecture/security.md "Remote levels and the device caller"):
 * a route's `remote` field is `"none"` (never reachable from a phone) or a
 * `RemotePolicy` (a level, a step-up, a rate class, the protocol version that
 * opened it). A phone reaches a handler only through `remote/router.ts`, which
 * builds a request, marks it with `markDeviceRequest` (module-private mark,
 * importable only by the router, pinned by a test) and calls the very wrapped
 * handler Bun serves. `wrapHandler` then runs the DEVICE branch: no remote
 * policy, an `app`, `public`, `step` or `lead` route, or a level above the device's → 403; a
 * `pathParams` route → the same path gate the CLI token passes; else the
 * handler runs with `callerOf(req) === "device"`. No header, query string or
 * token ever yields `device` (invariant 7).
 */

/** The identity behind a request, as decided by `wrapHandler`: `app` and `cli`
 *  by `resolveCaller`, `device` by the router's mark, `step` and `lead` by the
 *  token of a pipeline step or of a project's orchestrator. */
export type ApiCaller = "app" | "cli" | "device" | "step" | "lead";

/** The one route a `callers: "step"` policy may sit on; its `:stepTaskId`
 *  segment names the step the presented token must belong to. */
export const PIPELINE_MCP_ROUTE = "/mcp/pipeline/:stepTaskId";
/** The one route a `callers: "lead"` policy may sit on: the tools of a
 *  project's orchestrator (docs/architecture/crew-lead.md). */
export const LEAD_MCP_ROUTE = "/mcp/project/:leadTaskId";

/** The routes an agent's own token opens, and the path segment that names the
 *  task the token must belong to. */
const AGENT_ROUTES = {
  step: { route: PIPELINE_MCP_ROUTE, param: "stepTaskId", verifier: "verifyStepToken" },
  lead: { route: LEAD_MCP_ROUTE, param: "leadTaskId", verifier: "verifyLeadToken" },
} as const;
type AgentCaller = keyof typeof AGENT_ROUTES;
const isAgentCaller = (callers: string): callers is AgentCaller => callers === "step" || callers === "lead";

/** Methods a `Bun.serve` route object can key on. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

/**
 * A request value that names a filesystem path the core would touch in-process
 * (D24). For the CLI caller the walker hands each present string value to
 * `opts.gate` before the handler runs; the app caller is never gated.
 * `mode: "exists"` probes the path itself, `"nearest-ancestor"` the closest
 * existing ancestor (a destination that doesn't exist yet). A value that is an
 * array of strings is gated element by element.
 */
export interface PathParam {
  in: "query" | "body";
  name: string;
  mode: "exists" | "nearest-ancestor";
  /**
   * When set, `name` is an array of objects and this field is the path string
   * inside each entry (issue #291: `repositories[].path`). Without it, `name`
   * itself is the string (or array of strings).
   */
  itemField?: string;
}

/** How hard a remote route is limited (docs/specs/remote-readiness-spec.md "Rate limits"). `stop` is never limited. */
export type RemoteRate = "normal" | "heavy" | "stop";
/** The proof a remote call needs beyond the session: nothing, the unlock window (only while the task runs without asking), or a signed decision. */
export type RemoteStepUp = "none" | "unlock" | "signed";

export interface RemotePolicy {
  /** The lowest device level that may call the route. A class rule (remote/route-classes.ts) may raise it for a call, never lower it. */
  level: RemoteLevel;
  /** The step-up for the route's content, consent and action calls. The router relaxes it only to `none` for a call classified as removal. */
  stepUp: RemoteStepUp;
  rate: RemoteRate;
  /** The protocol version that opened the route to phones. */
  since: 1;
}

export interface RoutePolicy {
  /**
   * `public`: no token needed. `app`: desktop-only — the master token only, the
   * CLI token is refused. `app+cli`: either token. `step`: only the step token
   * of the `:stepTaskId` in the path, and `lead` only the orchestrator's token
   * of its `:leadTaskId`; the master and the CLI token are refused there.
   * (The master is accepted on every other non-public route.)
   */
  callers: "public" | "app" | "app+cli" | "step" | "lead";
  /**
   * Whether a phone may call this route, and at what level: `"none"` (never), or a {@link RemotePolicy}. Only `app+cli`
   * routes may carry one; startup refuses it on an `app` or `public` route.
   */
  remote: "none" | RemotePolicy;
  /**
   * Desktop-only routes whose handler answers 501 first when the core runs
   * headless (no `native`): the CLI token keeps getting that 501 instead of a
   * 403 (D12). Only meaningful with `callers: "app"`.
   */
  headless501?: true;
  /**
   * Accept `?token=<CLI token>` (never the master, D13). Exactly the three SSE
   * GETs that already-installed CLIs open with a query token (P6); the current
   * CLI sends a header. Deprecated — removing it is a later ticket.
   */
  legacyQueryToken?: true;
  /** Path-valued request fields to gate for the CLI caller (D24, P10). */
  pathParams?: readonly PathParam[];
  /**
   * A path-looking field the handler reads that needs no gate, and why (DB
   * only, answered by the disclaimed probe itself, …). Mutually exclusive with
   * `pathParams` for the same field; the test requires one or the other on any
   * `app+cli` handler that reads a path-looking field.
   */
  pathParamsExempt?: string;
  /**
   * The route is registered only under a feature flag, so the "entry without a
   * route" startup check skips it. Today that is the test-only
   * `/test/block-event-loop` (`AGETOR_TEST_BLOCK_ROUTE=1`) and
   * `/test/drop-task-streams` (`AGETOR_TEST_DROP_STREAMS_ROUTE=1`). When the
   * route IS registered it is classified like any other.
   */
  conditional?: true;
}

type PolicyEntry = RoutePolicy | Partial<Record<HttpMethod, RoutePolicy>>;

// ── building blocks ─────────────────────────────────────────────────────────

const PUBLIC: RoutePolicy = { callers: "public", remote: "none" };
/** Desktop-only: master token only. */
const APP: RoutePolicy = { callers: "app", remote: "none" };
/** Either token. */
const CLI: RoutePolicy = { callers: "app+cli", remote: "none" };
/** Either token; the CLI one also accepted as `?token=` for old CLIs (P6). */
const SSE_LEGACY: RoutePolicy = { callers: "app+cli", remote: "none", legacyQueryToken: true };
/** Only the step token of the path's `:stepTaskId`; see {@link PIPELINE_MCP_ROUTE}. */
const STEP: RoutePolicy = { callers: "step", remote: "none" };
/** Only the token of the orchestrator named by `:leadTaskId`; see {@link LEAD_MCP_ROUTE}. */
const LEAD: RoutePolicy = { callers: "lead", remote: "none" };

function app(extra: Pick<RoutePolicy, "headless501" | "conditional">): RoutePolicy {
  return { ...APP, ...extra };
}
function cli(extra: Pick<RoutePolicy, "pathParams" | "pathParamsExempt">): RoutePolicy {
  return { ...CLI, ...extra };
}
/** Either token, and a phone at `level` or above (protocol version 1). */
function remote(level: RemoteLevel, stepUp: RemoteStepUp = "none", rate: RemoteRate = "normal", extra: Partial<RoutePolicy> = {}): RoutePolicy {
  return { ...CLI, ...extra, remote: { level, stepUp, rate, since: 1 } };
}

const QUERY_PATH: readonly PathParam[] = [{ in: "query", name: "path", mode: "exists" }];
const QUERY_DIR: readonly PathParam[] = [{ in: "query", name: "dir", mode: "exists" }];
const QUERY_WORKDIR: readonly PathParam[] = [{ in: "query", name: "workdir", mode: "exists" }];
const BODY_PATH: readonly PathParam[] = [{ in: "body", name: "path", mode: "exists" }];
const BODY_PATHS: readonly PathParam[] = [{ in: "body", name: "paths", mode: "exists" }];
const BODY_DEST: readonly PathParam[] = [{ in: "body", name: "dest", mode: "nearest-ancestor" }];
const BODY_WORKDIR: readonly PathParam[] = [{ in: "body", name: "workdir", mode: "exists" }];
/** Every selected repository path in `POST /tasks` (issue #291). */
const BODY_REPOSITORY_PATHS: readonly PathParam[] = [
  { in: "body", name: "repositories", mode: "exists", itemField: "path" },
];
/** A harness `home` may not exist yet: the stack mirror and session transfer
 *  create it (and write under it) in-process, under its nearest existing
 *  ancestor, so that ancestor is what gets probed. `bin` is executed, never
 *  created, so it is probed itself. */
const BODY_HOME_BIN: readonly PathParam[] = [
  { in: "body", name: "home", mode: "nearest-ancestor" },
  { in: "body", name: "bin", mode: "exists" },
];

/** `/github/*` GETs: `?path=<repo dir>` → `existsSync(dir)` + git in that cwd. */
const GH_QUERY = cli({ pathParams: QUERY_PATH });
/** `/github/*` POSTs: `{ path: <repo dir> }`. */
const GH_BODY = cli({ pathParams: BODY_PATH });

const EXEMPT_DB = "DB only: reads or writes the project row keyed by the path string, touches no file";
const EXEMPT_REFS_RESOLVE =
  "the route's own answer comes from probePaths(paths, callerOf(req)): for the CLI token every stat runs in a disclaimed child; an app caller with previewTwins: true (the user's own drop or paste, sent only by capture-refs) also gets in-process preview twins of the resolved images (docs/architecture/security.md, Preview twins), never the CLI token";
const EXEMPT_CREW = "DB only: a folder is compared with the saved ones as text, touches no file";
const EXEMPT_SESSION_IMPORT =
  "no path in the request: the cwd comes from the transcript and is gated in the handler via the importer's gateCwd option";
const EXEMPT_OPENCODE_SESSION_IMPORT =
  "no path in the request: the cwd comes from the listed OpenCode session and is gated in the handler via the importer's gateCwd option";
/** The entry it names is looked up in the `.mcp.json` files on the task's own path. */
const EXEMPT_EXT_DECISION = "compared with the chain as text, never opened";
const EXEMPT_EXT_MARKETPLACE = "read only by the `claude` child";
const EXEMPT_EXT_FOLDER = "stored as text in a settings file, never opened";

// ── the table ───────────────────────────────────────────────────────────────

/**
 * Keys are the route patterns of `server.ts`'s `routes:` object verbatim.
 * Function-valued routes (handle every method) take one flat policy;
 * routes with per-method handlers list EVERY method — a flat policy on a
 * method-object route, or the reverse, is a startup error, so adding a method
 * to a route can't silently inherit another method's access.
 */
export const ROUTE_POLICY: Record<string, PolicyEntry> = {
  // Unauthenticated liveness probe; reveals nothing (the CLI's creds probe uses it).
  "/health": PUBLIC,

  // Core info, projects and the git-host adapters (`/github/*` serves GitHub, GitLab
  // and Bitbucket). GETs read `?path=<repo dir>`, POSTs `{ path }` → gated for the CLI
  // token because the adapters `existsSync(dir)` it in-process.
  "/defaults": { GET: CLI },
  "/projects": {
    GET: remote("observe"),
    POST: remote("configure", "unlock", "normal", { pathParams: BODY_PATH }),
    DELETE: cli({ pathParamsExempt: EXEMPT_DB }),
  },
  "/projects/clone": { POST: cli({ pathParams: BODY_DEST }) },
  "/projects/clone/:cloneId": { DELETE: CLI },
  // The folders inside one, for a phone that adds a folder: the native picker opens on the computer alone.
  "/projects/browse": { GET: remote("configure", "none", "heavy", { pathParams: QUERY_PATH }) },
  "/projects/pick": { POST: app({ headless501: true }) },
  "/projects/branches": { GET: remote("operate", "none", "heavy", { pathParams: QUERY_PATH }) },
  // Only the webview's Select Projects dialog resolves a selection's git root;
  // no CLI or TUI caller exists, so it stays off the CLI token's surface.
  "/projects/repo-root": { GET: APP },
  "/projects/settings": {
    GET: cli({ pathParamsExempt: EXEMPT_DB }),
    PUT: cli({ pathParamsExempt: EXEMPT_DB }),
  },
  "/projects/fetch": { POST: cli({ pathParams: BODY_PATH }) },
  "/projects/pull": { POST: cli({ pathParams: BODY_PATH }) },
  "/projects/push": { POST: cli({ pathParams: BODY_PATH }) },
  "/github/items": { GET: GH_QUERY },
  "/github/items-aggregate": { POST: cli({ pathParams: BODY_PATHS }) },
  "/github/repo-permissions": { GET: GH_QUERY },
  "/github/pull-diff": { GET: GH_QUERY },
  // Create-all-PRs facts for one repository (identity, default branch, remote
  // branches, stored-base staleness): read-only, path-gated like its siblings.
  "/github/pull-targets": { GET: GH_QUERY },
  "/github/pull-blob": { GET: GH_QUERY },
  "/github/pull-detail": { GET: GH_QUERY },
  "/github/issue-thread": { GET: GH_QUERY },
  "/github/viewer": { GET: GH_QUERY },
  "/github/provider-info": { GET: GH_QUERY },
  "/github/labels": {
    GET: GH_QUERY,
    POST: GH_BODY,
  },
  "/github/label-update": { POST: GH_BODY },
  "/github/label-delete": { POST: GH_BODY },
  "/github/assignees": { GET: GH_QUERY },
  "/github/milestones": {
    GET: GH_QUERY,
    POST: GH_BODY,
  },
  "/github/milestone-update": { POST: GH_BODY },
  "/github/milestone-delete": { POST: GH_BODY },
  "/github/releases": {
    GET: GH_QUERY,
    POST: GH_BODY,
  },
  "/github/release-update": { POST: GH_BODY },
  "/github/release-delete": { POST: GH_BODY },
  "/github/tags": { GET: GH_QUERY },
  "/github/workflow-runs": { GET: GH_QUERY },
  "/github/workflows": { GET: GH_QUERY },
  "/github/workflow-rerun": { POST: GH_BODY },
  "/github/workflow-cancel": { POST: GH_BODY },
  "/github/workflow-dispatch": { POST: GH_BODY },
  "/github/comment-update": { POST: GH_BODY },
  "/github/comment-delete": { POST: GH_BODY },
  "/github/comments": {
    GET: GH_QUERY,
    POST: GH_BODY,
  },
  "/github/pull-line-comment": { POST: GH_BODY },
  "/github/pull-review-comments": { GET: GH_QUERY },
  "/github/pull-reviews": { GET: GH_QUERY },
  "/github/pull-review-threads": { GET: GH_QUERY },
  "/github/review-thread-resolve": { POST: GH_BODY },
  "/github/pull-line-comment-reply": { POST: GH_BODY },
  "/github/pull-checks": { GET: GH_QUERY },
  "/github/commit-status": { GET: GH_QUERY },
  "/github/pull-mergeability": { GET: GH_QUERY },
  "/github/pull-update-branch": { POST: GH_BODY },
  "/github/pull-reopen": { POST: GH_BODY },
  "/github/pull-draft": { POST: GH_BODY },
  "/github/pull-auto-merge": { POST: GH_BODY },
  "/github/pull-commits": { GET: GH_QUERY },
  "/github/pull-linked-issues": { GET: GH_QUERY },
  "/github/pull-defaults": { GET: GH_QUERY },
  "/github/pull-create": { POST: GH_BODY },
  "/github/pull-review": { POST: GH_BODY },
  "/github/pull-merge": { POST: GH_BODY },
  "/github/pull-close": { POST: GH_BODY },
  "/github/issue-create": { POST: GH_BODY },
  "/github/issue-update": { POST: GH_BODY },
  "/github/issue-lock": { POST: GH_BODY },
  "/github/issue-pin": { POST: GH_BODY },
  "/github/issue-pinned": { GET: GH_QUERY },
  "/github/sub-issues": { GET: GH_QUERY },
  "/github/sub-issue-add": { POST: GH_BODY },
  "/github/sub-issue-remove": { POST: GH_BODY },
  "/github/issue-transfer": { POST: GH_BODY },
  "/github/projects": { GET: GH_QUERY },
  "/github/project-items": { GET: GH_QUERY },
  "/github/project-item-add": { POST: GH_BODY },
  "/github/project-item-remove": { POST: GH_BODY },
  "/github/project-item-status": { POST: GH_BODY },
  "/github/discussions": { GET: GH_QUERY },
  "/github/discussion": { GET: GH_QUERY },
  "/github/discussion-create": { POST: GH_BODY },
  "/github/discussion-comment": { POST: GH_BODY },
  "/github/discussion-answer": { POST: GH_BODY },
  "/github/discussion-delete": { POST: GH_BODY },
  "/github/discussion-comment-delete": { POST: GH_BODY },
  "/github/pull-reviewers": { POST: GH_BODY },
  "/github/pull-apply-suggestion": { POST: GH_BODY },
  "/github/reactions": { GET: GH_QUERY },
  "/github/reaction-add": { POST: GH_BODY },
  "/github/reaction-remove": { POST: GH_BODY },
  "/github/notifications": { GET: GH_QUERY },
  "/github/notification-read": { POST: GH_BODY },
  "/github/notifications-read-all": { POST: GH_BODY },
  "/github/thread-subscription": {
    GET: GH_QUERY,
    POST: GH_BODY,
  },
  "/github/thread-unsubscribe": { POST: GH_BODY },
  "/github/tokens": {
    GET: CLI,
    PUT: CLI,
  },
  "/github/tokens/:host": { DELETE: CLI },

  // Preferences, DB maintenance, app chrome and updates. `PUT /preferences/:key` is
  // `app+cli`; the `disclaimSpawnedAgents` = "false" value rule lives in the handler (D4).
  "/preferences": { GET: CLI },
  // A phone sets two of them (route-classes.ts).
  "/preferences/:key": { PUT: remote("configure", "unlock") },
  "/db/stats": { GET: CLI },
  "/db/compact": { POST: CLI },
  "/db/retention/run": { POST: CLI },
  "/test/block-event-loop": { POST: app({ conditional: true }) },
  "/test/drop-task-streams": { POST: app({ conditional: true }) },
  "/info": { GET: CLI },
  "/window/toggle-zoom": { POST: APP },
  "/window/minimize": { POST: APP },
  "/window/close": { POST: APP },
  "/window/focus": { POST: app({ headless501: true }) },
  "/updates/status": { GET: app({ headless501: true }) },
  "/updates/check": { POST: app({ headless501: true }) },
  "/updates/apply": { POST: app({ headless501: true }) },

  // Harnesses, agents, saved prompts, pipelines and bundles.
  "/usage": { GET: CLI },
  "/harnesses": {
    GET: CLI,
    POST: cli({ pathParams: BODY_HOME_BIN }),
  },
  "/harness-discovery": { GET: CLI },
  // What a task can be started with, put together for a phone (launch-options.ts).
  "/launch-options": { GET: remote("observe", "none", "heavy") },
  // Harness account stacks (machine-local; the CLI manages them too). The body
  // names accounts, not paths, so there is no pathParams entry: for the CLI
  // token POST/PATCH probe every member's config root in the handler
  // (`gateStackMemberRoots` in server.ts) before the mirror writes there.
  "/harness-stacks": {
    GET: CLI,
    POST: CLI,
  },
  "/harness-stacks/:id": {
    GET: CLI,
    PATCH: CLI,
    DELETE: CLI,
  },
  // Fix round: swap history, the save-time mirror dry run, cooldown clear,
  // mirror restore and switch-to-next-account. All take ids, never paths; the
  // ones that reach an account's config root (preview, restore, switch) probe
  // those roots for the CLI token in the handler (`gateStackMemberRoots`).
  "/harness-stacks/:id/history": { GET: CLI },
  "/harness-stacks/mirror-preview": { POST: CLI },
  "/harnesses/:id/limit-state": { DELETE: CLI },
  "/harnesses/:id/mirror-restore": { POST: CLI },
  "/tasks/:id/switch-account": { POST: remote("operate"), DELETE: CLI },
  "/harnesses/:id": {
    GET: CLI,
    // A phone turns one on or off, renames it and sets its MCP switch. Its folder, program, variables and sign-in stay on the computer.
    PATCH: remote("configure", "unlock", "normal", { pathParams: BODY_HOME_BIN }),
    DELETE: CLI,
  },
  "/saved-prompts": {
    GET: CLI,
    POST: CLI,
  },
  "/saved-prompts/:id": {
    PATCH: CLI,
    DELETE: CLI,
  },
  "/agent-profiles": {
    GET: remote("observe"),
    POST: remote("configure", "unlock"),
  },
  "/agent-profiles/:id/duplicate": { POST: CLI },
  "/agent-profiles/:id": {
    GET: remote("observe"),
    PATCH: remote("configure", "unlock"),
    DELETE: remote("configure", "unlock"),
  },
  "/pipelines": {
    GET: remote("observe"),
    POST: remote("configure", "unlock"),
  },
  "/pipelines/:id": {
    GET: remote("observe"),
    PATCH: remote("configure", "unlock"),
    DELETE: remote("configure", "unlock"),
  },
  // v2 projects. A folder is only compared with the saved ones, never opened.
  "/crews": {
    // A phone gets a shorter row (`phoneProject`).
    GET: remote("observe"),
    POST: remote("configure", "unlock", "normal", { pathParamsExempt: EXEMPT_CREW }),
  },
  "/crews/:id": {
    // A phone gets `phoneProjectSetup`.
    GET: remote("observe"),
    PATCH: remote("configure", "unlock", "normal", { pathParamsExempt: EXEMPT_CREW }),
    DELETE: remote("configure", "unlock"),
  },
  "/crews/:id/notes/:noteId": { PUT: remote("configure", "unlock"), DELETE: remote("configure", "unlock") },
  "/crews/:id/lead": { POST: remote("respond", "unlock") },
  "/crews/:id/lead/retry": { POST: APP },
  "/crews/:id/stop": { POST: remote("respond", "none", "stop") },
  // An OK for text from outside is given in the app, or signed on a phone: an agent can run the command line, so the handler refuses it.
  "/crews/:id/trust": { POST: remote("operate", "signed") },
  // The same for what waits for the user.
  "/crews/:id/actions/:actionId": { POST: remote("respond", "signed") },
  "/crews/:id/messages": { POST: remote("respond", "unlock") },
  "/bundle/export": { POST: CLI },
  "/bundle/export/save": { POST: APP },
  "/bundle/pick-file": { POST: app({ headless501: true }) },
  "/bundle/import/preview": { POST: CLI },
  "/bundle/import": { POST: CLI },
  "/harnesses/:id/usage": { GET: CLI },
  "/harnesses/:id/account-usage": { GET: CLI },
  // Desktop-only: a forced refresh starts the agent's own CLI or SDK to read
  // its usage (Claude's through the host, Codex's `app-server`, Antigravity's
  // `agy usage`), the one on-demand read the user asks for from the window.
  // Usage comes only from those; Agetor reads no login token, cookie or IDE
  // database for it. No CLI command calls it.
  "/harnesses/:id/usage/refresh": { POST: APP },
  "/harnesses/:id/shell-env": { GET: CLI },
  "/harnesses/:id/open-terminal": { POST: APP },
  "/agents": { GET: CLI },
  "/agent-models": {
    GET: CLI,
    POST: CLI,
  },
  "/agent-models/harnesses": { GET: CLI },
  "/agent-discovery": { GET: cli({ pathParams: QUERY_WORKDIR }) },

  // Tasks, runs and worktrees.
  "/tasks": {
    GET: remote("observe"),
    POST: remote("operate", "unlock", "normal", { pathParams: [...BODY_WORKDIR, ...BODY_REPOSITORY_PATHS] }),
  },
  "/tasks/:id": {
    GET: remote("observe"),
    PATCH: remote("operate", "unlock", "normal", { pathParams: BODY_WORKDIR }),
    DELETE: remote("operate", "unlock"),
  },
  "/tasks/:id/start": { POST: remote("operate", "unlock") },
  "/tasks/:id/unqueue": { POST: remote("respond") },
  // Another project can allow its tasks more, so only the user moves one: the handler refuses the command line.
  "/tasks/:id/project": { PUT: remote("configure", "unlock") },
  // Only the user has a task go on by itself, or not.
  "/tasks/:id/follow": { GET: CLI, PUT: APP },
  "/tasks/:id/claude-session/retry": { POST: CLI },
  "/claude-sessions": { GET: CLI },
  "/claude-sessions/recheck": { POST: CLI },
  "/claude-sessions/import": { POST: cli({ pathParamsExempt: EXEMPT_SESSION_IMPORT }) },
  "/claude-sessions/checkout": { POST: CLI },
  "/tasks/:id/opencode-session/retry": { POST: CLI },
  "/opencode-sessions": { GET: CLI },
  "/opencode-sessions/recheck": { POST: CLI },
  "/opencode-sessions/import": { POST: cli({ pathParamsExempt: EXEMPT_OPENCODE_SESSION_IMPORT }) },
  "/tasks/:id/archive": { POST: remote("operate", "unlock") },
  "/tasks/:id/unarchive": { POST: remote("operate") },
  // `:name` is a repository's workspace name, never a path: no pathParams.
  "/tasks/:id/repositories/:name": { DELETE: CLI },
  "/tasks/:id/pipeline": { GET: remote("observe") },
  "/tasks/:id/pipeline/advance": { POST: remote("operate", "unlock") },
  "/tasks/:id/pipeline/review": { POST: remote("respond", "signed") },
  "/tasks/:id/pipeline/retry": { POST: remote("operate", "unlock") },
  "/tasks/:id/pipeline/cancel": { POST: remote("respond", "none", "stop") },
  "/tasks/:id/pipeline/restart": { POST: remote("operate", "unlock") },
  // A pipeline step's own agent asking for helpers (MCP). GET and DELETE only
  // answer 405, behind the same token.
  "/mcp/pipeline/:stepTaskId": { POST: STEP, GET: STEP, DELETE: STEP },
  // The orchestrator of a v2 project, using its tools.
  "/mcp/project/:leadTaskId": { POST: LEAD, GET: LEAD, DELETE: LEAD },
  "/worktrees": { GET: CLI },
  "/worktrees/:id": { DELETE: CLI },
  "/worktrees/:id/git-status": { GET: CLI },
  "/tasks/:id/runs": { GET: remote("observe") },
  "/tasks/:id/subagents": { GET: remote("observe") },
  "/tasks/:id/background-tasks": { GET: CLI },
  "/tasks/:id/background-tasks/:bgId/stop": { POST: CLI },
  "/tasks/:id/subagents/:subId/stop": { POST: CLI },
  "/tasks/:id/diff": { GET: CLI },
  "/tasks/:id/diff/blob": { GET: APP },
  "/tasks/:id/tests": { GET: APP },
  "/tasks/:id/tests/run": { POST: APP },
  "/tasks/:id/tests/stop": { POST: APP },
  "/tasks/:id/git-status": { GET: remote("observe", "none", "heavy") },
  "/tasks/:id/teardown-preview": { GET: CLI },
  "/runs/:id/cancel": { POST: remote("respond", "none", "stop") },

  // Native file/URL helpers and attachments: desktop-only, except `/refs/resolve` and
  // `/files/index`, which the CLI uses.
  "/open-path": { POST: app({ headless501: true }) },
  "/reveal-path": { POST: app({ headless501: true }) },
  "/open-external": { POST: app({ headless501: true }) },
  "/refs/pick": { POST: app({ headless501: true }) },
  "/refs/resolve": { POST: cli({ pathParamsExempt: EXEMPT_REFS_RESOLVE }) },
  "/refs/drag": { POST: APP },
  "/files/index": { GET: cli({ pathParams: QUERY_DIR }) },
  "/screenshots": { POST: APP },
  "/attachments": { POST: APP },
  "/files/preview": { GET: APP },
  // A phone's (and the CLI's) image preview scoped to a task: observe inside the task's folders, operate anywhere else (D15, the router's
  // class rule), through the no-follow reader. The path goes through the same gate the CLI token passes.
  "/tasks/:id/files/preview": { GET: remote("observe", "none", "heavy", { pathParams: QUERY_PATH }) },

  // Interaction answers, backlog, plans, drafts and run input.
  "/ask-questions/:id/answer": { POST: remote("respond", "unlock") },
  "/tmux-prompts/:id/answer": { POST: remote("respond", "signed") },
  "/fx-permissions/:id/answer": { POST: remote("respond", "signed") },
  "/tasks/:id/interactions/pending": { GET: remote("observe") },
  "/interactions/pending": { GET: remote("observe") },
  "/app/presence": { PUT: APP },
  "/tasks/:id/backlog": {
    POST: remote("respond", "unlock"),
    PUT: remote("respond", "unlock"),
  },
  "/tasks/:id/backlog/:itemId": {
    PATCH: remote("respond", "unlock"),
    // Deleting a draft only removes: no unlock needed.
    DELETE: remote("respond"),
  },
  // The task's message queue (T61): app and CLI. The plan opens no phone route for it.
  "/tasks/:id/queue": { GET: CLI, PUT: CLI },
  "/tasks/:id/queue/:messageId": { DELETE: CLI },
  "/tasks/:id/queue/:messageId/send-again": { POST: CLI },
  "/tasks/:id/agent-profile": { DELETE: CLI },
  "/tasks/:id/seen": {
    POST: remote("respond"),
    DELETE: remote("respond"),
  },
  "/tasks/:id/plans/:planId": { PATCH: remote("respond", "signed") },
  "/tasks/:id/plans/:planId/approve": { POST: remote("respond", "signed") },
  "/tasks/:id/fx-resume": { POST: remote("respond", "signed") },
  "/tasks/:id/fx-auto-resume": { DELETE: CLI },
  // Desktop-only: the message box sends the draft as text the person typed (docs/architecture/agent-host.md, "Who typed a
  // message"), so a program holding the CLI token must not be able to write it.
  "/tasks/:id/draft": {
    PUT: APP,
    DELETE: APP,
  },
  // Claude's MCP servers, plugins, skills, rules, hooks and account (docs/plans/claude-mcp-plugins-parity.md §3.13): the app and
  // the CLI, never a phone. They name a task or an account, not a path: for the CLI token `claude-ext/routes.ts` probes the folders
  // of every account a change can write to (`gateStackMemberRoots` in server.ts).
  "/claude-ext/overview": { GET: CLI },
  "/claude-ext/servers": { GET: CLI, POST: CLI },
  "/claude-ext/servers/:name": { PUT: CLI, DELETE: CLI },
  "/claude-ext/servers/:name/toggle": { POST: CLI },
  "/claude-ext/servers/:name/reconnect": { POST: CLI },
  "/claude-ext/servers/:name/sign-in": { POST: CLI },
  "/claude-ext/servers/:name/sign-in/callback": { POST: CLI },
  "/claude-ext/servers/:name/sign-in/cancel": { POST: CLI },
  "/claude-ext/servers/:name/sign-out": { POST: CLI },
  "/claude-ext/connectors": { POST: CLI },
  "/claude-ext/census": { GET: CLI, POST: CLI, PUT: CLI },
  "/claude-ext/project-servers/:name/approve": { POST: cli({ pathParamsExempt: EXEMPT_EXT_DECISION }) },
  "/claude-ext/project-servers/:name/reject": { POST: cli({ pathParamsExempt: EXEMPT_EXT_DECISION }) },
  "/claude-ext/asks/:id/answer": { POST: CLI },
  "/claude-ext/plugins": { GET: CLI },
  "/claude-ext/plugins/install": { POST: CLI },
  "/claude-ext/plugins/:id": { GET: CLI },
  "/claude-ext/plugins/:id/update": { POST: CLI },
  "/claude-ext/plugins/:id/turn-on": { POST: CLI },
  "/claude-ext/plugins/:id/turn-off": { POST: CLI },
  "/claude-ext/plugins/:id/uninstall": { POST: CLI },
  "/claude-ext/plugins/:id/options": { GET: CLI, PUT: CLI },
  "/claude-ext/marketplaces": { POST: cli({ pathParamsExempt: EXEMPT_EXT_MARKETPLACE }) },
  "/claude-ext/marketplaces/:name": { DELETE: CLI },
  "/claude-ext/marketplaces/:name/update": { POST: CLI },
  "/claude-ext/skills": { GET: CLI, POST: CLI },
  "/claude-ext/skills/reload": { POST: CLI },
  "/claude-ext/skills/:name/state": { PUT: CLI },
  "/claude-ext/skills/import/preview": { POST: cli({ pathParams: BODY_PATH }) },
  "/claude-ext/skills/import": { POST: CLI },
  "/claude-ext/rules": { GET: CLI, POST: CLI },
  "/claude-ext/rules/remove": { POST: CLI },
  "/claude-ext/folders": { POST: cli({ pathParamsExempt: EXEMPT_EXT_FOLDER }) },
  "/claude-ext/folders/remove": { POST: cli({ pathParamsExempt: EXEMPT_EXT_FOLDER }) },
  "/claude-ext/hooks": { GET: CLI, POST: CLI },
  "/claude-ext/hooks/update": { POST: CLI },
  "/claude-ext/hooks/remove": { POST: CLI },
  "/claude-ext/settings/undo": { POST: CLI },
  "/claude-ext/account": { GET: CLI },
  "/claude-ext/account/sign-in": { POST: CLI },
  "/claude-ext/account/sign-in/code": { POST: CLI },
  "/claude-ext/reload": { POST: CLI },
  "/claude-ext/session/apply": { POST: CLI },
  "/claude-ext/session/restart": { POST: CLI },
  "/claude-ext/jobs/:id": { GET: CLI },

  // Voice dictation (docs/plans/agetor-whisper.md §3.11): every route is desktop-only, and none has a `remote` entry, so a phone
  // gets 403 too. The settings write is `PUT /dictation/settings` alone; `PUT /preferences/dictation.*` is refused for everyone.
  "/tasks/:id/draft/append": { POST: APP },
  "/dictation": { GET: APP },
  "/dictation/settings": { PUT: APP },
  "/dictation/models/:id/download": { POST: APP, DELETE: APP },
  "/dictation/models/:id": { DELETE: APP },
  "/dictation/warm": { POST: APP },
  "/dictation/detect": { POST: APP },
  "/dictation/transcribe": { POST: APP },
  "/dictation/transcribe/:requestId": { DELETE: APP },
  "/dictation/open-mic-settings": { POST: app({ headless501: true }) },
  "/runs/:id/input": { POST: remote("respond", "unlock") },
  "/runs/:id/rebuild-events": { GET: CLI },

  // Event streams: function-valued routes, so one flat policy covers every method.
  // Only the three that old CLIs open with `?token=<CLI token>` carry `legacyQueryToken`.
  "/runs/:id/events": CLI,
  "/events": SSE_LEGACY,

  // Notifications, app lifecycle, daemon control and terminals. The terminal WebSocket
  // upgrade is NOT here (it lives in `fetch()`, P11); `ws-ticket` mints its ticket.
  "/notifications": { POST: CLI },
  "/app/events": SSE_LEGACY,
  "/app/force-quit": { POST: app({ headless501: true }) },
  "/daemon/shutdown": { POST: CLI },
  // Background (the login item) and remote access — docs/plans/always-on-host.md §3.5.
  // Status and "off" are CLI-reachable; turning the background ON and opening the
  // Login Items pane are desktop-only. Both are `headless501`: their handlers
  // answer 501 without `native` unless the AGETOR_FAKE_LOGIN_ITEM seam is on, and
  // the flag only changes the CLI token's answer (the master still reaches the
  // handler, so the fake seam keeps working headless for e2e). Remote access has
  // no "on" route at all (D10, D11): only the native box turns it on, and
  // `PUT /preferences/remoteAccess` refuses it.
  "/background": { GET: CLI, POST: app({ headless501: true }), DELETE: CLI },
  "/background/start": { POST: CLI },
  "/background/open-settings": { POST: app({ headless501: true }) },
  // Read the switch and the gateway's state, turn the switch OFF, list or revoke devices, read the audit log. Never on, never pair, never a
  // level change: only GET (read) and DELETE (revoke, off) exist under /remote-access (route-policy.test.ts TT3(c)).
  "/remote-access": { GET: CLI, DELETE: CLI },
  "/remote-access/devices": { GET: CLI, DELETE: CLI },
  "/remote-access/devices/:id": { DELETE: CLI },
  "/remote-access/log": { GET: CLI },
  "/tasks/:id/terminals": {
    GET: APP,
    POST: APP,
  },
  "/crews/:id/terminals": {
    GET: APP,
    POST: APP,
  },
  "/terminals/:id": { DELETE: APP },
  "/terminals/:id/ws-ticket": { POST: APP },
  // The command line gets names, and no address: it can hold a key.
  "/connections": { GET: CLI, POST: APP },
  "/connections/:id": { PATCH: APP, DELETE: APP },
  "/connections/:id/check": { POST: APP },
  "/connections/:id/sign-in": { POST: APP, DELETE: APP },
  "/browser": { GET: APP },
  "/browser/ticket": { POST: APP },
  "/browser/profiles": { GET: APP, POST: APP },
  "/browser/profiles/:id": { PATCH: APP, DELETE: APP },
  "/browser/profiles/:id/sign-out": { POST: APP },
  "/tasks/:id/events/page": { GET: remote("observe", "none", "heavy") },
  "/tasks/:id/events/:eventId": { GET: remote("observe", "none", "heavy") },
  "/tasks/:id/messages/history": { GET: remote("observe") },
  "/tasks/:id/events": SSE_LEGACY,
};

// ── caller resolution ───────────────────────────────────────────────────────

const MASTER_BYTES = Buffer.from(API_TOKEN);
const CLI_BYTES = Buffer.from(CLI_TOKEN);

// Constant-time compare: the headless core can be bound beyond loopback
// (AGETOR_API_HOST), so don't let response timing leak how much of a guess
// matched. The length check only reveals the tokens' (public) lengths.
export function tokenMatches(candidate: string | null | undefined, expected: Buffer): boolean {
  if (candidate == null) return false;
  const bytes = Buffer.from(candidate);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

/** The token of an `Authorization: Bearer …` header, or `null`. */
function bearerOf(req: Request): string | null {
  const header = req.headers.get("authorization");
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

/**
 * True when `req` carries the token of the task its own path names. The
 * master and CLI tokens are refused before the verifier is asked, and there is
 * no fallback to `resolveCaller` or to `?token=`. `params` is the object Bun
 * fills from the route pattern — the same one the handler reads, so the id that
 * was verified is the id that is acted on.
 */
function agentAuthorized(req: Request, caller: AgentCaller, opts: RoutePolicyOptions): boolean {
  const { param, verifier } = AGENT_ROUTES[caller];
  const presented = bearerOf(req);
  const taskId = (req as Request & { params?: Record<string, string> }).params?.[param];
  const verify = opts[verifier];
  if (!presented || !taskId || !verify) return false;
  if (tokenMatches(presented, MASTER_BYTES) || tokenMatches(presented, CLI_BYTES)) return false;
  return verify(taskId, presented);
}

/**
 * The caller behind `req` under `policy`, or `null` when no valid credential
 * was presented. A Bearer header carrying either token is accepted anywhere;
 * `?token=` is accepted only for the CLI token and only where the policy sets
 * `legacyQueryToken`. The master token is never accepted in a query string
 * (D13): a URL lands in logs, history and proxies' request lines.
 */
export function resolveCaller(req: Request, policy: RoutePolicy): ApiCaller | null {
  const presented = bearerOf(req);
  if (presented !== null) {
    if (tokenMatches(presented, MASTER_BYTES)) return "app";
    if (tokenMatches(presented, CLI_BYTES)) return "cli";
  }
  if (policy.legacyQueryToken) {
    const queryToken = new URL(req.url).searchParams.get("token");
    if (tokenMatches(queryToken, CLI_BYTES)) return "cli";
  }
  return null;
}

const callers = new WeakMap<Request, ApiCaller>();

/**
 * Device marks (invariant 7). The ONLY way a request becomes a `device` request: `markDeviceRequest`, called by
 * `remote/router.ts` after a session authenticated the phone. Module-private WeakMap, so no header, query string, token or
 * clone can produce one (`req.clone()` drops the mark). `route-policy-remote.test.ts` scans `src/` and fails if any file
 * other than the router (and that test) imports `markDeviceRequest`.
 */
const devices = new WeakMap<Request, DevicePrincipal>();

export function markDeviceRequest(req: Request, principal: DevicePrincipal): void {
  devices.set(req, principal);
}

/** The device principal a request was marked with, or `null` (every ordinary request). */
export function deviceOf(req: Request): DevicePrincipal | null {
  return devices.get(req) ?? null;
}

/**
 * The caller `applyRoutePolicy` authorized for this request, or `null` when the
 * request didn't go through the walker (or the route is public). Handlers read
 * it for caller-dependent behavior (D24: the filesystem helpers).
 */
export function callerOf(req: Request): ApiCaller | null {
  return callers.get(req) ?? null;
}

// ── responses ───────────────────────────────────────────────────────────────

function jsonResponse(data: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** `403` for the CLI token on a desktop-only route (D11). */
export function desktopOnlyResponse(
  req: Request,
  cors: (req: Request) => Record<string, string>,
): Response {
  return jsonResponse(
    { error: "only available in the Agetor app", code: "desktop-only" },
    403,
    cors(req),
  );
}

// ── the walker ──────────────────────────────────────────────────────────────

export interface RoutePolicyOptions {
  /** True when the core runs without a native host (`headless.ts`). */
  headless: boolean;
  cors: (req: Request) => Record<string, string>;
  /** D24: probe one CLI-supplied path; non-null refuses the request. */
  gate: (
    p: string,
    caller: ApiCaller,
    mode: PathParam["mode"],
  ) => Promise<null | { status: 403; error: string; code: string }>;
  /** The 501 a desktop-only route answers headless (`headless501`). */
  notAvailableHeadless: (req: Request) => Response;
  /** `verifyStepToken` of `pipeline-mcp.ts`, injected (that module imports
   *  {@link tokenMatches} from here). A table with a `step` route and no
   *  verifier refuses to start. */
  verifyStepToken?: (stepTaskId: string, presented: string) => boolean;
  /** The same for a `lead` route: `verifyLeadToken` of `pipeline-mcp.ts`. */
  verifyLeadToken?: (leadTaskId: string, presented: string) => boolean;
  /** Test seam: classify against another table than `ROUTE_POLICY`. */
  policy?: Record<string, PolicyEntry>;
}

type Handler = (req: Request, ...rest: unknown[]) => Response | Promise<Response>;

/** One request's path values never fan out beyond this many probes. */
const MAX_GATED_VALUES = 256;
const GATE_CONCURRENCY = 8;

function isRoutePolicy(entry: PolicyEntry): entry is RoutePolicy {
  return typeof (entry as RoutePolicy).callers === "string";
}

function toHandler(value: unknown, where: string): Handler {
  if (typeof value === "function") return value as Handler;
  if (value instanceof Response) return () => value.clone();
  throw new Error(`route policy: ${where} is neither a handler nor a Response`);
}

/**
 * Every spelling of one caller-supplied path a handler might act on. Handlers
 * trim (`createTask`'s workdir, `/projects/clone`'s dest, …) and a trimmed path
 * names a different file than the raw one: `" /Users/me/Documents"` reads as a
 * missing relative path to the probe while the handler uses the protected
 * absolute one. So gate the raw string AND its trimmed form; a refusal of
 * either refuses the request.
 */
function spellings(v: string): string[] {
  if (v === "") return [];
  const t = v.trim();
  return t === v || t === "" ? [v] : [v, t];
}

function pathValues(raw: unknown): string[] {
  if (typeof raw === "string") return spellings(raw);
  if (Array.isArray(raw)) return raw.flatMap((v) => (typeof v === "string" ? spellings(v) : []));
  return [];
}

async function collectPathValues(req: Request, params: readonly PathParam[]): Promise<Array<{ value: string; mode: PathParam["mode"] }>> {
  const out: Array<{ value: string; mode: PathParam["mode"] }> = [];
  let body: unknown;
  let bodyRead = false;
  for (const p of params) {
    let raw: unknown;
    if (p.in === "query") {
      const all = new URL(req.url).searchParams.getAll(p.name);
      raw = all.length > 1 ? all : all[0];
    } else {
      if (!bodyRead) {
        bodyRead = true;
        // A body that doesn't parse is the handler's to reject with its own 400.
        body = await req.clone().json().catch(() => undefined);
      }
      const rawValue = body !== null && typeof body === "object"
        ? (body as Record<string, unknown>)[p.name]
        : undefined;
      if (p.itemField) {
        raw = Array.isArray(rawValue)
          ? rawValue.map((entry) =>
              entry !== null && typeof entry === "object"
                ? (entry as Record<string, unknown>)[p.itemField!]
                : undefined,
            )
          : undefined;
      } else {
        raw = rawValue;
      }
    }
    for (const value of pathValues(raw)) out.push({ value, mode: p.mode });
  }
  return out;
}

async function gatePaths(
  req: Request,
  caller: ApiCaller,
  params: readonly PathParam[],
  opts: RoutePolicyOptions,
): Promise<Response | null> {
  const seen = new Set<string>();
  const todo = (await collectPathValues(req, params)).filter(({ value, mode }) => {
    const key = `${mode}\0${value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (todo.length === 0) return null;
  if (todo.length > MAX_GATED_VALUES) {
    return jsonResponse(
      { error: `too many paths in one request for the CLI token (max ${MAX_GATED_VALUES})`, code: "too-many-paths" },
      403,
      opts.cors(req),
    );
  }
  let refusal: { status: 403; error: string; code: string } | null = null;
  let next = 0;
  const worker = async () => {
    while (refusal === null && next < todo.length) {
      const item = todo[next++]!;
      const r = await opts.gate(item.value, caller, item.mode);
      if (r !== null && refusal === null) refusal = r;
    }
  };
  await Promise.all(Array.from({ length: Math.min(GATE_CONCURRENCY, todo.length) }, worker));
  if (refusal === null) return null;
  const { status, ...body } = refusal as { status: 403; error: string; code: string };
  return jsonResponse(body, status, opts.cors(req));
}

/** A handler that catches every error to answer its own 500 rethrows these, so
 *  the routes layer answers them (see {@link applyRoutePolicy}). */
export { isDbWorkerError };

/** The 503 a route answers when its database call hit a worker crash, or the
 *  database is unavailable. `Retry-After: 1` goes only on a safe method (GET,
 *  HEAD): the outcome of a write that was in flight is unknown, so the answer
 *  to any other method must not invite a third-party retry. */
function dbWorkerErrorResponse(err: Error, req: Request, opts: RoutePolicyOptions): Response {
  if (err.name === "DbRestartingError") {
    const safe = req.method === "GET" || req.method === "HEAD";
    return jsonResponse(
      { error: "database restarting", code: "db-restarting" },
      503,
      safe ? { ...opts.cors(req), "retry-after": "1" } : opts.cors(req),
    );
  }
  return jsonResponse({ error: "database unavailable", code: "db-unavailable" }, 503, opts.cors(req));
}

/** Run a route handler, answering a database worker failure (thrown or
 *  rejected) with its 503. Any other error propagates unchanged. Never
 *  retries: the failed call's outcome is unknown (db-rpc.ts, OUTCOME UNKNOWN). */
async function runHandler(
  handler: Handler,
  req: Request,
  rest: unknown[],
  opts: RoutePolicyOptions,
): Promise<Response> {
  try {
    return await handler(req, ...rest);
  } catch (err) {
    if (isDbWorkerError(err)) return dbWorkerErrorResponse(err, req, opts);
    throw err;
  }
}

function wrapHandler(
  handler: Handler,
  policy: RoutePolicy,
  opts: RoutePolicyOptions,
  /** True for a function-valued route: Bun hands it OPTIONS too. */
  functionValued: boolean,
): Handler {
  return async (req, ...rest) => {
    // A CORS preflight never carries the token, and the webview sends an
    // `authorization` header cross-origin, so every request to it is preceded
    // by one. Bun calls a function-valued route for OPTIONS as well, so answer
    // it here — exactly what `fetch()` answers for routes with per-method
    // objects (those have no OPTIONS key, so Bun falls through to `fetch()`):
    // never a 401, and the handler (and its own auth check) is never reached.
    if (req.method === "OPTIONS") {
      return functionValued
        ? new Response(null, { headers: opts.cors(req) })
        : withGitHelperAuthority(false, () => runHandler(handler, req, rest, opts));
    }
    // A request the remote router marked: a phone's call, authenticated by a Noise session (invariant 7). It never carries
    // a token, so `resolveCaller` is not consulted. The order is the contract (docs/plans/remote-readiness.md §3.3).
    const device = deviceOf(req);
    if (device) {
      // 1 and 2: only an `app+cli` route with a remote policy is reachable; `app`, `public`, `step` and `remote: "none"` are never.
      if (policy.callers !== "app+cli" || policy.remote === "none") {
        return jsonResponse({ error: "not available from a phone", code: "not-remote" }, 403, opts.cors(req));
      }
      // 3: the level ceiling.
      if (!levelAtLeast(device.level, policy.remote.level)) {
        return jsonResponse(
          { error: "this device's level is too low for this route", code: "level", required: policy.remote.level, level: device.level },
          403,
          opts.cors(req),
        );
      }
      // 4: the same path gate the CLI token passes.
      if (policy.pathParams?.length) {
        let refused: Response | null;
        try {
          refused = await gatePaths(req, "device", policy.pathParams, opts);
        } catch {
          return jsonResponse({ error: "path check failed", code: "path-check-failed" }, 500, opts.cors(req));
        }
        if (refused) return refused;
      }
      // 5: the handler, with the caller readable through `callerOf(req)`.
      callers.set(req, "device");
      return withGitHelperAuthority(false, () => runHandler(handler, req, rest, opts));
    }

    if (policy.callers === "public") {
      return withGitHelperAuthority(false, () => runHandler(handler, req, rest, opts));
    }

    if (isAgentCaller(policy.callers)) {
      if (!agentAuthorized(req, policy.callers, opts)) {
        return jsonResponse({ error: "unauthorized" }, 401, opts.cors(req));
      }
      callers.set(req, policy.callers);
      return withGitHelperAuthority(false, () => runHandler(handler, req, rest, opts));
    }

    const caller = resolveCaller(req, policy);
    if (caller === null) {
      return jsonResponse({ error: "unauthorized" }, 401, opts.cors(req));
    }
    if (policy.callers === "app" && caller === "cli") {
      return policy.headless501 && opts.headless
        ? opts.notAvailableHeadless(req)
        : desktopOnlyResponse(req, opts.cors);
    }
    if (caller === "cli" && policy.pathParams?.length) {
      let refused: Response | null;
      try {
        refused = await gatePaths(req, caller, policy.pathParams, opts);
      } catch {
        // A probe that blew up proves nothing about the path: fail closed.
        return jsonResponse({ error: "path check failed", code: "path-check-failed" }, 500, opts.cors(req));
      }
      if (refused) return refused;
    }
    callers.set(req, caller);
    return withGitHelperAuthority(caller === "app", () => runHandler(handler, req, rest, opts));
  };
}

/**
 * Wrap a `Bun.serve` `routes` object so every handler enforces `ROUTE_POLICY`.
 * Same shape in, same shape out (handlers receive the same `Request`, so
 * Bun's `req.params` keeps working). Per request, in order: `OPTIONS` is answered
 * with the CORS headers on function-valued routes (200, no token, handler never
 * called) and passes through on per-method objects →
 * `public` passes → `step` and `lead` take only the token of the task in the path (else
 * 401, the master and CLI tokens included) → no valid credential → 401 → CLI token on a desktop-only
 * route → 501 (`headless501` on a headless core) or 403 `desktop-only` → CLI
 * token with `pathParams` → the path gate (403 `path-not-accessible`) → the
 * handler, with the caller readable through `callerOf(req)`. A handler whose
 * database call failed on a worker crash answers 503: `DbRestartingError` →
 * `{error: "database restarting", code: "db-restarting"}` (with `Retry-After: 1` on GET and HEAD only),
 * `DbUnavailableError` → `{error: "database unavailable", code: "db-unavailable"}`
 * ({@link isDbWorkerError}); every other error propagates.
 *
 * Throws, so the server refuses to start, when a route key has no policy
 * entry, a (non-`conditional`) entry has no route, a function-valued route has
 * a per-method entry, a method-object route has a flat one, a per-method
 * entry's methods differ from the route's, or a `step` or `lead` policy is
 * anywhere but its own route, has no verifier, or sets a field its branch
 * would ignore.
 */
export function applyRoutePolicy<T>(routes: T, opts: RoutePolicyOptions): T {
  const table = opts.policy ?? ROUTE_POLICY;
  const map = routes as unknown as Record<string, unknown>;
  const problems: string[] = [];

  for (const key of Object.keys(map)) {
    const entry = table[key];
    if (!entry) {
      problems.push(`route ${key} has no policy entry`);
      continue;
    }
    const value = map[key];
    const perMethod = typeof value === "object" && value !== null && !(value instanceof Response);
    if (perMethod) {
      if (isRoutePolicy(entry)) {
        problems.push(`route ${key} has per-method handlers but a flat policy entry — list every method`);
        continue;
      }
      const routeMethods = Object.keys(value as object).sort();
      const entryMethods = Object.keys(entry).sort();
      if (routeMethods.join() !== entryMethods.join()) {
        problems.push(
          `route ${key} handles [${routeMethods.join(", ")}] but its policy entry lists [${entryMethods.join(", ")}]`,
        );
      }
    } else if (!isRoutePolicy(entry)) {
      problems.push(`route ${key} is function-valued (every method) but its policy entry is per-method — use a flat policy`);
    }
  }
  for (const [key, entry] of Object.entries(table)) {
    if (key in map) continue;
    const entries = isRoutePolicy(entry) ? [entry] : Object.values(entry);
    if (entries.every((e) => e?.conditional)) continue;
    problems.push(`policy entry ${key} has no route`);
  }
  for (const [key, entry] of Object.entries(table)) {
    const each: Array<[string, RoutePolicy | undefined]> = isRoutePolicy(entry)
      ? [["", entry]]
      : (Object.entries(entry) as Array<[string, RoutePolicy | undefined]>);
    for (const [method, p] of each) {
      const label = `${method ? `${method} ` : ""}${key}`;
      if (p && isAgentCaller(p.callers)) {
        const { route, verifier } = AGENT_ROUTES[p.callers];
        if (key !== route) problems.push(`${label}: only ${route} may take a ${p.callers} token`);
        if (!opts[verifier]) problems.push(`${label} takes a ${p.callers} token but no ${verifier} was given`);
        const ignored = (["headless501", "legacyQueryToken", "pathParams", "pathParamsExempt"] as const)
          .filter((field) => p[field] !== undefined);
        if (ignored.length) problems.push(`${label}: a ${p.callers} route can't set ${ignored.join(", ")}`);
      }
      if (p && p.remote !== "none") {
        if (p.callers !== "app+cli") problems.push(`${label} has a remote policy but is not an app+cli route`);
        const problem = remotePolicyProblem(p.remote);
        if (problem) problems.push(`${label}: ${problem}`);
      }
    }
  }
  if (problems.length) {
    throw new Error(`route policy does not match the routes:\n  - ${problems.join("\n  - ")}`);
  }

  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) {
    const entry = table[key]!;
    if (isRoutePolicy(entry)) {
      wrapped[key] = wrapHandler(toHandler(value, key), entry, opts, true);
    } else {
      const methods: Record<string, Handler> = {};
      for (const [method, handlerValue] of Object.entries(value as Record<string, unknown>)) {
        methods[method] = wrapHandler(
          toHandler(handlerValue, `${method} ${key}`),
          entry[method as HttpMethod]!,
          opts,
          false,
        );
      }
      wrapped[key] = methods;
    }
  }
  return wrapped as T;
}

// ── remote policies ─────────────────────────────────────────────────────────

const REMOTE_STEP_UPS: ReadonlySet<string> = new Set<RemoteStepUp>(["none", "unlock", "signed"]);
const REMOTE_RATES: ReadonlySet<string> = new Set<RemoteRate>(["normal", "heavy", "stop"]);

/** What is wrong with a remote policy, or null: a missing or unknown level, step-up, rate, or the `since` version. */
export function remotePolicyProblem(r: unknown): string | null {
  if (typeof r !== "object" || r === null) return "remote must be \"none\" or a policy object";
  const p = r as Record<string, unknown>;
  if (typeof p.level !== "string" || levelRank(p.level as RemoteLevel) < 0) return "remote.level is missing or unknown";
  if (typeof p.stepUp !== "string" || !REMOTE_STEP_UPS.has(p.stepUp)) return "remote.stepUp is missing or unknown";
  if (typeof p.rate !== "string" || !REMOTE_RATES.has(p.rate)) return "remote.rate is missing or unknown";
  if (p.since !== 1) return "remote.since must be 1";
  return null;
}

/** The remote policy of one route and method in the real table, or `"none"` (also for an unknown route). */
export function remotePolicyFor(method: HttpMethod, routeKey: string): RemotePolicy | "none" {
  const entry = ROUTE_POLICY[routeKey];
  if (!entry) return "none";
  const policy = isRoutePolicy(entry) ? entry : entry[method];
  return policy?.callers === "app+cli" ? policy.remote : "none";
}

/** Every route a device at `level` may call, in a stable order (route key, then method). */
export function remoteRoutesFor(level: RemoteLevel): Array<{ method: HttpMethod; route: string; policy: RemotePolicy }> {
  const out: Array<{ method: HttpMethod; route: string; policy: RemotePolicy }> = [];
  for (const route of Object.keys(ROUTE_POLICY).sort()) {
    const entry = ROUTE_POLICY[route]!;
    const each: Array<[HttpMethod, RoutePolicy | undefined]> = isRoutePolicy(entry)
      ? [["GET", entry]]
      : (Object.entries(entry) as Array<[HttpMethod, RoutePolicy | undefined]>);
    for (const [method, policy] of each.sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!policy || policy.callers !== "app+cli" || policy.remote === "none") continue;
      if (levelAtLeast(level, policy.remote.level)) out.push({ method, route, policy: policy.remote });
    }
  }
  return out;
}

/**
 * EVERY route and method of the table, with its remote policy or `"none"`. The router matches a phone's path against all of them, not only
 * the remote ones: a path that Bun.serve would hand to a route a phone may not call must answer `not-remote`, never fall through to a
 * different remote route that merely matches the same path shape. A function-valued route answers every method; only its GET can be remote.
 */
export function everyRoute(): Array<{ method: HttpMethod; route: string; policy: RemotePolicy | "none" }> {
  const out: Array<{ method: HttpMethod; route: string; policy: RemotePolicy | "none" }> = [];
  for (const route of Object.keys(ROUTE_POLICY).sort()) {
    const entry = ROUTE_POLICY[route]!;
    const pick = (p: RoutePolicy | undefined): RemotePolicy | "none" => (p && p.callers === "app+cli" ? p.remote : "none");
    if (isRoutePolicy(entry)) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) out.push({ method, route, policy: method === "GET" ? pick(entry) : "none" });
    } else {
      for (const [method, policy] of Object.entries(entry) as Array<[HttpMethod, RoutePolicy | undefined]>) out.push({ method, route, policy: pick(policy) });
    }
  }
  return out;
}

/** Every route with a remote policy at any level, with its method: the router matches against this to answer 403 `level` rather than 404. */
export function allRemoteRoutes(): Array<{ method: HttpMethod; route: string; policy: RemotePolicy }> {
  return remoteRoutesFor("configure");
}
