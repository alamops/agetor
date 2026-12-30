import {
  readCoreCreds,
  probeLiveCore,
  type CoreCreds,
} from "../bun/core-creds.ts";
import { taskListPath, type TaskDelta, type TaskListOptions } from "../shared/types.ts";
import { isTaskDelta, taskDeltaPath } from "../shared/task-delta.ts";
import type {
  Task,
  Run,
  WorktreeTeardownResult,
  RunEvent,
  Project,
  Harness,
  HarnessStatus,
  HarnessUsage,
  HarnessLimitState,
  HarnessStack,
  HarnessStackInput,
  HarnessStackWarning,
  HarnessQuota,
  HarnessSwapHistoryPage,
  MirrorPreview,
  MirrorRestoreResult,
  SwitchAccountResult,
  AgentKind,
  AgentProfile,
  BranchInfo,
  Pipeline,
  PipelineInput,
  Handoff,
  TaskReference,
  TaskDiff,
  TaskGitStatus,
  TaskTeardownPreview,
  GitHubIssueThreadResult,
  GitProvider,
  DbStats,
  DbCompactResult,
  RetentionPassResult,
  Speed,
  OpencodeSessionList,
  BackgroundStatus,
  RemoteAccessStatus,
  TmuxPromptAnswerBody,
} from "../shared/types.ts";
import type { RemoteDevicesResult, RemoteLogResult } from "../shared/remote-types.ts";
import type { ACCEPT_REPLACE_PARAM, ClaudeExtRoute, ClaudeExtRoutes, ExtScope } from "../shared/claude-ext.ts";
import type { NotificationKind } from "../shared/os-notification.ts";
import type { DiscoveredModel } from "../shared/model-options.ts";
import type { Connection } from "../shared/connections.ts";
import type { Crew, CrewInput, CrewNote, CrewPatch, QueuedStart } from "../shared/crew.ts";
import type { BundleExportResponse } from "../shared/bundle.ts";
import type { BundleImportOptions, BundleImportPlan, BundleImportResponse } from "../shared/bundle-import.ts";
import type { AnyRequest, AskQuestionsAnswer } from "../bun/interactions.ts";
import type { AvailableCommand, AvailableExtension } from "../bun/commands.ts";

/** A discovered, verified-live Agetor core (the app or a cli-daemon). */
export type CoreInfo = CoreCreds;

/** One-shot request timeout. Discovery is already timeout-guarded; this guards
 *  against a core that accepts the connection but then stalls on the request,
 *  which would otherwise hang the CLI indefinitely with no feedback. */
const REQUEST_TIMEOUT_MS = 15_000;
/** `start` synchronously prepares the git worktree (off the pinned base ref),
 *  which can be slow on a large/cold repo — give it a more generous budget so a
 *  slow worktree create doesn't surface as a false "core did not respond". */
const START_TIMEOUT_MS = 60_000;
/** Answering a Claude question drives its screen question by question, and every
 *  step may wait up to 2 s for a repaint: about 12 s for one preview question with
 *  a note, so four take close to a minute before the review screen, and longer on a
 *  loaded machine. Giving up earlier would report a failure for an answer that still
 *  goes through. Below the server's 255 s idle timeout, so the core never drops the
 *  request first. */
const ANSWER_ASK_TIMEOUT_MS = 3 * 60_000;
/** The issue-thread route fetches the issue plus its full comment thread from
 *  the provider's API (GitHub/GitLab/Bitbucket) — a cold call, or one with a
 *  long comment thread across pages, can comfortably exceed the default 15s
 *  budget. Mirrors `START_TIMEOUT_MS`'s rationale. */
const ISSUE_THREAD_TIMEOUT_MS = 60_000;
/** `/projects/clone` runs a real `git clone` (network-bound, can take
 *  minutes on a large repo) and, on the server side, may retry it once with
 *  an auth header after an anonymous attempt fails — but the server bounds
 *  the *whole* clone (the anonymous attempt plus the optional token retry
 *  together) to one shared 10-minute budget, plus a few seconds of
 *  credential resolution. 15 minutes leaves headroom on top of that for the
 *  explainer task's own create+start work, without the CLI's default
 *  one-shot timeout aborting a legitimate long clone out from under it. */
const CLONE_TIMEOUT_MS = 15 * 60_000;
/** `POST /agent-profiles/:id/duplicate` with `copyTasks` re-creates every
 *  eligible task through `createTask`. A worktree task resolves a git ref,
 *  and the route opts out of Bun's idle timeout, so a large copy can run
 *  for minutes. 10 minutes lets the CLI hear that one response. The default
 *  15s budget would abort while the core was still inserting, and a retry
 *  would create a second profile. */
const DUPLICATE_WITH_TASKS_TIMEOUT_MS = 10 * 60_000;
/** `POST /harness-stacks` and a mirror-relevant `PATCH /harness-stacks/:id`
 *  save the stack, then copy the primary's whole config tree to every backup
 *  inline (plugins alone can be thousands of files) with the server's idle
 *  timeout turned off. Same 15-minute ceiling as {@link CLONE_TIMEOUT_MS}: the
 *  default 15s budget aborted the CLI while the mirror was still running, after
 *  the stack was already saved, so a re-run of the same command failed with
 *  "already in another stack". */
const HARNESS_STACK_MIRROR_TIMEOUT_MS = 15 * 60_000;
/** `POST /notifications` only hands the post to the OS; a core that does not
 *  answer quickly is as good as absent, and the caller falls back to posting
 *  the notification itself. */
const NOTIFY_TIMEOUT_MS = 5_000;

/** `GET /claude-sessions` parses every transcript Agetor does not own the
 *  first time it sees it, and `POST /claude-sessions/recheck` first runs
 *  `claude agents --json` once per Claude config dir (up to 8 s each). Both
 *  routes opt out of the server's idle timeout. */
const CLAUDE_SESSIONS_TIMEOUT_MS = 5 * 60_000;
/** `GET /opencode-sessions` and its `recheck` run `opencode session list`
 *  once per OpenCode harness × registered project (plus a busy-check export
 *  per unfinished session). Both routes opt out of the server's idle
 *  timeout, same as the Claude pair. */
const OPENCODE_SESSIONS_TIMEOUT_MS = 5 * 60_000;
/** `POST /db/compact` runs `VACUUM` + `wal_checkpoint(TRUNCATE)` on the core's
 *  single main thread — it rewrites the whole database file, so on a
 *  multi-GB DB (~7.5 s/GB, `DB_COMPACT_SEC_PER_GB`) the core is unresponsive
 *  for tens of seconds or more, and longer on a slow disk. The default 15s
 *  budget would abort the CLI while the VACUUM was still running (leaving the
 *  user guessing whether it finished); 15 minutes comfortably covers even a
 *  very large, cold database. */
const COMPACT_TIMEOUT_MS = 15 * 60_000;
/** `POST /db/retention/run` awaits a whole archived-history retention pass.
 *  The pass is time-sliced so the core stays responsive, but a FIRST pass over
 *  a multi-GB database trims many thousands of rows and can take minutes —
 *  same 15-minute ceiling as {@link COMPACT_TIMEOUT_MS} so a legitimate long
 *  pass is never aborted client-side (a re-run just resumes, trimmed rows are
 *  skipped, but there's no reason to make the user do that). */
const RETENTION_RUN_TIMEOUT_MS = 15 * 60_000;
/** `agetor archive` waits for the worktree removal (`awaitTeardown`), which
 *  queues behind other teardowns of the same repository and runs `git
 *  worktree remove` on it, and `agetor unarchive` for the `git worktree add`
 *  that re-creates it; both routes opt out of the server's idle timeout. */
const ARCHIVE_TIMEOUT_MS = 10 * 60_000;
/** Most `/claude-ext` routes start a helper session or run `claude` (bounded
 *  at 120 s each) before they answer; what can run longer answers with a job
 *  instead. Below the server's 255 s idle timeout. */
const CLAUDE_EXT_TIMEOUT_MS = 4 * 60_000;

type ExtBody<R extends ClaudeExtRoute> = ClaudeExtRoutes[R]["body"];
type ExtAnswer<R extends ClaudeExtRoute> = Promise<ClaudeExtRoutes[R]["response"]>;

/**
 * The scope of a `/claude-ext` request. A change may also carry `ACCEPT_REPLACE_PARAM`: after `ext-stack-replaces`, the same
 * request is sent again with that answer's `accept`.
 */
export type ExtRequestScope = ExtScope & Partial<Record<typeof ACCEPT_REPLACE_PARAM, string>>;

/** The scope of a `/claude-ext` request, and its other query fields. */
function extQuery(scope: ExtRequestScope, more?: Record<string, string>): string {
  return `?${new URLSearchParams({ ...scope, ...more }).toString()}`;
}

/** A server, plugin, marketplace or skill name in a path. Encoding leaves
 *  these three as they are and the URL parser resolves them away, so another
 *  route would be called. */
function extName(name: string): string {
  if (name === "" || name === "." || name === "..") {
    const error = `'${name}' cannot be used as a name here`;
    throw new ApiError(400, { error, code: "invalid" }, error);
  }
  return encodeURIComponent(name);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /**
   * The response body's machine-readable `code`, when the core sent one
   * (`desktop-only`, `path-not-accessible`, …). Derived from `body` so every
   * `new ApiError(status, body, msg)` site keeps working unchanged; the
   * human sentence stays in `message`, which `req` already takes from the
   * body's `error`, so the CLI's central printer shows a refusal plainly.
   */
  get code(): string | undefined {
    const b = this.body;
    if (typeof b === "object" && b !== null && "code" in b) {
      const code = (b as { code: unknown }).code;
      if (typeof code === "string") return code;
    }
    return undefined;
  }
}

/** The answer route's reply for a question card (`POST /ask-questions/:id/answer`).
 *  `ok: false` means the card was already resolved, or a Cursor card with no
 *  live child could not take the answer. `delivery: "message"` says the answer
 *  went (or was meant to go) as a follow-up message. */
export interface AnswerAskQuestionsResult {
  ok: boolean;
  error?: string;
  delivery?: "message";
}

export interface ClaudeSessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  gitBranch: string | null;
  importable: boolean;
  blockedReason: "long-path" | "missing-folder" | "live" | "no-harness" | null;
  liveHint: string | null;
  liveness: "live" | "idle" | "unknown";
}

export interface ClaudeSessionSummaryList {
  sessions: ClaudeSessionSummary[];
  /** Oldest cached liveness probe behind the list; null when a config dir
   *  has none. Optional: an older core does not send it. */
  livenessCheckedAt?: number | null;
}

/**
 * Discover the running core via the creds file and verify it's alive + ours.
 * Returns null when nothing is running (or the creds are stale). `dataDir`
 * defaults to `$AGETOR_DATA_DIR` (or `~/.agetor`); pass it to target a
 * specific data tree (e.g. the dev `~/.agetor-dev`).
 */
export async function discoverCore(dataDir?: string): Promise<CoreInfo | null> {
  const creds = readCoreCreds(dataDir);
  if (!creds) return null;
  return (await probeLiveCore(creds)) ? creds : null;
}

/** A switch whose answer never arrived may still have happened on the core
 *  (the transcript copy outlives the connection), so say so rather than let
 *  the caller blindly retry. Other errors pass through unchanged. */
function switchMayHaveLanded(e: unknown, taskId: string): unknown {
  if (e instanceof ApiError && e.status === 0) {
    return new ApiError(
      0,
      e.body,
      `${e.message} — the switch may have gone through; check 'agetor show ${taskId}' before retrying`,
    );
  }
  return e;
}

/** Thin typed client over the localhost HTTP API. One per discovered core. */
export class AgetorClient {
  readonly base: string;
  constructor(
    readonly core: Pick<CoreInfo, "port" | "token">,
  ) {
    this.base = `http://127.0.0.1:${core.port}`;
  }

  private async req<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.core.token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ApiError(
          0,
          null,
          `core did not respond within ${timeoutMs / 1000}s (${method} ${path})`,
        );
      }
      throw new ApiError(
        0,
        null,
        `cannot reach core (${method} ${path}): ${(e as Error)?.message ?? String(e)}`,
      );
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    const parsed = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const msg =
        (parsed && typeof parsed === "object" && "error" in parsed
          ? String((parsed as { error: unknown }).error)
          : null) ?? `${method} ${path} → ${res.status}`;
      throw new ApiError(res.status, parsed, msg);
    }
    return parsed as T;
  }

  // ── Claude's servers, plugins, skills, permissions, hooks and account ─────
  /**
   * The `/claude-ext` routes (docs/plans/claude-mcp-plugins-parity.md §3.13),
   * typed by `ClaudeExtRoutes`. An answer may be `ExtPending`: the command
   * follows it with `job`. A path is written out in each call because
   * `route-policy.test.ts` reads them from here.
   */
  readonly claudeExt = {
    overview: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/overview"> =>
      this.req("GET", `/claude-ext/overview${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),

    servers: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/servers"> =>
      this.req("GET", `/claude-ext/servers${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    addServer: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/servers">): ExtAnswer<"POST /claude-ext/servers"> =>
      this.req("POST", `/claude-ext/servers${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    editServer: (scope: ExtRequestScope, name: string, body: ExtBody<"PUT /claude-ext/servers/:name">): ExtAnswer<"PUT /claude-ext/servers/:name"> =>
      this.req("PUT", `/claude-ext/servers/${extName(name)}${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    removeServer: (scope: ExtRequestScope, name: string, query: ClaudeExtRoutes["DELETE /claude-ext/servers/:name"]["query"]): ExtAnswer<"DELETE /claude-ext/servers/:name"> => {
      const qs = extQuery(scope, { scope: query.scope, ...(query.own ? { own: query.own } : {}) });
      return this.req("DELETE", `/claude-ext/servers/${extName(name)}${qs}`, undefined, CLAUDE_EXT_TIMEOUT_MS);
    },
    toggleServer: (scope: ExtRequestScope, name: string, body: ExtBody<"POST /claude-ext/servers/:name/toggle">): ExtAnswer<"POST /claude-ext/servers/:name/toggle"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/toggle${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    reconnectServer: (scope: ExtRequestScope, name: string): ExtAnswer<"POST /claude-ext/servers/:name/reconnect"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/reconnect${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    signIn: (scope: ExtRequestScope, name: string): ExtAnswer<"POST /claude-ext/servers/:name/sign-in"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/sign-in${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    signInCallback: (scope: ExtRequestScope, name: string, body: ExtBody<"POST /claude-ext/servers/:name/sign-in/callback">): ExtAnswer<"POST /claude-ext/servers/:name/sign-in/callback"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/sign-in/callback${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    signInCancel: (scope: ExtRequestScope, name: string): ExtAnswer<"POST /claude-ext/servers/:name/sign-in/cancel"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/sign-in/cancel${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    signOut: (scope: ExtRequestScope, name: string): ExtAnswer<"POST /claude-ext/servers/:name/sign-out"> =>
      this.req("POST", `/claude-ext/servers/${extName(name)}/sign-out${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    addConnector: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/connectors">): ExtAnswer<"POST /claude-ext/connectors"> =>
      this.req("POST", `/claude-ext/connectors${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    census: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/census"> =>
      this.req("GET", `/claude-ext/census${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    checkCensus: (scope: ExtRequestScope): ExtAnswer<"POST /claude-ext/census"> =>
      this.req("POST", `/claude-ext/census${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    pickConnector: (scope: ExtRequestScope, body: ExtBody<"PUT /claude-ext/census">): ExtAnswer<"PUT /claude-ext/census"> =>
      this.req("PUT", `/claude-ext/census${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    approveServer: (scope: ExtRequestScope, name: string, body: ExtBody<"POST /claude-ext/project-servers/:name/approve">): ExtAnswer<"POST /claude-ext/project-servers/:name/approve"> =>
      this.req("POST", `/claude-ext/project-servers/${extName(name)}/approve${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    rejectServer: (scope: ExtRequestScope, name: string, body: ExtBody<"POST /claude-ext/project-servers/:name/reject">): ExtAnswer<"POST /claude-ext/project-servers/:name/reject"> =>
      this.req("POST", `/claude-ext/project-servers/${extName(name)}/reject${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    answerAsk: (scope: ExtRequestScope, id: string, body: ExtBody<"POST /claude-ext/asks/:id/answer">): ExtAnswer<"POST /claude-ext/asks/:id/answer"> =>
      this.req("POST", `/claude-ext/asks/${extName(id)}/answer${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),

    plugins: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/plugins"> =>
      this.req("GET", `/claude-ext/plugins${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    installPlugin: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/plugins/install">): ExtAnswer<"POST /claude-ext/plugins/install"> =>
      this.req("POST", `/claude-ext/plugins/install${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    pluginDetails: (scope: ExtRequestScope, id: string): ExtAnswer<"GET /claude-ext/plugins/:id"> =>
      this.req("GET", `/claude-ext/plugins/${extName(id)}${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    updatePlugin: (scope: ExtRequestScope, id: string, body: ExtBody<"POST /claude-ext/plugins/:id/update">): ExtAnswer<"POST /claude-ext/plugins/:id/update"> =>
      this.req("POST", `/claude-ext/plugins/${extName(id)}/update${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    enablePlugin: (scope: ExtRequestScope, id: string, body: ExtBody<"POST /claude-ext/plugins/:id/turn-on">): ExtAnswer<"POST /claude-ext/plugins/:id/turn-on"> =>
      this.req("POST", `/claude-ext/plugins/${extName(id)}/turn-on${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    disablePlugin: (scope: ExtRequestScope, id: string, body: ExtBody<"POST /claude-ext/plugins/:id/turn-off">): ExtAnswer<"POST /claude-ext/plugins/:id/turn-off"> =>
      this.req("POST", `/claude-ext/plugins/${extName(id)}/turn-off${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    uninstallPlugin: (scope: ExtRequestScope, id: string, body: ExtBody<"POST /claude-ext/plugins/:id/uninstall">): ExtAnswer<"POST /claude-ext/plugins/:id/uninstall"> =>
      this.req("POST", `/claude-ext/plugins/${extName(id)}/uninstall${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    pluginOptions: (scope: ExtRequestScope, id: string): ExtAnswer<"GET /claude-ext/plugins/:id/options"> =>
      this.req("GET", `/claude-ext/plugins/${extName(id)}/options${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    savePluginOptions: (scope: ExtRequestScope, id: string, body: ExtBody<"PUT /claude-ext/plugins/:id/options">): ExtAnswer<"PUT /claude-ext/plugins/:id/options"> =>
      this.req("PUT", `/claude-ext/plugins/${extName(id)}/options${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    addMarketplace: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/marketplaces">): ExtAnswer<"POST /claude-ext/marketplaces"> =>
      this.req("POST", `/claude-ext/marketplaces${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    removeMarketplace: (scope: ExtRequestScope, name: string): ExtAnswer<"DELETE /claude-ext/marketplaces/:name"> =>
      this.req("DELETE", `/claude-ext/marketplaces/${extName(name)}${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    updateMarketplace: (scope: ExtRequestScope, name: string): ExtAnswer<"POST /claude-ext/marketplaces/:name/update"> =>
      this.req("POST", `/claude-ext/marketplaces/${extName(name)}/update${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),

    skills: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/skills"> =>
      this.req("GET", `/claude-ext/skills${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    createSkill: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/skills">): ExtAnswer<"POST /claude-ext/skills"> =>
      this.req("POST", `/claude-ext/skills${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    reloadSkills: (scope: ExtRequestScope): ExtAnswer<"POST /claude-ext/skills/reload"> =>
      this.req("POST", `/claude-ext/skills/reload${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    setSkillState: (scope: ExtRequestScope, name: string, body: ExtBody<"PUT /claude-ext/skills/:name/state">): ExtAnswer<"PUT /claude-ext/skills/:name/state"> =>
      this.req("PUT", `/claude-ext/skills/${extName(name)}/state${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    previewSkillImport: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/skills/import/preview">): ExtAnswer<"POST /claude-ext/skills/import/preview"> =>
      this.req("POST", `/claude-ext/skills/import/preview${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    importSkills: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/skills/import">): ExtAnswer<"POST /claude-ext/skills/import"> =>
      this.req("POST", `/claude-ext/skills/import${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),

    rules: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/rules"> =>
      this.req("GET", `/claude-ext/rules${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    addRule: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/rules">): ExtAnswer<"POST /claude-ext/rules"> =>
      this.req("POST", `/claude-ext/rules${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    removeRule: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/rules/remove">): ExtAnswer<"POST /claude-ext/rules/remove"> =>
      this.req("POST", `/claude-ext/rules/remove${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    addFolder: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/folders">): ExtAnswer<"POST /claude-ext/folders"> =>
      this.req("POST", `/claude-ext/folders${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    removeFolder: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/folders/remove">): ExtAnswer<"POST /claude-ext/folders/remove"> =>
      this.req("POST", `/claude-ext/folders/remove${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    hooks: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/hooks"> =>
      this.req("GET", `/claude-ext/hooks${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    addHook: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/hooks">): ExtAnswer<"POST /claude-ext/hooks"> =>
      this.req("POST", `/claude-ext/hooks${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    updateHook: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/hooks/update">): ExtAnswer<"POST /claude-ext/hooks/update"> =>
      this.req("POST", `/claude-ext/hooks/update${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    removeHook: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/hooks/remove">): ExtAnswer<"POST /claude-ext/hooks/remove"> =>
      this.req("POST", `/claude-ext/hooks/remove${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    undoSettings: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/settings/undo">): ExtAnswer<"POST /claude-ext/settings/undo"> =>
      this.req("POST", `/claude-ext/settings/undo${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),

    account: (scope: ExtRequestScope): ExtAnswer<"GET /claude-ext/account"> =>
      this.req("GET", `/claude-ext/account${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    accountSignIn: (scope: ExtRequestScope): ExtAnswer<"POST /claude-ext/account/sign-in"> =>
      this.req("POST", `/claude-ext/account/sign-in${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    accountSignInCode: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/account/sign-in/code">): ExtAnswer<"POST /claude-ext/account/sign-in/code"> =>
      this.req("POST", `/claude-ext/account/sign-in/code${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    reload: (scope: ExtRequestScope): ExtAnswer<"POST /claude-ext/reload"> =>
      this.req("POST", `/claude-ext/reload${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    applyChanges: (scope: ExtRequestScope, body: ExtBody<"POST /claude-ext/session/apply">): ExtAnswer<"POST /claude-ext/session/apply"> =>
      this.req("POST", `/claude-ext/session/apply${extQuery(scope)}`, body, CLAUDE_EXT_TIMEOUT_MS),
    restartSession: (scope: ExtRequestScope): ExtAnswer<"POST /claude-ext/session/restart"> =>
      this.req("POST", `/claude-ext/session/restart${extQuery(scope)}`, undefined, CLAUDE_EXT_TIMEOUT_MS),
    job: (scope: ExtRequestScope, id: string): ExtAnswer<"GET /claude-ext/jobs/:id"> =>
      this.req("GET", `/claude-ext/jobs/${extName(id)}${extQuery(scope)}`),
  };

  // ── tasks ────────────────────────────────────────────────────────────────
  /** Every task by default; `{ archived: "exclude" }` skips archived ones
   *  server-side (`TaskListArchived`). */
  listTasks(opts: TaskListOptions = {}): Promise<Task[]> {
    return this.req("GET", taskListPath(opts));
  }
  /** `GET /tasks?delta=1[&since=]`: what changed since `since` (a prior
   *  answer's `cursor`), or a snapshot when there is no cursor or the core no
   *  longer honors it. A core that predates the delta API answers a bare
   *  array, returned as it is: a legacy full list (`isTaskDelta` tells them
   *  apart). Anything else throws. */
  async listTaskDelta(opts: TaskListOptions = {}, since?: string | null): Promise<TaskDelta | Task[]> {
    const body = await this.req<unknown>("GET", taskDeltaPath(opts, since));
    if (isTaskDelta(body) || Array.isArray(body)) return body as TaskDelta | Task[];
    throw new Error("unexpected GET /tasks response");
  }
  getTask(id: string): Promise<Task> {
    return this.req("GET", `/tasks/${encodeURIComponent(id)}`);
  }
  // POST/PATCH/archive return the bare Task on success; errors come back as
  // 4xx and surface as a thrown ApiError from `req`.
  createTask(input: CreateTaskInput): Promise<Task> {
    return this.req("POST", "/tasks", input);
  }
  /** An `agent` change may be a same-stack account switch, which mirrors
   *  config and copies the transcript inline with the server's idle timeout
   *  off: it gets {@link HARNESS_STACK_MIRROR_TIMEOUT_MS}, and a transport
   *  failure may land after the switch, so the error says to check the task. */
  async patchTask(id: string, patch: PatchTaskInput): Promise<Task> {
    const path = `/tasks/${encodeURIComponent(id)}`;
    if (patch.agent === undefined) return this.req("PATCH", path, patch);
    try {
      return await this.req<Task>("PATCH", path, patch, HARNESS_STACK_MIRROR_TIMEOUT_MS);
    } catch (e) {
      throw switchMayHaveLanded(e, id);
    }
  }
  /** `POST /tasks/:id/switch-account` — next account now (idle) or after the
   *  turn (live run). A 409 refusal carries a `SwitchAccountRefusal` body. */
  async switchTaskAccount(taskId: string): Promise<SwitchAccountResult> {
    try {
      return await this.req<SwitchAccountResult>(
        "POST",
        `/tasks/${encodeURIComponent(taskId)}/switch-account`,
        undefined,
        HARNESS_STACK_MIRROR_TIMEOUT_MS,
      );
    } catch (e) {
      throw switchMayHaveLanded(e, taskId);
    }
  }
  cancelScheduledAccountSwitch(taskId: string): Promise<{ task: Task; cancelled?: boolean }> {
    return this.req("DELETE", `/tasks/${encodeURIComponent(taskId)}/switch-account`);
  }
  deleteTask(id: string): Promise<void> {
    return this.req("DELETE", `/tasks/${encodeURIComponent(id)}`);
  }
  /** Which branches `deleteTask` would remove (`task.branch`, plus the branch a
   *  drifted worktree is actually on, after the default-branch / PR-head /
   *  held-by-another-task exclusions). `null` when the running core predates
   *  the route (404) — callers fall back to their generic wording. */
  async getTeardownPreview(id: string): Promise<TaskTeardownPreview | null> {
    try {
      return await this.req<TaskTeardownPreview>("GET", `/tasks/${encodeURIComponent(id)}/teardown-preview`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return null;
      throw err;
    }
  }
  /** `unresolvedRefs` (omitted when empty) lists the raw `@`-tokens (verbatim,
   *  `@` included) in the task's prompt that didn't resolve to a real file
   *  under the freshly-materialized worktree/workdir — the send-time
   *  expansion contract in docs/architecture/at-file-references.md. Advisory only; the run still starts.
   *  `pending` (omitted when falsy): spawn hasn't settled yet — run row exists, agent launch continues detached (plan §3.1).
   *  `queued`: no run yet, the task waits for a free place in its project (docs/architecture/crews.md). */
  startTask(
    id: string,
  ): Promise<{ runId: string; unresolvedRefs?: string[]; pending?: true; queued?: undefined } | QueuedStart> {
    return this.req("POST", `/tasks/${encodeURIComponent(id)}/start`, undefined, START_TIMEOUT_MS);
  }
  /** Take a waiting task out of its project's line. */
  unqueueTask(id: string): Promise<{ removed: boolean }> {
    return this.req("POST", `/tasks/${encodeURIComponent(id)}/unqueue`);
  }
  listClaudeSessions(): Promise<ClaudeSessionSummaryList> {
    return this.req("GET", "/claude-sessions", undefined, CLAUDE_SESSIONS_TIMEOUT_MS);
  }
  recheckClaudeSessions(): Promise<ClaudeSessionSummaryList> {
    return this.req("POST", "/claude-sessions/recheck", undefined, CLAUDE_SESSIONS_TIMEOUT_MS);
  }
  importClaudeSessions(ids: string[], crewId?: string): Promise<{ results: { id: string; taskId?: string; error?: string }[] }> {
    // The route opts out of the server idle timeout. The default 15s budget
    // aborts a transcript import that is still running.
    return this.req("POST", "/claude-sessions/import", { ids, crewId }, CLONE_TIMEOUT_MS);
  }
  listOpencodeSessions(): Promise<OpencodeSessionList> {
    return this.req("GET", "/opencode-sessions", undefined, OPENCODE_SESSIONS_TIMEOUT_MS);
  }
  recheckOpencodeSessions(): Promise<OpencodeSessionList> {
    return this.req("POST", "/opencode-sessions/recheck", undefined, OPENCODE_SESSIONS_TIMEOUT_MS);
  }
  /** `harnessId` names the OpenCode harness to import under (default: the
   *  one that listed each session). */
  importOpencodeSessions(
    ids: string[],
    harnessId?: string,
    crewId?: string,
  ): Promise<{ results: { id: string; taskId?: string; error?: string }[] }> {
    // The route opts out of the server idle timeout; an export of a long
    // session plus its event replay can outlast the default 15s budget.
    return this.req("POST", "/opencode-sessions/import", { ids, ...(harnessId ? { harnessId } : {}), crewId }, CLONE_TIMEOUT_MS);
  }
  /** Re-run a failed OpenCode history backfill; the route waits for it. */
  retryOpencodeSessionImport(taskId: string): Promise<{ ok: true }> {
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/opencode-session/retry`, undefined, CLONE_TIMEOUT_MS);
  }
  /** `forceWorktree` discards uncommitted changes in the worktree; without it
   *  a dirty worktree makes the core answer 409 `ArchiveUncommittedChanges`.
   *  `awaitTeardown` waits for the worktree removal and returns its outcome as
   *  `teardown`; a core that predates it leaves `teardown` out. */
  archiveTask(
    id: string,
    opts: { forceWorktree?: boolean; awaitTeardown?: boolean } = {},
  ): Promise<Task & { teardown?: WorktreeTeardownResult }> {
    const body = {
      ...(opts.forceWorktree ? { forceWorktree: true } : {}),
      ...(opts.awaitTeardown ? { awaitTeardown: true } : {}),
    };
    return this.req(
      "POST",
      `/tasks/${encodeURIComponent(id)}/archive`,
      Object.keys(body).length > 0 ? body : undefined,
      opts.awaitTeardown ? ARCHIVE_TIMEOUT_MS : undefined,
    );
  }
  /** The core re-creates the worktree (`git worktree add`) before it answers. */
  unarchiveTask(id: string): Promise<Task> {
    return this.req("POST", `/tasks/${encodeURIComponent(id)}/unarchive`, undefined, ARCHIVE_TIMEOUT_MS);
  }
  getRuns(id: string): Promise<Run[]> {
    return this.req("GET", `/tasks/${encodeURIComponent(id)}/runs`);
  }
  getDiff(id: string, repo?: string | null): Promise<TaskDiff> {
    const query = repo ? `?repo=${encodeURIComponent(repo)}` : "";
    return this.req("GET", `/tasks/${encodeURIComponent(id)}/diff${query}`);
  }
  getGitStatus(id: string): Promise<TaskGitStatus> {
    return this.req("GET", `/tasks/${encodeURIComponent(id)}/git-status`);
  }

  // ── runs ─────────────────────────────────────────────────────────────────
  /** `unresolvedRefs` (omitted when empty) mirrors `startTask`'s field — the
   *  raw `@`-tokens in `line` that didn't resolve against the task's live
   *  cwd. Advisory only; delivery isn't blocked on it.
   *  `pending` (omitted when falsy): spawn hasn't settled yet — run row exists, agent launch continues detached (plan §3.1). */
  sendInput(
    runId: string,
    line: string,
  ): Promise<{
    delivered: boolean;
    runId?: string;
    reason?: string;
    unresolvedRefs?: string[];
    pending?: true;
  }> {
    return this.req("POST", `/runs/${encodeURIComponent(runId)}/input`, { line });
  }
  cancelRun(runId: string): Promise<{ ok?: boolean; cancelled?: boolean }> {
    return this.req("POST", `/runs/${encodeURIComponent(runId)}/cancel`);
  }
  rebuildEvents(runId: string): Promise<{ events: RunEvent[]; reason?: string }> {
    return this.req("GET", `/runs/${encodeURIComponent(runId)}/rebuild-events`);
  }

  // ── interactions (needs-answer) ────────────────────────────────────────────
  pendingInteractions(taskId: string): Promise<AnyRequest[]> {
    return this.req("GET", `/tasks/${encodeURIComponent(taskId)}/interactions/pending`);
  }
  /** `{ skip: true }` skips the card. `message` is the reason an OpenCode
   *  skip may carry (the core refuses it elsewhere); omitted ⇒ none.
   *  A single-choice answer may carry `{ selected, custom }` together: the core
   *  joins them as the option plus a note. */
  answerAskQuestions(
    id: string,
    answers: AskQuestionsAnswer["answers"] | { skip: true; message?: string },
  ): Promise<AnswerAskQuestionsResult> {
    if (!Array.isArray(answers)) {
      return this.req("POST", `/ask-questions/${encodeURIComponent(id)}/answer`, {
        skip: true,
        ...(answers.message !== undefined ? { message: answers.message } : {}),
      });
    }
    return this.req("POST", `/ask-questions/${encodeURIComponent(id)}/answer`, { answers }, ANSWER_ASK_TIMEOUT_MS);
  }
  answerTmuxPrompt(
    id: string,
    body: TmuxPromptAnswerBody,
  ): Promise<{ ok: boolean; error?: string; held?: boolean }> {
    return this.req("POST", `/tmux-prompts/${encodeURIComponent(id)}/answer`, body);
  }
  /** `message` is the reason an OpenCode card's `reject` may carry; the core
   *  refuses it with any other option and on any other harness's card. */
  answerFxPermission(
    id: string,
    body: { optionId: string; message?: string } | { cancel: true },
  ): Promise<{ ok: boolean }> {
    return this.req("POST", `/fx-permissions/${encodeURIComponent(id)}/answer`, body);
  }
  /** Continue an fx response a Vercel AI Gateway rate limit (or another
   *  recoverable provider error) paused mid-turn — `docs/plans/
   *  fix-fx-harness-rate-limit.md` §3.5. Sends no new prompt; the server
   *  spawns a fresh run in the task's existing fx session with
   *  `_meta.fx.continueRecovery: true`, resuming from fx's own checkpoint.
   *  Only an fx task whose latest run ended with a resumable `paused`
   *  recovery sentinel qualifies — the server 400s/404s/409s otherwise, and
   *  that error text (including fx's own verbatim `-32602` message on a
   *  rejected continue) propagates as a thrown `ApiError` like every other
   *  call here. */
  resumeFxRecovery(taskId: string): Promise<{ ok: true; runId: string }> {
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/fx-resume`);
  }
  /** Cancel a pending fx auto-resume timer (`docs/plans/
   *  fx-recovery-follow-ups.md` §3.4) without resuming the paused response
   *  itself — the task stays paused, `task.fxRecovery.autoResume` clears to
   *  `null` with `autoResumeStopped: "cancelled"`. 400 when the task isn't
   *  currently paused with a pending timer, 404 for a bad task id; both
   *  propagate as a thrown `ApiError` like every other call here. */
  cancelFxAutoResume(taskId: string): Promise<{ ok: true }> {
    return this.req("DELETE", `/tasks/${encodeURIComponent(taskId)}/fx-auto-resume`);
  }

  // ── background + remote access (docs/plans/always-on-host.md §3.5) ────────
  /** `GET /background` — the derived "Keep Agetor running in the background"
   *  state. `fresh` bypasses the core's 2 s status cache. A 404 `ApiError`
   *  means the running core predates the route. */
  getBackground(opts: { fresh?: boolean } = {}): Promise<BackgroundStatus> {
    const qs = opts.fresh ? "?fresh=1" : "";
    return this.req("GET", `/background${qs}`);
  }
  /** `DELETE /background` — unregister the login item (also turns remote
   *  access off). Allowed for the CLI token; turning it ON is desktop-only. */
  turnOffBackground(): Promise<BackgroundStatus> {
    // The helper's unregister may take up to ~25 s (login-item-helper.ts), so
    // the default 15 s would abandon a call that is still succeeding.
    return this.req("DELETE", "/background", undefined, START_TIMEOUT_MS);
  }
  /** `POST /background/start` — start the background core now. 409 `ApiError`
   *  (body `{ error, code }`) unless the login item is enabled and no
   *  supervisor is alive. */
  startBackground(): Promise<BackgroundStatus> {
    // reregister may take up to ~31 s (login-item-helper.ts).
    return this.req("POST", "/background/start", undefined, START_TIMEOUT_MS);
  }
  /** `GET /remote-access` — remote access (preview) on/off. */
  getRemoteAccess(): Promise<RemoteAccessStatus> {
    return this.req("GET", "/remote-access");
  }
  /** `GET /remote-access/devices` — the paired phones and why a row is not trusted. 404 `companion-unavailable` in a build without the Companion. */
  getRemoteDevices(): Promise<RemoteDevicesResult> {
    return this.req("GET", "/remote-access/devices");
  }
  /** `DELETE /remote-access/devices/:id` — revoke one device (its live session ends within a second). */
  revokeRemoteDevice(id: string): Promise<{ ok: true }> {
    return this.req("DELETE", `/remote-access/devices/${encodeURIComponent(id)}`);
  }
  /** `DELETE /remote-access/devices` — revoke every device and replace the core key. */
  revokeAllRemoteDevices(): Promise<{ ok: true }> {
    return this.req("DELETE", "/remote-access/devices");
  }
  /** `GET /remote-access/log` — one page of the hash-chained audit log, newest first. */
  getRemoteLog(opts: { limit?: number; beforeSeq?: number } = {}): Promise<RemoteLogResult> {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.beforeSeq !== undefined) q.set("beforeSeq", String(opts.beforeSeq));
    const qs = q.size > 0 ? `?${q.toString()}` : "";
    return this.req("GET", `/remote-access/log${qs}`);
  }
  /** `DELETE /remote-access` — turn remote access off. There is deliberately
   *  no CLI route that turns it on (only the app's native box can). */
  turnOffRemoteAccess(): Promise<RemoteAccessStatus> {
    return this.req("DELETE", "/remote-access");
  }
  /** `POST /daemon/shutdown`. No `mode` and no option sends no body, which the core reads as
   *  `"stop"` with the tasks left running; `"handoff"` is what the app sends a background core it is
   *  taking the port from. `stopTasks` (`agetor daemon stop --stop-tasks`) also stops the tasks: it is sent
   *  only when true, so an older core, which ignores the field, behaves as a plain stop. The core usually
   *  exits before answering, so a dropped connection surfaces as an `ApiError` with status 0 — callers
   *  that mean "stop it and move on" swallow it. `stopTasksAccepted` is true only when the core's answer says it took
   *  `stopTasks` (an older core answers `{ok: true}` and ignores the field); `appDecidesTasks` is true when the desktop app
   *  answered that its quit dialog decides (it never takes `stopTasks` as an answer). */
  async shutdownCore(mode?: "stop" | "handoff", opts: { stopTasks?: boolean } = {}): Promise<{ stopTasksAccepted: boolean; appDecidesTasks?: true }> {
    const body: { mode?: "stop" | "handoff"; stopTasks?: true } = {};
    if (mode) body.mode = mode;
    if (opts.stopTasks === true) body.stopTasks = true;
    const answer = await this.req<unknown>("POST", "/daemon/shutdown", Object.keys(body).length > 0 ? body : undefined);
    const said = typeof answer === "object" && answer !== null ? (answer as { stopTasks?: unknown; tasksDecidedBy?: unknown }) : {};
    return {
      stopTasksAccepted: opts.stopTasks === true && said.stopTasks === true,
      // The desktop app answers that its own quit dialog decides about the tasks: the request stops nothing by itself.
      ...(opts.stopTasks === true && said.tasksDecidedBy === "app" ? { appDecidesTasks: true as const } : {}),
    };
  }

  // ── database maintenance (docs/plans/non-blocking-session-restore.md §2.4) ─
  /** `GET /db/stats` — size on disk, reclaimable bytes, the Compact time
   *  estimate, in-flight run count and the retention status. A 404 means the
   *  running core predates the route (`ApiError`, callers say so). */
  dbStats(): Promise<DbStats> {
    return this.req("GET", "/db/stats");
  }
  /** `POST /db/compact` — `VACUUM` the database. Blocks the core for the
   *  duration (see {@link COMPACT_TIMEOUT_MS}). A refusal while runs are in
   *  flight is a 409 `ApiError` whose `body` is `{ error, activeRunCount }`
   *  and whose `message` is the server's `error` text. */
  compactDb(): Promise<DbCompactResult> {
    return this.req("POST", "/db/compact", undefined, COMPACT_TIMEOUT_MS);
  }
  /** `POST /db/retention/run` — run one archived-history retention pass now.
   *  400 `ApiError` when the `archivedHistoryRetentionDays` preference is
   *  `off`; 409 while a pass is already running. */
  runRetentionPass(): Promise<RetentionPassResult> {
    return this.req("POST", "/db/retention/run", undefined, RETENTION_RUN_TIMEOUT_MS);
  }

  // ── notifications ──────────────────────────────────────────────────────────
  /** `POST /notifications` — post a desktop notification through the core's
   *  native bridge (the app). Rejects with an `ApiError` on any non-2xx,
   *  including the headless core's 501, so the caller can fall back. */
  notifyOS(input: {
    title: string;
    body?: string;
    subtitle?: string;
    silent?: boolean;
    taskId?: string;
    kind?: NotificationKind;
  }): Promise<{ ok: boolean }> {
    return this.req("POST", "/notifications", input, NOTIFY_TIMEOUT_MS);
  }

  // ── projects ───────────────────────────────────────────────────────────────
  listProjects(): Promise<Project[]> {
    return this.req("GET", "/projects");
  }
  addProject(path: string, name?: string): Promise<Project> {
    return this.req("POST", "/projects", { path, name });
  }
  removeProject(path: string): Promise<void> {
    return this.req("DELETE", "/projects", { path });
  }
  listBranches(path: string): Promise<BranchInfo[]> {
    return this.req("GET", `/projects/branches?path=${encodeURIComponent(path)}`);
  }
  /** Clone a GitHub/GitLab/Bitbucket repo as a new project (`POST
   *  /projects/clone`, plan `docs/plans/clone-repository-all-providers.md`
   *  §3 D6, progress + cancel per Addendum A). `provider` only matters for
   *  `owner/repo` shorthand — a full URL's own detected provider wins
   *  server-side; `dest` must already be absolute (the CLI resolves it
   *  against its own cwd before calling this). `eli5` defaults server-side
   *  to `true` (create + start an explainer task); pass `false` to skip it.
   *  `cloneId` (a client-minted UUID) correlates this call with the
   *  `clone_progress` `AppEvent`s broadcast on `GET /app/events` while the
   *  clone is in flight, and is what {@link cancelClone} targets — the
   *  server mints its own id and echoes it back when the caller omits one,
   *  but every caller that wants to observe progress or cancel must pass
   *  its own so it's known before the response arrives. Uses
   *  {@link CLONE_TIMEOUT_MS} instead of the default budget — see its doc
   *  comment. A cancelled clone rejects with a 409 `ApiError` whose `body`
   *  carries `{ cancelled: true }` (see `cancelClone`). */
  cloneProject(input: {
    url: string;
    provider?: GitProvider;
    dest?: string;
    eli5?: boolean;
    cloneId?: string;
  }): Promise<{
    project: Project;
    // Optional: the response field is additive, and this CLI talks to
    // whatever core is already running rather than one it just built — an
    // older daemon predating this field omits it, so callers must tolerate
    // a clone succeeding with no `provider` back.
    provider?: GitProvider;
    eli5TaskId: string | null;
    eli5Error: string | null;
    // Optional for the same reason: an older daemon never echoes it back,
    // and a caller that didn't pass one in already has whatever it minted.
    cloneId?: string;
  }> {
    return this.req("POST", "/projects/clone", input, CLONE_TIMEOUT_MS);
  }
  /** Cancel the in-flight `POST /projects/clone` request identified by
   *  `cloneId` (`DELETE /projects/clone/:cloneId`, Addendum A) — kills the
   *  running `git clone` process server-side and removes any destination
   *  directory it created (an existing empty dir it cloned into is left).
   *  The held POST itself then rejects with a 409 `ApiError`, never this
   *  call's own response. 404 (already settled, or an id nothing ever
   *  registered) propagates as a thrown `ApiError` like every other call
   *  here — `cmdClone`'s SIGINT handler is the caller that expects and
   *  swallows that specific case. */
  cancelClone(cloneId: string): Promise<{ ok: boolean }> {
    return this.req("DELETE", `/projects/clone/${encodeURIComponent(cloneId)}`);
  }
  /** List a scope's files for the `@`-mention picker (`GET /files/index`) —
   *  the same route the webview's `useProjectFiles` calls. Two modes,
   *  mirroring `src/bun/project-files.ts` / docs/architecture/at-file-references.md: pass `ref` to list
   *  the tracked files at that ref (previewing a worktree that hasn't been
   *  materialized yet — e.g. an isolated task before its first run); omit it
   *  to list the live working tree at `dir` (tracked + untracked-not-
   *  ignored). Capped at `MAX_PROJECT_FILES` server-side; `truncated` reports
   *  when that cap was hit. */
  listProjectFiles(scope: {
    dir: string;
    ref?: string | null;
    /** Full-depth server-side search (monorepo fallback past the 20k cap):
     *  when set — the empty string counts — the server ranks files + derived
     *  directories over the ENTIRE listing with the shared scorer and returns
     *  up to `limit` (default 50) matches; `truncated` then reports the
     *  internal scan cap, not the display cap. */
    q?: string | null;
    limit?: number;
  }): Promise<{ files: string[]; truncated: boolean }> {
    const params = new URLSearchParams({ dir: scope.dir });
    if (scope.ref) params.set("ref", scope.ref);
    if (scope.q != null) params.set("q", scope.q);
    if (scope.limit != null) params.set("limit", String(scope.limit));
    return this.req("GET", `/files/index?${params.toString()}`);
  }

  // ── github issues ────────────────────────────────────────────────────────
  /** Fetch a GitHub/GitLab/Bitbucket issue (identified by its provider number)
   *  and its full comment thread for the repo at `path` — the same route the
   *  webview's issue dialogs and New Task form use. Powers `agetor add
   *  --issue`'s derived title/prompt/snapshot. */
  getIssueThread(path: string, number: number): Promise<{ ok: true } & GitHubIssueThreadResult> {
    const params = new URLSearchParams({ path, number: String(number) });
    return this.req("GET", `/github/issue-thread?${params.toString()}`, undefined, ISSUE_THREAD_TIMEOUT_MS);
  }

  // ── harnesses ──────────────────────────────────────────────────────────────
  listHarnesses(): Promise<{ harnesses: Harness[]; statuses: HarnessStatus[]; stacks?: HarnessStack[]; limitStates?: HarnessLimitState[] }> {
    return this.req("GET", "/harnesses");
  }
  /** One harness row, with no status probes. The CLI sees its env values
   *  redacted, so an Antigravity row's sign-in class is `antigravitySignIn`,
   *  never read from `env`. */
  getHarness(id: string): Promise<Harness> {
    return this.req("GET", `/harnesses/${encodeURIComponent(id)}`);
  }
  listHarnessStacks(): Promise<{ stacks: HarnessStack[]; limitStates: HarnessLimitState[] }> {
    return this.req("GET", "/harness-stacks");
  }
  getHarnessStack(id: string): Promise<{ stack: HarnessStack; limitStates: HarnessLimitState[] }> {
    return this.req("GET", `/harness-stacks/${encodeURIComponent(id)}`);
  }
  /** Saves the stack, then mirrors the primary's config inline — see
   *  {@link HARNESS_STACK_MIRROR_TIMEOUT_MS}. A transport failure (no answer
   *  at all) may land after the save, so the error says to check the stack
   *  list rather than blindly re-running the create. */
  createHarnessStack(input: HarnessStackInput): Promise<{ stack: HarnessStack; warnings: HarnessStackWarning[]; mirror: { copied: string[]; warnings: string[] } }> {
    return this.stackWrite("POST", "/harness-stacks", input);
  }
  /** Same budget and transport-failure wording as {@link createHarnessStack}. */
  patchHarnessStack(id: string, patch: Partial<HarnessStackInput>): Promise<{ stack: HarnessStack; warnings: HarnessStackWarning[]; mirror: { copied: string[]; warnings: string[] } }> {
    return this.stackWrite("PATCH", `/harness-stacks/${encodeURIComponent(id)}`, patch);
  }
  private async stackWrite<T>(method: "POST" | "PATCH", path: string, body: unknown): Promise<T> {
    try {
      return await this.req<T>(method, path, body, HARNESS_STACK_MIRROR_TIMEOUT_MS);
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) {
        throw new ApiError(
          0,
          e.body,
          `${e.message} — the stack may have been saved; check 'agetor harness stack ls' before retrying`,
        );
      }
      throw e;
    }
  }
  /** One page of a stack's swap history, newest first; `before` is the
   *  previous page's `nextCursor`. */
  getHarnessStackHistory(
    id: string,
    opts: { limit?: number; before?: string | null } = {},
  ): Promise<HarnessSwapHistoryPage> {
    const qs = new URLSearchParams();
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.before) qs.set("before", opts.before);
    const q = qs.toString();
    return this.req("GET", `/harness-stacks/${encodeURIComponent(id)}/history` + (q ? `?${q}` : ""));
  }
  /** Dry run of a stack save. Walks the primary's config tree, so it gets the
   *  long mirror budget. */
  previewHarnessMirror(draft: {
    kind: HarnessStackInput["kind"];
    members: string[];
    mirrorMode?: HarnessStackInput["mirrorMode"];
    stackId?: string;
  }): Promise<MirrorPreview> {
    return this.req("POST", "/harness-stacks/mirror-preview", draft, HARNESS_STACK_MIRROR_TIMEOUT_MS);
  }
  /** Put an account's mirror backups back. */
  async restoreHarnessMirror(id: string): Promise<MirrorRestoreResult> {
    try {
      return await this.req<MirrorRestoreResult>(
        "POST",
        `/harnesses/${encodeURIComponent(id)}/mirror-restore`,
        undefined,
        HARNESS_STACK_MIRROR_TIMEOUT_MS,
      );
    } catch (e) {
      // A restore whose answer never arrived may still have run on the core.
      if (e instanceof ApiError && e.status === 0) {
        throw new ApiError(
          0,
          e.body,
          `${e.message} — the restore may have gone through; re-running it is safe (restored items are skipped)`,
        );
      }
      throw e;
    }
  }
  /** Clear an account's cooldown rows (all, or only `model`'s). */
  clearHarnessCooldown(
    id: string,
    opts?: { model?: string | null; accountWideOnly?: boolean } | string,
  ): Promise<{ cleared: true; rearmed?: number; limitStates: HarnessLimitState[] }> {
    const o = typeof opts === "string" ? { model: opts } : opts ?? {};
    const qs = o.model ? `?model=${encodeURIComponent(o.model)}` : o.accountWideOnly ? "?scope=account" : "";
    return this.req("DELETE", `/harnesses/${encodeURIComponent(id)}/limit-state${qs}`);
  }
  /** `GET /usage` — the latest quota snapshot per account. */
  getUsage(): Promise<HarnessQuota[]> {
    return this.req("GET", "/usage");
  }
  deleteHarnessStack(id: string): Promise<{ removed: true }> {
    return this.req("DELETE", `/harness-stacks/${encodeURIComponent(id)}`);
  }
  createHarness(input: CreateHarnessInput): Promise<Harness> {
    return this.req("POST", "/harnesses", input);
  }
  patchHarness(id: string, patch: HarnessPatchInput): Promise<Harness> {
    return this.req("PATCH", `/harnesses/${encodeURIComponent(id)}`, patch);
  }
  deleteHarness(id: string): Promise<void> {
    return this.req("DELETE", `/harnesses/${encodeURIComponent(id)}`);
  }
  harnessUsage(id: string): Promise<HarnessUsage> {
    return this.req("GET", `/harnesses/${encodeURIComponent(id)}/usage`);
  }
  harnessShellEnv(id: string): Promise<HarnessShellEnv> {
    return this.req("GET", `/harnesses/${encodeURIComponent(id)}/shell-env`);
  }
  info(): Promise<{ version: string }> {
    return this.req("GET", "/info");
  }
  defaults(): Promise<{ home: string; cwd: string; dataDir: string }> {
    return this.req("GET", "/defaults");
  }

  /** `GET /connections`: the names of the MCP servers and how they are doing. Only the app sees and changes more. */
  listConnections(): Promise<Pick<Connection, "id" | "name" | "state">[]> {
    return this.req("GET", "/connections");
  }

  // ── agent profiles ──────────────────────────────────────────────────────
  /** `GET /agent-profiles` — every profile, name ASC. */
  listAgentProfiles(): Promise<AgentProfile[]> {
    return this.req("GET", "/agent-profiles");
  }
  /** `GET /agent-profiles/:id` — 404 propagates as a thrown `ApiError`. */
  getAgentProfile(id: string): Promise<AgentProfile> {
    return this.req("GET", `/agent-profiles/${encodeURIComponent(id)}`);
  }
  /** `POST /agent-profiles` — 400 unknown/invalid harness, 409 duplicate
   *  (case-insensitive, trimmed) name; both propagate as a thrown `ApiError`. */
  createAgentProfile(input: AgentProfileInput): Promise<AgentProfile> {
    return this.req("POST", "/agent-profiles", input);
  }
  /** `POST /agent-profiles/:id/duplicate` — 404 unknown source, 409 name clash.
   *  Task-copy failures come back in `taskCopyErrors`, not as an error. */
  async duplicateAgentProfile(id: string, input: DuplicateAgentProfileInput): Promise<DuplicateAgentProfileResult> {
    try {
      return await this.req(
        "POST",
        `/agent-profiles/${encodeURIComponent(id)}/duplicate`,
        input,
        input.copyTasks ? DUPLICATE_WITH_TASKS_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      );
    } catch (e) {
      // The server may already have inserted the profile (and any task copies)
      // before the socket dropped. A blind retry would create another one.
      if (e instanceof ApiError && e.status === 0) {
        throw new ApiError(
          0,
          e.body,
          `${e.message} — the copy may have been created; check the profile list before retrying`,
        );
      }
      throw e;
    }
  }
  /** `PATCH /agent-profiles/:id` — same validation as create. */
  patchAgentProfile(id: string, patch: Partial<AgentProfileInput>): Promise<AgentProfile> {
    return this.req("PATCH", `/agent-profiles/${encodeURIComponent(id)}`, patch);
  }
  /** `DELETE /agent-profiles/:id` — never blocked; tasks that already ran
   *  keep their snapshot. */
  deleteAgentProfile(id: string): Promise<void> {
    return this.req("DELETE", `/agent-profiles/${encodeURIComponent(id)}`);
  }
  /** `DELETE /tasks/:id/agent-profile` — detach a bound task from its
   *  profile (keeps the copied agent/model/effort/mode/speed/maxMode values,
   *  unlocks them for PATCH). Returns the full updated `Task`; 404 unknown
   *  task, 409 archived. */
  detachTaskAgentProfile(taskId: string): Promise<Task> {
    return this.req("DELETE", `/tasks/${encodeURIComponent(taskId)}/agent-profile`);
  }

  /** `DELETE /tasks/:id/repositories/:name` — remove one repository from a
   *  multi-repository task (issue #291): a clean checkout is detached, the
   *  repository's branch is kept. Returns the updated `Task`; 404 unknown
   *  task or repository, 409 `{error, code}` when refused (`running`,
   *  `last-repository`, `dirty`, `not-multi`, `pipeline-step`, `detach-failed`) — the thrown
   *  `ApiError` carries the core's message. */
  async removeTaskRepository(taskId: string, name: string): Promise<Task> {
    const res = await this.req<{ task: Task }>(
      "DELETE",
      `/tasks/${encodeURIComponent(taskId)}/repositories/${encodeURIComponent(name)}`,
    );
    return res.task;
  }

  // ── pipelines ────────────────────────────────────────────────────────────
  /** `GET /pipelines` — every pipeline, name ASC, with `taskCount`. */
  listPipelines(): Promise<Pipeline[]> {
    return this.req("GET", "/pipelines");
  }
  /** `GET /pipelines/:id` — 404 propagates as a thrown `ApiError`. */
  getPipeline(id: string): Promise<Pipeline> {
    return this.req("GET", `/pipelines/${encodeURIComponent(id)}`);
  }
  /** `POST /pipelines` — 400 invalid graph/limits, 409 duplicate
   *  (case-insensitive, trimmed) name; both propagate as a thrown `ApiError`. */
  createPipeline(input: PipelineInput): Promise<Pipeline> {
    return this.req("POST", "/pipelines", input);
  }
  /** `PATCH /pipelines/:id` — same validation as create (partial body). */
  updatePipeline(id: string, patch: Partial<PipelineInput>): Promise<Pipeline> {
    return this.req("PATCH", `/pipelines/${encodeURIComponent(id)}`, patch);
  }
  /** `DELETE /pipelines/:id` — never blocked; tasks already launched from it
   *  keep their frozen run snapshot. */
  deletePipeline(id: string): Promise<void> {
    return this.req("DELETE", `/pipelines/${encodeURIComponent(id)}`);
  }
  // ── v2 projects ("crews" in code, docs/architecture/crews.md) ────────────
  /** `GET /crews`: every project by name, archived ones too. */
  listCrews(): Promise<Crew[]> {
    return this.req("GET", "/crews");
  }
  getCrew(id: string): Promise<Crew> {
    return this.req("GET", `/crews/${encodeURIComponent(id)}`);
  }
  /** `POST /crews`: 400 for a bad body or something that doesn't exist, 409 for a name in use. */
  createCrew(input: CrewInput): Promise<Crew> {
    return this.req("POST", "/crews", input);
  }
  /** `PATCH /crews/:id`: a list in the patch replaces the whole list. */
  updateCrew(id: string, patch: CrewPatch): Promise<Crew> {
    return this.req("PATCH", `/crews/${encodeURIComponent(id)}`, patch);
  }
  deleteCrew(id: string): Promise<void> {
    return this.req("DELETE", `/crews/${encodeURIComponent(id)}`);
  }
  /** `PUT /crews/:id/notes/:noteId`: make a note or write it again; 409 when the project's notes are full. */
  writeCrewNote(id: string, noteId: string, text: string): Promise<CrewNote> {
    return this.req("PUT", `/crews/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, { text });
  }
  deleteCrewNote(id: string, noteId: string): Promise<void> {
    return this.req("DELETE", `/crews/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`);
  }
  /** `POST /crews/:id/lead`: choose who leads the project. The answer is the orchestrator's task as it is now: another harness
   *  waits for the end of a turn that is under way (`Crew.leadNext`). */
  chooseCrewLead(id: string, choice: { agent?: string; model?: string; effort?: string }): Promise<Task> {
    return this.req("POST", `/crews/${encodeURIComponent(id)}/lead`, choice);
  }
  /** `POST /crews/:id/stop`: end every task of a project; its orchestrator rests until somebody writes to it. */
  stopCrew(id: string): Promise<{ stopped: number }> {
    return this.req("POST", `/crews/${encodeURIComponent(id)}/stop`);
  }
  /** `POST /crews/:id/messages`: to the project's orchestrator, which the first message makes (docs/architecture/crew-lead.md).
   *  `pending` and `unresolvedRefs` mean what they do for `sendInput`. */
  sendCrewMessage(id: string, text: string): Promise<{ taskId: string; runId: string; pending?: true; unresolvedRefs?: string[] }> {
    return this.req("POST", `/crews/${encodeURIComponent(id)}/messages`, { text });
  }
  // ── Agents + Pipelines bundle (docs/plans/agents-pipelines-import-export.md) ──
  /** `POST /bundle/export` — the canonical bundle text for a selection (ids,
   *  or `all`). 400 on an empty selection or an unknown id. */
  exportBundle(selection: { agentIds?: string[]; pipelineIds?: string[]; projectIds?: string[]; all?: boolean }): Promise<BundleExportResponse> {
    return this.bundleReq("/bundle/export", selection, undefined, "the core's answer to the export was lost — try again");
  }
  /** `POST /bundle/import/preview` — dry run: what an import would create,
   *  rename and bind. 400 `{ error, code }` for a file that doesn't parse.
   *  Probes harness status, hence the longer budget. */
  previewBundleImport(text: string, options: BundleImportOptions = {}): Promise<BundleImportPlan> {
    return this.bundleReq(
      "/bundle/import/preview",
      { text, options },
      START_TIMEOUT_MS,
      "the core's answer to the preview was lost — try again",
    );
  }
  /** `POST /bundle/import` — all or nothing. 400 as preview; 409 `{ error,
   *  plan }` (thrown `ApiError` with that body) when the plan is blocked, or
   *  when `planFingerprint` (a previewed plan's) no longer matches. */
  importBundle(
    text: string,
    options: BundleImportOptions = {},
    planFingerprint?: string,
  ): Promise<BundleImportResponse> {
    const body = planFingerprint === undefined ? { text, options } : { text, options, planFingerprint };
    return this.bundleReq(
      "/bundle/import",
      body,
      START_TIMEOUT_MS,
      "the core's answer to the import was lost, so the import may have run — check `agetor profile ls` and `agetor pipeline ls` before importing again",
      true,
    );
  }

  /** A `/bundle/*` POST whose 2xx must be a JSON object. `req` hands back an
   *  unparsable body as its raw string (and a body cut off mid-read throws a
   *  bare TypeError), which the printers would trip over — after an import
   *  that may well have committed. Either case throws `lost` instead.
   *  `transportLost` (the import) also maps a request that got no answer at
   *  all — a timeout or a dropped socket, `ApiError(0)` from `req` — to
   *  `lost`, keeping `req`'s own text as the cause: the request may have
   *  reached the core, and a rerun would create "(imported)" duplicates. */
  private async bundleReq<T>(
    path: string,
    body: unknown,
    timeoutMs: number | undefined,
    lost: string,
    transportLost = false,
  ): Promise<T> {
    let parsed: unknown;
    try {
      parsed = await this.req<unknown>("POST", path, body, timeoutMs);
    } catch (e) {
      if (e instanceof ApiError) {
        if (transportLost && e.status === 0) throw new ApiError(0, null, `${lost} (${e.message})`);
        throw e;
      }
      throw new ApiError(0, null, lost);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ApiError(0, null, lost);
    return parsed as T;
  }

  /** `GET /tasks/:id/pipeline` — `id` is a pipeline (parent) task's id; 404
   *  unknown task, 400 the task isn't a pipeline task. Returns the parent
   *  task (with its live `pipelineRun`) plus, in `steps`, every hidden task
   *  (`pipelineParentId === id`) it has launched so far: step tasks
   *  (`pipelineStepId` set) and the helper tasks they delegated to
   *  (`helperOfTaskId` set, `pipelineStepId` null). */
  getPipelineRun(taskId: string): Promise<{ task: Task; steps: Task[] }> {
    return this.req("GET", `/tasks/${encodeURIComponent(taskId)}/pipeline`);
  }
  /** `POST /tasks/:id/pipeline/retry` — retry the current blocked/cancelled
   *  step execution(s). 409 unless the pipeline run is actually blocked or
   *  cancelled. `targetTaskId` narrows the retry to one specific active
   *  execution's task id (the route's optional body `taskId`) — omitted,
   *  every eligible active execution plus every pending run-level block is
   *  retried, same as before this parameter existed. */
  retryPipeline(taskId: string, targetTaskId?: string): Promise<Task> {
    // `START_TIMEOUT_MS`, like `startTask`/`restartPipeline`: the route
    // re-verifies (and may re-materialize) the shared worktree before it
    // relaunches a step, which is exactly the slow git work the generous
    // start budget exists for.
    return this.req(
      "POST",
      `/tasks/${encodeURIComponent(taskId)}/pipeline/retry`,
      targetTaskId !== undefined ? { taskId: targetTaskId } : undefined,
      START_TIMEOUT_MS,
    );
  }
  /** `POST /tasks/:id/pipeline/review` — decide a pending human gate:
   *  `accept` continues through its outgoing edges (comment optional),
   *  `return` re-runs the gate's sole incoming source (comment required;
   *  `mode` fresh by default). `stepId` + `seq` identify the gate. 400 bad
   *  body, 404 unknown parent, 409 wrong run state — all thrown. */
  reviewPipeline(
    taskId: string,
    body: {
      stepId: string;
      seq: number;
      decision: "accept" | "return";
      comment?: string;
      nextStepIds?: string[];
      mode?: "fresh" | "resume";
    },
  ): Promise<Task> {
    // `START_TIMEOUT_MS` like advance/retry: Accept/Return launches (or
    // resumes) a step, refreshing the shared worktree first.
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/pipeline/review`, body, START_TIMEOUT_MS);
  }
  /** `POST /tasks/:id/pipeline/cancel` — stop every active step execution
   *  and return the pipeline task to `ready`. */
  cancelPipeline(taskId: string): Promise<Task> {
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/pipeline/cancel`);
  }
  /** `POST /tasks/:id/pipeline/advance` — manually resolve whatever the run
   *  is currently waiting on: `nextStepIds: null` ends the run here
   *  (terminal), a non-empty array launches each named step id. `fromTaskId`
   *  targets a specific blocked/awaiting execution when more than one is in
   *  play (e.g. a fan-out); omitted, the sole such execution is used. 400
   *  bad body, 404 unknown parent, 409 wrong run state — all propagate as a
   *  thrown `ApiError`. */
  advancePipeline(
    taskId: string,
    body: { nextStepIds: string[] | null; handoff?: Partial<Handoff>; fromTaskId?: string },
  ): Promise<Task> {
    // `START_TIMEOUT_MS` for the same reason as `retryPipeline`: advancing
    // launches the named next step(s), refreshing the shared worktree first.
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/pipeline/advance`, body, START_TIMEOUT_MS);
  }
  /** `POST /tasks/:id/pipeline/restart` — restart a pipeline run from its
   *  start step (e.g. one that already finished `done`), discarding current
   *  progress. Mirrors `startTask`'s own response shape (it launches the
   *  first step's agent synchronously, same as a plain start) rather than
   *  returning the task — 404 unknown parent, 400 not a pipeline task, 409
   *  every other failure (already running, snapshot build failed, …), all
   *  propagating as a thrown `ApiError`. */
  restartPipeline(taskId: string): Promise<{ runId: string; pending?: true }> {
    return this.req("POST", `/tasks/${encodeURIComponent(taskId)}/pipeline/restart`, undefined, START_TIMEOUT_MS);
  }

  // ── preferences (cross-session key/value store) ────────────────────────────
  getPreferences(): Promise<Record<string, string>> {
    return this.req("GET", "/preferences");
  }
  setPreference(key: string, value: string): Promise<void> {
    return this.req("PUT", `/preferences/${encodeURIComponent(key)}`, { value });
  }

  // ── agent discovery (slash commands + extensions) ──────────────────────────
  /** `task`: the id of a task with several repositories, whose Claude session runs at its workspace root; the server looks
   *  that folder up itself. */
  agentDiscovery(
    agent: string,
    workdir: string | null,
    branch: string | null,
    task?: string | null,
  ): Promise<{ commands: AvailableCommand[]; extensions: AvailableExtension[] }> {
    const params = new URLSearchParams({ agent });
    if (workdir) params.set("workdir", workdir);
    if (branch) params.set("branch", branch);
    if (task) params.set("task", task);
    return this.req("GET", `/agent-discovery?${params.toString()}`);
  }
  /** Kind-level discovered model catalog (fx's row is the built-in fx
   *  harness's list). The server's actual shape has always been
   *  `{id, label?}[]` per kind — the prior `string[]` annotation here was
   *  wrong, just never exercised since callers only ever read `.id`.
   *  `efforts` (bare effort ids the CLI reported; codex only today) is
   *  present only when the daemon's discovery probe reported a non-empty
   *  list for that model — feed it to `discoveredEffortsFor`. `fast`/
   *  `ultrafast` (fx ≥0.0.14 speed options) are present only when `true`. */
  agentModels(): Promise<Record<string, DiscoveredModelRow[]>> {
    return this.req("GET", "/agent-models");
  }
  /** Per-harness discovered model catalog — a key per *enabled* harness
   *  (not just per kind), so a second fx harness with its own account sees
   *  its own list. `ready` is false until the first full discovery sweep
   *  has resolved at least once since boot. Falls back to the kind map
   *  (via `.catch` at the call site) against an older daemon that hasn't
   *  landed this route yet. */
  harnessModels(): Promise<{
    ready: boolean;
    byHarness: Record<string, DiscoveredModelRow[]>;
  }> {
    return this.req("GET", "/agent-models/harnesses");
  }
  /** Force a fresh discovery sweep. Omit `harnessId` to refresh every
   *  enabled harness; pass one to refresh just that harness (e.g. right
   *  after `fx login`). Returns the same kind-keyed map as `agentModels()`
   *  — byte-compatible with that route, so a refresh of a non-built-in fx
   *  harness (e.g. `fx-2`) is NOT reflected in this response (the kind map
   *  only ever carries the built-in fx harness's list). Callers that need
   *  the per-harness view must call `harnessModels()` afterwards. */
  refreshAgentModels(harnessId?: string): Promise<Record<string, DiscoveredModelRow[]>> {
    const qs = harnessId ? `?harness=${encodeURIComponent(harnessId)}` : "";
    return this.req("POST", `/agent-models${qs}`);
  }
}

/** One row of a discovered model catalog (`GET /agent-models`, `GET
 *  /agent-models/harnesses`) — the server's `DiscoveredModel` shape. */
export type DiscoveredModelRow = DiscoveredModel;

/** Body for POST /tasks (mirrors the server's accepted fields). */
export interface CreateTaskInput {
  title: string;
  prompt: string;
  agent?: string;
  workdir?: string;
  /** Selected repositories (issue #291): 2+ makes it a multi-repository task
   *  (requires worktree isolation). `baseRef` is per repository. */
  repositories?: { path: string; baseRef?: string }[];
  isolation?: "worktree" | "none";
  mode?: string | null;
  model?: string | null;
  effort?: string | null;
  /** Speed tier. The CLI always sends `speed`, never the legacy `fast`
   *  alias (`resolveSpeedInput` on the server still accepts it). */
  speed?: Speed;
  maxMode?: boolean;
  taskType?: string;
  /** Match the app's "Run task", which creates the task in "ready" before
   *  starting (vs "backlog" when queued). */
  column?: string;
  references?: TaskReference[];
  baseRef?: string;
  /** The v2 project it belongs to (create-only). */
  crewId?: string;
  /** GitHub/GitLab/Bitbucket issue this task was seeded from (create-only). */
  issueUrl?: string;
  /** Rendered issue + comment-thread snapshot; requires `issueUrl`. */
  issueSnapshot?: string;
  /** Id of an {@link AgentProfile} to launch from (create-only) — the server
   *  resolves it and overrides `agent`/`model`/`effort`/`mode`/`speed`/
   *  `maxMode` from the profile; 400 on an unknown id.
   *  Mutually exclusive with setting those six fields yourself — the CLI (`agetor add
   *  --profile`) enforces that client-side before this ever reaches the
   *  wire. */
  agentProfileId?: string;
  /** Id of a {@link Pipeline} to launch this task from (create-only) — the
   *  server validates it, seeds the parent's idle `pipelineRun` state, and
   *  sets the (cosmetic — the parent never itself spawns an agent) `agent`
   *  field from the pipeline's start step's harness. 400 on an unknown id,
   *  and 400 when combined with `agentProfileId` — mutually exclusive, and
   *  the CLI (`agetor add --pipeline`) enforces that client-side before this
   *  ever reaches the wire, mirroring `agentProfileId`'s own guard. */
  pipelineId?: string;
}

/** Body shared by `POST /agent-profiles` and `PATCH /agent-profiles/:id`
 *  (partial there). Mirrors {@link AgentProfile} minus its server-assigned
 *  `id`/`createdAt`/`updatedAt`. */
export interface AgentProfileInput {
  name: string;
  harness: string;
  model: string;
  effort: string | null;
  mode: string | null;
  speed: Speed;
  maxMode: boolean;
  instructions: string;
  purpose?: string;
  browserOff?: boolean;
  skills: string[];
}

/** Body for `POST /agent-profiles/:id/duplicate`; omitted fields copy the source. */
export interface DuplicateAgentProfileInput extends Partial<AgentProfileInput> {
  copyTasks?: boolean;
}

export interface DuplicateAgentProfileResult {
  profile: AgentProfile;
  copiedTasks: Task[];
  taskCopyErrors: { sourceTaskId: string; error: string }[];
}

/** Server-side allow-list for PATCH /tasks/:id. */
export interface PatchTaskInput {
  title?: string;
  prompt?: string;
  agent?: string;
  workdir?: string;
  column?: string;
  mode?: string | null;
  model?: string | null;
  effort?: string | null;
  speed?: Speed;
  maxMode?: boolean;
  taskType?: string;
}

/** Body for POST /harnesses (kind: any {@link AgentKind}). */
export interface CreateHarnessInput {
  id: string;
  kind: AgentKind;
  label: string;
  home?: string | null;
  bin?: string | null;
  env?: Record<string, string>;
  /** fx only: load fx's own profile MCP servers (`_meta.fx.profileMcpServers`)
   *  into each session. Omitted ⇒ the server default (on). */
  profileMcpServers?: boolean;
}

/** Resolved harness environment for `agetor harness shell` (GET /harnesses/:id/shell-env). */
export interface HarnessShellEnv {
  env: Record<string, string>;
  binDir: string | null;
  launch: string;
  kind: AgentKind;
}

/** Body for PATCH /harnesses/:id. label/home/bin/env are config edits (rejected
 *  on built-ins); enabled is a soft-delete toggle allowed even on built-ins. */
export interface HarnessPatchInput {
  label?: string;
  home?: string | null;
  bin?: string | null;
  env?: Record<string, string>;
  enabled?: boolean;
  /** fx only: the "Load profile MCP servers" toggle. */
  profileMcpServers?: boolean;
  /** Save a `home`/`env` edit even though it drops the account's
   *  config-mirror records (otherwise 409 `mirror-records`). */
  confirmMirrorDrop?: boolean;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
