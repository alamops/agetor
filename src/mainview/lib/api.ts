import type {
  AgentKind,
  AgentProfile,
  AgentStatus,
  AppEvent,
  AvailableCommand,
  AvailableExtension,
  BackgroundStatus,
  BranchInfo,
  BranchNamingConfig,
  ColumnId,
  DbCompactResult,
  DbStats,
  DiscoveredAccount,
  EntrySource,
  GlobalEvent,
  HarnessLimitState,
  HarnessStack,
  HarnessStackInput,
  HarnessStackChanged,
  HarnessStackWarning,
  HarnessSwapHistoryPage,
  MirrorPreview,
  MirrorRestoreResult,
  SwitchAccountResult,
  RetentionPassResult,
  GitHubIssueThreadResult,
  GitHubItemKind,
  GitHubItemState,
  GitHubCheckRun,
  GitHubComment,
  GitHubCommentsResult,
  GitHubChecksResult,
  GitHubCommitStatus,
  GitHubCommitStatusResult,
  GitHubAssigneesResult,
  GitProvider,
  GitHubDiscussion,
  GitHubDiscussionCategory,
  GitHubDiscussionComment,
  GitHubDiscussionDetail,
  GitHubDiscussionsResult,
  GitHubLabelsResult,
  GitHubRepoLabel,
  GitHubMilestonesResult,
  GitHubRepoMilestone,
  GitHubLinkedIssue,
  GitHubLinkedIssuesResult,
  GitHubListItem,
  GitHubListResult,
  GitHubNotification,
  GitHubNotificationsResult,
  GitHubPullCommit,
  GitHubPullCommitsResult,
  GitHubPullDefaultsResult,
  PullTargetsResult,
  GitHubPullLineComment,
  GitHubPullMergeability,
  GitHubPullMergeMethod,
  GitHubPullReviewCommentsResult,
  GitHubPullReview,
  GitHubPullReviewSummary,
  GitHubPullReviewsResult,
  GitHubPullReviewThreadsResult,
  GitHubPullMergeResult,
  GitHubPullReviewEvent,
  GitHubProjectField,
  GitHubProjectItem,
  GitHubProjectItemsResult,
  GitHubProjectV2,
  GitHubProjectsV2Result,
  GitHubReactionContent,
  GitHubReactionsResult,
  GitHubReactionSubject,
  GitHubReactionSummary,
  GitHubRelease,
  GitHubReleasesResult,
  GitHubRepoPermissions,
  GitHubSubIssue,
  GitHubSubIssuesResult,
  GitHubTag,
  GitHubTagsResult,
  GitHubWorkflow,
  GitHubWorkflowRun,
  GitHubWorkflowRunsResult,
  GitHubWorkflowsResult,
  Handoff,
  Harness,
  HarnessQuota,
  HarnessStatus,
  HarnessUsage,
  Isolation,
  OpencodeSessionList,
  Pipeline,
  PipelineInput,
  Project,
  RemoteAccessStatus,
  Run,
  RunEvent,
  SavedPrompt,
  Subagent,
  Speed,
  Task,
  TaskDiff,
  TaskEventsReplayMeta,
  TaskGitStatus,
  TaskTeardownPreview,
  TaskDraft,
  TaskReference,
  TaskType,
  TerminalTab,
  TmuxPromptAnswerBody,
  UpdateStatus,
  WorktreeGitStatus,
  WorktreeInfo,
  WorktreeTeardownResult,
} from "../../shared/types.ts";
import type { BrowserOwner, BrowserProfile, BrowserProfilePatch } from "../../shared/browser.ts";
import type { TaskWebTests, WebTestAsk } from "../../shared/web-tests.ts";
import { DEVICE_EXPIRY_PREF, type DeviceExpiry } from "../../shared/device-expiry.ts";
import type { RemoteDevicesResult, RemoteLogResult } from "../../shared/remote-types.ts";
import type {
  DictationErrorCode,
  DictationModelId,
  DictationSettings,
  DictationStatus,
} from "../../shared/dictation.ts";
import { TASK_EVENTS_REPLAY_META_EVENT, taskListPath, type QueueResponse, type TaskDelta, type TaskListOptions } from "../../shared/types.ts";
import { isTaskDelta, taskDeltaPath } from "../../shared/task-delta.ts";
import { parseReplayMeta } from "../../shared/task-stream-resume.ts";
import type { DiscoveredModel } from "../../shared/model-options.ts";
import type {
  BundleExportResponse,
  BundlePickResponse,
  BundleSaveResponse,
  BundleSelection,
} from "../../shared/bundle.ts";
import type { Connection, ConnectionInput } from "../../shared/connections.ts";
import type { Crew, CrewInput, CrewNote, CrewPatch, QueuedStart } from "../../shared/crew.ts";
import type { TaskFollow } from "../../shared/crew-follow.ts";
import type { BundleImportOptions, BundleImportPlan, BundleImportResponse } from "../../shared/bundle-import.ts";
import {
  ACCEPT_REPLACE_PARAM,
  EXT_ERROR_CODES,
  type AskAnswerRequest,
  type ClaudeExtRoute,
  type ClaudeExtRoutes,
  type ConnectorAddRequest,
  type CensusPickRequest,
  type ExtConfigScope,
  type ExtErrorBody,
  type ExtErrorCode,
  type ExtErrorExtras,
  type ExtScope,
  type FolderAddRequest,
  type FolderRemoveRequest,
  type HookAddRequest,
  type HookRemoveRequest,
  type HookUpdateRequest,
  type MarketplaceAddRequest,
  type PluginInstallRequest,
  type PluginOptionsRequest,
  type PluginScopeRequest,
  type ProjectServerDecisionRequest,
  type RuleAddRequest,
  type RuleRemoveRequest,
  type ServerAddRequest,
  type ServerEditRequest,
  type SessionApplyRequest,
  type SkillCreateRequest,
  type SkillImportPreviewRequest,
  type SkillImportRequest,
  type SkillStateRequest,
  type AccountSignInCodeRequest,
} from "../../shared/claude-ext.ts";
import { ApiTransitError, fetchWithRecovery } from "./net-retry.ts";
import { configureCoreBusy, noteCoreFrame, noteCoreHeartbeat, setCoreHeartbeatConnected, suspendCoreBusy, trackRequest } from "./core-busy.ts";
import { CORE_HEARTBEAT_PARAM, isCoreHeartbeatFrame } from "../../shared/core-heartbeat.ts";
import { opencodeSkipBody } from "./opencode-interactions.ts";
import type { PendingInbox } from "../../shared/interactions-inbox.ts";
import { openEventStream } from "./sse-fetch.ts";
import { setProviderInfoFetcher } from "./provider-info-cache.ts";

export interface UpdateSnapshot {
  status: UpdateStatus;
  version: string | null;
  error: string | null;
  lastCheckedAt: number | null;
}

// Re-exported from shared so existing `import { type BranchInfo } from "@/lib/api"`
// callers (BranchPicker) keep working while the single definition lives in
// src/shared/types.ts (server + webview share one wire shape).
export type { BranchInfo, BranchNamingConfig };
export type {
  GitHubCheckRun,
  GitHubChecksResult,
  GitHubComment,
  GitHubCommentsResult,
  GitHubCommitStatus,
  GitHubCommitStatusResult,
  GitHubIssueThreadResult,
  GitHubItemKind,
  GitHubItemState,
  GitProvider,
  GitHubAssigneesResult,
  GitHubDiscussion,
  GitHubDiscussionCategory,
  GitHubDiscussionComment,
  GitHubDiscussionDetail,
  GitHubDiscussionsResult,
  GitHubLabelsResult,
  GitHubRepoLabel,
  GitHubMilestonesResult,
  GitHubRepoMilestone,
  GitHubLinkedIssue,
  GitHubLinkedIssuesResult,
  GitHubListItem,
  GitHubListResult,
  GitHubNotification,
  GitHubNotificationsResult,
  GitHubPullCommit,
  GitHubPullCommitsResult,
  GitHubPullDefaultsResult,
  GitHubPullLineComment,
  GitHubPullMergeability,
  GitHubPullMergeMethod,
  GitHubPullReviewCommentsResult,
  GitHubPullReview,
  GitHubPullReviewSummary,
  GitHubPullReviewsResult,
  GitHubPullReviewThreadsResult,
  GitHubPullMergeResult,
  GitHubPullReviewEvent,
  GitHubProjectField,
  GitHubProjectItem,
  GitHubProjectItemsResult,
  GitHubProjectV2,
  GitHubProjectsV2Result,
  GitHubReactionContent,
  GitHubReactionsResult,
  GitHubReactionSubject,
  GitHubReactionSummary,
  GitHubRelease,
  GitHubReleasesResult,
  GitHubRepoPermissions,
  GitHubSubIssue,
  GitHubSubIssuesResult,
  GitHubTag,
  GitHubTagsResult,
  GitHubWorkflow,
  GitHubWorkflowRun,
  GitHubWorkflowRunsResult,
  GitHubWorkflowsResult,
};
export { commitPushPrompt } from "../../shared/types.ts";

// Re-exported so the pickers keep importing them from here; the one definition is in src/shared/types.ts.
export type { AvailableCommand, AvailableExtension, EntrySource };

/** Per-kind model id list from the CLI's own catalog discovery — kept fresh
 *  by the boot sweep, the periodic 15-minute re-probe, harness-status
 *  transitions, and a manual refresh (`refreshAgentModels`), not just at
 *  boot. For fx (account-scoped catalogs), this kind-level map reflects the
 *  built-in harness only — see `HarnessModelMap` for the per-harness list a
 *  multi-account setup needs. */
export interface AgentModelMap {
  "claude-code": DiscoveredModel[];
  "codex": DiscoveredModel[];
  "cursor": DiscoveredModel[];
  "gemini": DiscoveredModel[];
  "antigravity": DiscoveredModel[];
  "fx": DiscoveredModel[];
  "opencode": DiscoveredModel[];
  "copilot": DiscoveredModel[];
  "rovo": DiscoveredModel[];
}

/** Per-harness model id list from `GET /agent-models/harnesses` — one entry
 *  per *enabled* harness (every kind, not just fx; non-fx harnesses carry
 *  their kind's list so callers have a single lookup keyed by harness id,
 *  which is what `task.agent` / the New Task form's `agent` state hold).
 *  `ready` is false until the boot discovery sweep has resolved at least
 *  once — before that, `byHarness` may be incomplete or empty. `efforts`
 *  carries the CLI-discovered per-model reasoning-effort ids (codex only
 *  today; see `discoveredEffortsFor` in `src/shared/model-options.ts`), and
 *  `fast`/`ultrafast` the fx speed-tier flags (`supportedSpeeds`). */
export interface HarnessModelMap {
  ready: boolean;
  byHarness: Record<string, DiscoveredModel[]>;
}

/** Pending multi-question card. Claude's cards omit the Cursor
 *  fields; a Cursor `cursor/ask_question` card sets `source: "cursor"`. */
export interface PendingAskQuestions {
  kind: "ask_questions";
  id: string;
  taskId: string;
  runId: string;
  questions: Array<{
    id?: string;
    question: string;
    header?: string;
    multiSelect?: boolean;
    options: Array<{ id?: string; label: string; description?: string; preview?: string }>;
    /** Form cards (OpenCode, Antigravity): this field takes typed free text. */
    allowCustom?: boolean;
  }>;
  createdAt: number;
  /** `"opencode"` is an OpenCode v2 form; `"antigravity"` is an `agy` ACP
   *  elicitation form. Both are the same card shape and answer body. */
  source?: "claude-fake" | "claude-host" | "cursor" | "opencode" | "antigravity" | "crew";
  /** Form cards: at least one field takes typed free text. */
  allowCustom?: boolean;
  /** OpenCode cards only: Skip may carry a reason the user types. An
   *  Antigravity card sets it `false`. */
  allowReason?: boolean;
  title?: string;
  toolCallId?: string;
  delivery?: "live" | "restart-followup";
  /** Why a follow-up card is no longer live. Absent means a restart. */
  followupCause?: "restart" | "child-exit";
}

/** A Claude agent host's request card (a `tmux_prompt`, the kept card name): a permission, plan, MCP link or folder-trust
 *  question. Each `choices[i].key` is the recorded key the answer route looks up. */
export interface PendingTmuxPrompt {
  kind: "tmux_prompt";
  id: string;
  taskId: string;
  runId: string;
  paneText: string;
  choices: Array<{ key: string; label: string }>;
  fingerprint: string;
  createdAt: number;
}

/** What `POST /app/force-quit` does with the running tasks: `keep` leaves every agent host working, `stop` stops them all. */
export type ForceQuitTasks = "keep" | "stop";

/** One item of `GET /tasks/:id/background-tasks`: a command, monitor, workflow or subagent the task's agent host reports. */
export interface BackgroundTaskItem {
  /** The host's task id: what the stop route takes. */
  id: string;
  /** The SDK's `task_type`, e.g. `local_bash` (a command), `local_workflow`, `local_agent` (a subagent). */
  type: string;
  description: string;
  runId?: string;
  subagentType?: string;
  parentId?: string;
  /** Claude's own housekeeping: shown nowhere and not stoppable (the stop route answers 409). */
  ambient: boolean;
}

/** The answer of `GET /tasks/:id/background-tasks`. */
export interface BackgroundTasksResponse {
  tasks: BackgroundTaskItem[];
  /** How many wake-ups Claude scheduled. */
  wakeups: number;
}

/** Body of `POST /tmux-prompts/:id/answer` (the shared exact-one type). */
export type { TmuxPromptAnswerBody };

/** The ACP tool call an fx permission request is asking about — mirrors
 *  `FxPermissionToolCall` on the server (`src/bun/interactions.ts`). Only
 *  `toolCallId` is guaranteed; `title`/`kind`/`rawInput` are rendered
 *  generically when absent. */
export interface FxPermissionToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
}

/** One selectable option fx offered. `kind` is a hint from ACP's
 *  `PermissionOptionKind` (`allow_once` | `allow_always` | `reject_once` |
 *  `reject_always`) but kept as a plain optional string since fx documents
 *  additional session-scoped kinds beyond those four — the card renders
 *  fx's own `name` verbatim rather than hardcoding a fixed set. */
export interface FxPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

/** Pending fx ACP `session/request_permission` call (real in-process
 *  awaiter — unlike the two scraper-sourced kinds above, resolving this
 *  directly unblocks fx's turn; there is no pane and no keystroke leg).
 *  Mirrors `FxPermissionRequest` on the server. */
export interface PendingFxPermission {
  kind: "fx_permission";
  id: string;
  taskId: string;
  runId: string;
  createdAt: number;
  toolCall: FxPermissionToolCall;
  options: FxPermissionOption[];
  /** The agetor mode (`auto` | `ask` | `plan`) that caused this request to
   *  surface as a card — `yolo` auto-allows and never reaches here. */
  mode: "auto" | "ask" | "plan" | (string & {});
  /** Which harness raised the card. Absent means fx. */
  harness?: "fx" | "opencode" | "antigravity" | "cursor" | "rovo" | "browser";
  /** OpenCode cards only: Reject may carry a reason the user types. */
  allowReason?: boolean;
}

export type PendingInteraction =
  | PendingAskQuestions
  | PendingTmuxPrompt
  | PendingFxPermission;

/** One stored per-host git credential, as surfaced to the webview. The store
 *  is shared across GitHub/GitLab/Bitbucket — `host` may be a plain provider
 *  domain (github.com, gitlab.com, bitbucket.org) or a raw ssh alias host
 *  (e.g. github-work.com, bitbucket-work.com). The raw credential is never
 *  returned — `tokenPreview` is a redacted tail (e.g. "…abcd"). Routes keep
 *  the `/github/tokens` path and the `GitHub` type-name prefix for
 *  backwards compatibility with existing stored tokens; the type name is
 *  legacy naming only, not a GitHub-only shape. */
export interface GitHubTokenInfo {
  host: string;
  label: string | null;
  tokenPreview: string;
}

/** Response shape for the (misleadingly-named, back-compat) `/github/tokens`
 *  routes, which actually serve credentials for any supported git host —
 *  GitHub, GitLab, and Bitbucket. `detectedHosts` are the distinct raw
 *  remote hosts (including ssh aliases, across all three providers) seen
 *  across registered project dirs — used to suggest hosts that don't have a
 *  token yet. */
export interface GitHubTokensResult {
  tokens: GitHubTokenInfo[];
  detectedHosts: string[];
}

// Read api port + token, preferring globals injected by the Bun side via
// BrowserWindow's `preload` option — that path works under the native
// views:// scheme, which rejects URLs carrying a fragment or query.
// Fall back to URL hash for the Vite HMR path, which loads from a plain
// http:// URL where the hash payload still works.
declare global {
  interface Window { __AGETOR?: { port: string; token: string; theme?: string; fontSize?: number | string } }
}
// Guard `window` access for the test runtime (`bun test` runs this module
// outside a browser). Production paths always have a real window, so the
// `?? undefined` fallback never trips at runtime in the app.
const _win = typeof window !== "undefined" ? window : undefined;
const injected = _win?.__AGETOR;
const params = new URLSearchParams(
  ((_win?.location.hash || _win?.location.search) ?? "").replace(/^[#?]/, ""),
);
const API_PORT = injected?.port ?? params.get("api") ?? "4317";
const API_TOKEN = injected?.token ?? params.get("token") ?? "";
const BASE = `http://127.0.0.1:${API_PORT}`;

// Point the busy-banner watchdog at this core before the first request. It
// only ever probes the unauthenticated `/health` route and never aborts or
// retries a tracked request (docs/plans/non-blocking-session-restore.md).
configureCoreBusy({ base: BASE });

/** The `Authorization` header every webview request to the core carries. The
 *  master token never rides in a URL (master-token plan, D13): SSE goes through
 *  `openEventStream` and images through `useAuthedObjectUrl`, both of which
 *  send this header. */
function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${API_TOKEN}` };
}

/** `fetch` with the auth header merged in — the one helper the `blob:` image
 *  hook (`authed-blob.ts`) uses to read a core byte-serving route. Caller
 *  headers win on a clash. */
export function authedFetch(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, headers: { ...authHeaders(), ...(init?.headers as Record<string, string> | undefined) } });
}

/** Error thrown for any non-2xx API response. Carries the parsed JSON body
 *  so callers can read structured fields (e.g. the `taskIds` list returned
 *  by `DELETE /harnesses/:id` when the harness is still in use) instead of
 *  re-parsing the message string. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** A stack edit lost the optimistic-concurrency race: the core answered 409
 *  `stack-changed` and `current` is the stack as stored now. Callers reload the
 *  editor from it instead of showing a generic failure. */
export class StackChangedApiError extends ApiError {
  readonly current: HarnessStack;
  constructor(message: string, body: HarnessStackChanged) {
    super(message, 409, body);
    this.name = "StackChangedApiError";
    this.current = body.stack;
  }
}

function isStackChangedBody(body: unknown): body is HarnessStackChanged {
  return Boolean(body) && typeof body === "object"
    && (body as { code?: unknown }).code === "stack-changed"
    && typeof (body as { stack?: unknown }).stack === "object"
    && (body as { stack?: unknown }).stack !== null;
}

/** Codes the dictation routes answer with (`{ code }` in the error body); the
 *  controller maps each to a notice. Kept beside the type so the check below
 *  can't drift from `DictationErrorCode`. */
const DICTATION_ERROR_CODES: readonly DictationErrorCode[] = [
  "busy", "helper-missing", "helper-crashed", "model-missing", "model-mismatch", "timeout",
  "cancelled", "too-long", "bad-request", "no-space", "network", "internal",
];

/** The server's `DictationErrorCode` from any `ApiError` (`body.code`, checked
 *  against the list above), or the one its status implies: 409 busy, 413
 *  too-long, 400 bad-request. Null when the body carried none and the status
 *  implies none. Reads the parsed body, so it works on a plain `ApiError`. */
export function dictationErrorCodeFrom(cause: ApiError): DictationErrorCode | null {
  const raw = cause.body && typeof cause.body === "object" ? (cause.body as { code?: unknown }).code : undefined;
  const fromBody = DICTATION_ERROR_CODES.find((c) => c === raw);
  return fromBody
    ?? (cause.status === 409 ? "busy" : cause.status === 413 ? "too-long" : cause.status === 400 ? "bad-request" : null);
}

/** A non-2xx answer from a `/dictation/*` route, with the server's
 *  `DictationErrorCode` (see `dictationErrorCodeFrom`) so callers branch on
 *  `code`, not on text. `code` is null when the body carried none and the
 *  status implies none. */
export class DictationApiError extends ApiError {
  readonly code: DictationErrorCode | null;
  constructor(cause: ApiError) {
    super(cause.message, cause.status, cause.body);
    this.name = "DictationApiError";
    this.code = dictationErrorCodeFrom(cause);
  }
}

/** Run a dictation route call; a non-2xx answer rejects as a `DictationApiError`
 *  (anything else, such as a network failure, passes through unchanged). */
async function dictationCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw e instanceof ApiError && !(e instanceof DictationApiError) ? new DictationApiError(e) : e;
  }
}

/**
 * A refused `/claude-ext/*` request, or a job of one that ended in a refusal. `code` is null when the answer carried none of the
 * extension codes (a 401, a 503 while the database restarts). `extra(code)` gives the fields that code carries.
 */
export class ClaudeExtApiError extends ApiError {
  readonly code: ExtErrorCode | null;
  constructor(message: string, status: number, body: unknown) {
    super(message, status, body);
    this.name = "ClaudeExtApiError";
    const raw = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
    this.code = EXT_ERROR_CODES.find((c) => c === raw) ?? null;
  }
  /** The error's extra fields when its code is `code`, else null. */
  extra<C extends keyof ExtErrorExtras>(code: C): Extract<ExtErrorBody, { code: C }> | null {
    return this.code === code ? (this.body as Extract<ExtErrorBody, { code: C }>) : null;
  }
}

/** What a `/claude-ext` request needs beside its route: the scope, the one path parameter, the query and the body, as the route has them. */
type ClaudeExtCall<R extends ClaudeExtRoute> = { scope: ExtScope; signal?: AbortSignal }
  & (R extends `${string}/:${string}` ? { param: string } : { param?: undefined })
  & (ClaudeExtRoutes[R] extends { query: infer Q } ? { query: Q } : { query?: undefined })
  & (ClaudeExtRoutes[R]["body"] extends undefined ? { body?: undefined } : { body: ClaudeExtRoutes[R]["body"] });

/** The answer the change being sent carries, set only while `withClaudeExtAcceptReplace` runs its function. */
let acceptReplace: string | null = null;

/**
 * Runs `send` with every change it starts before its first `await` carrying `?acceptReplace=<accept>`
 * (`ACCEPT_REPLACE_PARAM`): the user's answer to `ext-stack-replaces`, which accepts exactly the list that was shown. Only
 * `runClaudeExtAction` calls it.
 */
export function withClaudeExtAcceptReplace<T>(accept: string, send: () => T): T {
  const before = acceptReplace;
  acceptReplace = accept;
  try {
    return send();
  } finally {
    acceptReplace = before;
  }
}

/**
 * One `/claude-ext` request; `route` is its key in `ClaudeExtRoutes`, which types all the rest. Only a GET is sent again after a
 * dropped connection: a change whose answer was lost may have been made, so it rejects with `ApiTransitError` and the next read
 * shows what is true.
 */
async function claudeExtCall<R extends ClaudeExtRoute>(route: R, call: ClaudeExtCall<R>): Promise<ClaudeExtRoutes[R]["response"]> {
  const space = route.indexOf(" ");
  const method = route.slice(0, space);
  const path = route.slice(space + 1).replace(/:(?:name|id)(?=\/|$)/, () => encodeURIComponent(call.param ?? ""));
  // Encoding leaves these as they are and the URL parser then resolves them away, so another route would be called.
  if (call.param !== undefined && ["", ".", ".."].includes(call.param)) {
    const error = `“${call.param}” cannot be used as a name here. Rename it where it is defined.`;
    throw new ClaudeExtApiError(error, 400, { error, code: "invalid" });
  }
  const query = new URLSearchParams({ ...call.scope, ...(call.query as Record<string, string> | undefined) });
  // Read before the first `await`, so it belongs to the call `withClaudeExtAcceptReplace` made. A read never carries it.
  if (acceptReplace !== null && method !== "GET") query.set(ACCEPT_REPLACE_PARAM, acceptReplace);
  try {
    return await jObject<ClaudeExtRoutes[R]["response"]>(
      `${path}?${query.toString()}`,
      {
        ...(method === "GET" ? {} : { method }),
        ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
        ...(call.signal ? { signal: call.signal } : {}),
      },
      { retry: method === "GET" },
    );
  } catch (e) {
    throw e instanceof ApiError ? new ClaudeExtApiError(e.message, e.status, e.body) : e;
  }
}

/** Reads take a signal, so a list nobody looks at any more gives its connection back. */
export interface ClaudeExtReadOpts {
  signal?: AbortSignal;
}

function j<T>(
  path: string,
  init?: RequestInit,
  opts?: { retry?: boolean },
): Promise<T> {
  // The whole request — fetch AND body parse — is registered with the
  // core-busy watchdog, so a response that was accepted but never finishes
  // (a blocked Bun main thread) counts as pending and can raise the banner.
  return trackRequest(jRequest<T>(path, init, opts));
}

async function jRequest<T>(
  path: string,
  init?: RequestInit,
  opts?: { retry?: boolean },
): Promise<T> {
  // fetchWithRecovery absorbs transient socket-layer rejections (WebKit's
  // bare "Load failed" — see net-retry.ts) via a health-gated single retry
  // before giving up; it throws a truthful error when the server really is
  // unreachable. HTTP error statuses still fall through to the !res.ok
  // handling below unchanged. `opts.retry: false` (set by a handful of
  // non-idempotent callers below) still probes health for the error
  // message but never re-issues the request.
  const res = await fetchWithRecovery({ fetchImpl: fetch, base: BASE }, path, {
    ...init,
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${API_TOKEN}`,
      ...(init?.headers ?? {}),
    },
  }, opts);
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = (body && typeof body === "object" && "error" in body && body.error)
      ? String(body.error)
      : `${res.status} ${res.statusText}`;
    throw new ApiError(msg, res.status, body);
  }
  return body as T;
}

/** `j` for the routes whose callers read fields off the answer (bundle,
 *  `/claude-ext`): a 2xx whose body didn't parse as a JSON object (`j`
 *  resolves `null` for an unparsable one) is an answer the request lost on the
 *  way back, so it throws `ApiTransitError` — which the callers already word as
 *  "the connection dropped" and treat as "it may have run" — instead of
 *  letting one dereference `null` after a change that did commit. */
async function jObject<T extends object>(
  path: string,
  init?: RequestInit,
  opts?: { retry?: boolean },
): Promise<T> {
  const body = await j<unknown>(path, init, opts);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiTransitError(`request to ${path} returned an unreadable answer`);
  }
  return body as T;
}

/**
 * Run a request that is EXPECTED to block the core's main thread with the busy
 * banner suspended for its lifetime, so "Agetor is busy" never shows as a false
 * alarm: `compactDb` (VACUUM) and every request that opens a native Open panel
 * — Electrobun's `openFileDialog` is a synchronous FFI call, so the core is
 * blocked for as long as the user keeps the panel up (the server brackets
 * those calls with a `native file dialog` lag label for the same reason).
 */
export async function withCoreBusySuspended<T>(request: () => Promise<T>): Promise<T> {
  const release = suspendCoreBusy();
  try {
    return await request();
  } finally {
    release();
  }
}

export interface AppDefaults { home: string; cwd: string; dataDir: string }

/** One page of older task events, as returned by `GET /tasks/:id/events/page`
 *  (the "Load earlier" backward-paging cursor). Ascending order (oldest
 *  first), same shape as the SSE stream's events plus `id` — the real
 *  `run_events` row id, which the SSE stream never carries (see
 *  `TaskEventsReplayMeta`) but this paging route does, since it's exactly
 *  what the next `beforeId` needs. */
export interface TaskEventsPage {
  events: (RunEvent & { id: number })[];
  earliestId: number | null;
  hasMore: boolean;
}

/** One previously-sent message, as returned by
 *  `GET /tasks/:id/messages/history` — drives `MessageHistoryPicker`. Newest
 *  first, already coarsely deduped server-side (client still re-dedups after
 *  its own slash-command-XML/refs-block cleaning — see that component). */
export interface SentMessageItem {
  id: number;
  text: string;
  ts: number;
  taskId: string;
  taskTitle: string;
  project: string;
  agent: string;
}

export interface HarnessesPayload {
  harnesses: Harness[];
  statuses: HarnessStatus[];
  /** Harness account stacks (empty unless the user made one). */
  stacks?: HarnessStack[];
  /** Account-global limit cooldowns currently in force. */
  limitStates?: HarnessLimitState[];
  /** Account ids that have mirror records (a restore is possible). */
  mirrorRestorable?: string[];
}
export interface HarnessStacksPayload { stacks: HarnessStack[]; limitStates: HarnessLimitState[] }
export interface HarnessStackResult {
  stack: HarnessStack;
  warnings: HarnessStackWarning[];
  mirror: { copied: string[]; warnings: string[] };
}
/** One day × model row of an account's local token rollup. */
export interface AccountUsageDay {
  day: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  messageCount: number;
}
export interface AccountUsagePayload { configDir: string; days: AccountUsageDay[] }
export interface HarnessInput {
  id: string;
  kind: AgentKind;
  label: string;
  home: string | null;
  bin: string | null;
  env: Record<string, string>;
  /** Forward the profile's MCP servers to the harness (absent ⇒ on). */
  profileMcpServers?: boolean;
}

/** Body shape for `POST /agent-profiles` / `PATCH /agent-profiles/:id` — see
 *  `docs/plans/agent-profiles.md` §3 for the full contract. `harness` is a
 *  harness id (same semantics as `Task.agent` / `createTask`'s `agent`).
 *  `effort`/`mode` follow the task PATCH guard's null-clear-only philosophy;
 *  `skills` are bare names (no leading `/`), normalized server-side. */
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

/** Body for `POST /agent-profiles/:id/duplicate` — omitted fields are copied
 *  from the source; `copyTasks` also re-creates its live tasks on the copy. */
export interface DuplicateAgentProfileInput extends Partial<AgentProfileInput> {
  copyTasks?: boolean;
}

export interface DuplicateAgentProfileResult {
  profile: AgentProfile;
  copiedTasks: Task[];
  taskCopyErrors: { sourceTaskId: string; error: string }[];
}

export interface ClaudeSessionListItem {
  sessionId: string;
  configDir: string;
  cwd: string;
  title: string;
  gitBranch: string | null;
  liveBranch: string | null;
  branchMismatch: boolean;
  model: string | null;
  lastActivity: number;
  messageCount: number;
  liveness: "live" | "idle" | "unknown";
  liveHint: string | null;
  importable: boolean;
  blockedReason: "long-path" | "missing-folder" | "live" | "no-harness" | null;
  harnessId: string | null;
}

export interface ClaudeSessionList {
  sessions: ClaudeSessionListItem[];
  /** Oldest cached liveness probe behind the list; null when a config dir
   *  has none. See `CLAUDE_SESSIONS_LIVENESS_STALE_MS`. */
  livenessCheckedAt: number | null;
}

/** Whose terminals they are. */
export interface TerminalOwner {
  kind: "task" | "crew";
  id: string;
}
const terminalsOf = ({ kind, id }: TerminalOwner): string => `/${kind === "task" ? "tasks" : "crews"}/${encodeURIComponent(id)}/terminals`;

export const api = {
  defaults: () => j<AppDefaults>("/defaults"),
  info: () => j<{ version: string }>("/info"),
  /** Toggle the window's macOS "zoom" state. Wired up to double-click on
   *  the app bar (components/app-bar/AppBar.tsx) because Electrobun's drag region doesn't
   *  implement the native title-bar double-click gesture. */
  toggleWindowZoom: () =>
    j<{ ok: boolean; skipped?: string; maximized?: boolean }>("/window/toggle-zoom", { method: "POST" }),
  /** Windows/Linux app-bar caption buttons (the title bar is hidden). */
  minimizeWindow: () => j<{ ok: boolean }>("/window/minimize", { method: "POST" }),
  closeWindow: () => j<{ ok: boolean }>("/window/close", { method: "POST" }),
  /** Ask the main process to raise + focus the app window. A WKWebView's own
   *  `window.focus()` can't activate the host NSApplication, so every "bring
   *  agetor to front" affordance (toast clicks, etc.) has to round-trip
   *  through here instead. Best-effort UI polish: swallows failures behind a
   *  console.warn rather than throwing into a React event handler. */
  focusWindow: (): Promise<void> =>
    j<{ ok: true }>("/window/focus", { method: "POST" })
      .then(() => undefined)
      .catch((e) => { console.warn("[agetor] focusWindow failed", e); }),
  getUpdateStatus: () => j<UpdateSnapshot>("/updates/status"),
  checkForUpdate: () => j<UpdateSnapshot>("/updates/check", { method: "POST" }),
  applyUpdate: () => j<{ ok: true }>("/updates/apply", { method: "POST" }),
  listAgents: () => j<AgentStatus[]>("/agents"),
  /** `fresh` re-runs the login probes instead of reading their cache (an
   *  explicit "Check again"); the polls leave it off. */
  listHarnesses: (opts?: { fresh?: boolean }) =>
    j<HarnessesPayload>(opts?.fresh ? "/harnesses?fresh=1" : "/harnesses"),
  listHarnessStacks: () => j<HarnessStacksPayload>("/harness-stacks"),
  getHarnessStack: (id: string) =>
    j<{ stack: HarnessStack; limitStates: HarnessLimitState[] }>(`/harness-stacks/${encodeURIComponent(id)}`),
  /** `retry: false` — the core mirrors the primary's config inline before it
   *  answers, which can outlast the connection; a replay after a lost
   *  response would re-POST a stack that already exists ("already in another
   *  stack"). The editor reads the resulting `ApiTransitError` as "may have
   *  been saved" and reloads (`stackSaveFailure`). */
  createHarnessStack: (input: HarnessStackInput) =>
    j<HarnessStackResult>("/harness-stacks", { method: "POST", body: JSON.stringify(input) }, { retry: false }),
  /** `retry: false` for the same reason as `createHarnessStack`: a members
   *  change re-mirrors inline. */
  patchHarnessStack: (id: string, patch: Partial<HarnessStackInput>) =>
    j<HarnessStackResult>(`/harness-stacks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }, { retry: false }).catch((err: unknown) => {
      // `patch.expectedUpdatedAt` set and stale: surface the typed conflict.
      if (err instanceof ApiError && err.status === 409 && isStackChangedBody(err.body)) {
        throw new StackChangedApiError(err.message, err.body);
      }
      throw err;
    }),
  /** Swap history of one stack, newest first. `before` is the previous page's
   *  `nextCursor`. */
  getHarnessStackHistory: (id: string, opts: { limit?: number; before?: string | null } = {}) => {
    const qs = new URLSearchParams();
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    if (opts.before) qs.set("before", opts.before);
    const q = qs.toString();
    return j<HarnessSwapHistoryPage>(`/harness-stacks/${encodeURIComponent(id)}/history${q ? `?${q}` : ""}`);
  },
  /** Dry run of a stack save: what the mirror would add/update/remove. */
  previewHarnessMirror: (draft: {
    kind: HarnessStackInput["kind"];
    members: string[];
    mirrorMode?: HarnessStackInput["mirrorMode"];
    stackId?: string;
  }) =>
    j<MirrorPreview>("/harness-stacks/mirror-preview", { method: "POST", body: JSON.stringify(draft) }),
  /** Put an account's mirror backups back. `retry: false` — a replay after a
   *  lost response would run the restore twice. */
  restoreHarnessMirror: (id: string) =>
    j<MirrorRestoreResult>(`/harnesses/${encodeURIComponent(id)}/mirror-restore`, { method: "POST" }, { retry: false }),
  /** Clear an account's cooldown (all rows, or only `model`'s). */
  clearHarnessCooldown: (id: string, opts?: { model?: string | null; accountWideOnly?: boolean } | string) => {
    const o = typeof opts === "string" ? { model: opts } : opts ?? {};
    const qs = o.model ? `?model=${encodeURIComponent(o.model)}` : o.accountWideOnly ? "?scope=account" : "";
    return j<{ cleared: true; rearmed?: number; limitStates: HarnessLimitState[] }>(
      `/harnesses/${encodeURIComponent(id)}/limit-state${qs}`,
      { method: "DELETE" },
    );
  },
  /** Move a stacked task to its next account now (idle) or after the turn
   *  (live run). 409 refusals carry a `SwitchAccountRefusal` body on the
   *  thrown `ApiError`. `retry: false` — a replay could switch twice. */
  switchTaskAccount: (taskId: string) =>
    j<SwitchAccountResult>(`/tasks/${encodeURIComponent(taskId)}/switch-account`, { method: "POST" }, { retry: false }),
  cancelScheduledAccountSwitch: (taskId: string) =>
    j<{ task: Task; cancelled?: boolean }>(`/tasks/${encodeURIComponent(taskId)}/switch-account`, { method: "DELETE" }),
  deleteHarnessStack: (id: string) =>
    j<{ removed: true }>(`/harness-stacks/${encodeURIComponent(id)}`, { method: "DELETE" }),
  createHarness: (input: HarnessInput) =>
    j<Harness>("/harnesses", { method: "POST", body: JSON.stringify(input) }),
  /** A `home`/`env` edit that would drop the account's config-mirror records
   *  is refused with 409 `mirror-records` unless `confirmMirrorDrop` is set
   *  (`saveConfirmingMirrorDrop` in harness-edit-confirm.ts). */
  updateHarness: (
    id: string,
    patch: Partial<Omit<HarnessInput, "id" | "kind">> & { confirmMirrorDrop?: boolean },
  ) =>
    j<Harness>(`/harnesses/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteHarness: (id: string) =>
    j<void>(`/harnesses/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setHarnessEnabled: (id: string, enabled: boolean) =>
    j<Harness>(`/harnesses/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    }),
  getHarnessUsage: (id: string) =>
    j<HarnessUsage>(`/harnesses/${encodeURIComponent(id)}/usage`),
  /** Persisted quota/usage snapshots for every harness — seeds the topbar
   *  usage tracker on boot (`GET /usage`, distinct from `getHarnessUsage`
   *  above, which is unrelated task-count blast radius). Live updates
   *  arrive afterwards via the `harness_usage` `AppEvent` on
   *  `subscribeAppEvents`. */
  getAllUsage: () => j<HarnessQuota[]>("/usage"),
  /** Fetch one harness's quota. By default the fetch is forced, bypassing the
   *  poller's cadence floor (the manual Refresh button). `force: false` keeps
   *  the floor, so a fresh snapshot comes back as it is: the on-demand read
   *  the Harnesses panel makes when it opens. */
  refreshHarnessUsage: (id: string, opts?: { force?: boolean }) =>
    j<HarnessQuota>(
      `/harnesses/${encodeURIComponent(id)}/usage/refresh${opts?.force === false ? "?force=0" : ""}`,
      { method: "POST" },
    ),
  /** Claude config dirs with a logged-in account that no harness points at
   *  yet — the Add-harness picker's "use an existing account" entries. */
  discoverAccounts: () => j<{ accounts: DiscoveredAccount[] }>("/harness-discovery"),
  /** Daily per-model token rollup for a claude-code harness's account. */
  getAccountUsage: (id: string) =>
    j<AccountUsagePayload>(`/harnesses/${encodeURIComponent(id)}/account-usage`),
  openHarnessTerminal: (id: string) =>
    j<{ ok: true }>(`/harnesses/${encodeURIComponent(id)}/open-terminal`, {
      method: "POST",
    }),
  listSavedPrompts: () => j<SavedPrompt[]>("/saved-prompts"),
  createSavedPrompt: (input: { name: string; content: string }) =>
    j<SavedPrompt>("/saved-prompts", { method: "POST", body: JSON.stringify(input) }),
  updateSavedPrompt: (id: string, patch: { name?: string; content?: string }) =>
    j<SavedPrompt>(`/saved-prompts/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteSavedPrompt: (id: string) =>
    j<{ ok: true }>(`/saved-prompts/${encodeURIComponent(id)}`, { method: "DELETE" }),
  listAgentProfiles: () => j<AgentProfile[]>("/agent-profiles"),
  getAgentProfile: (id: string) => j<AgentProfile>(`/agent-profiles/${encodeURIComponent(id)}`),
  createAgentProfile: (input: AgentProfileInput) =>
    j<AgentProfile>("/agent-profiles", { method: "POST", body: JSON.stringify(input) }),
  duplicateAgentProfile: (id: string, input: DuplicateAgentProfileInput) =>
    // retry: false — a replay would create another copy.
    j<DuplicateAgentProfileResult>(
      `/agent-profiles/${encodeURIComponent(id)}/duplicate`,
      { method: "POST", body: JSON.stringify(input) },
      { retry: false },
    ),
  updateAgentProfile: (id: string, patch: Partial<AgentProfileInput>) =>
    j<AgentProfile>(`/agent-profiles/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteAgentProfile: (id: string) =>
    j<void>(`/agent-profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** Detach a task from its bound agent profile — the values it copied stay
   *  on the task row, but the four dropdowns (+ speed, cursor max) unlock.
   *  404 unknown task, 409 archived. */
  detachTaskAgentProfile: (taskId: string) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/agent-profile`, { method: "DELETE" }),
  /** Remove one repository from a multi-repository task (issue #291): its
   *  clean checkout is detached, its branch is kept. 404 unknown task or
   *  repository; 409 `{error, code}` when refused (`running`,
   *  `last-repository`, `dirty`, `not-multi`, `pipeline-step`, `detach-failed`) — the
   *  thrown `ApiError` carries the core's message. `retry: false`: a replay
   *  after a lost answer would 404 on the repository it already removed. */
  removeTaskRepository: async (taskId: string, name: string): Promise<Task> =>
    (await j<{ task: Task }>(
      `/tasks/${encodeURIComponent(taskId)}/repositories/${encodeURIComponent(name)}`,
      { method: "DELETE" },
      { retry: false },
    )).task,
  listPipelines: () => j<Pipeline[]>("/pipelines"),
  getPipeline: (id: string) => j<Pipeline>(`/pipelines/${encodeURIComponent(id)}`),
  createPipeline: (input: PipelineInput) =>
    // retry: false — a replay would create a duplicate pipeline (409 on
    // the name clash it collides with, but no reason to risk it).
    j<Pipeline>("/pipelines", { method: "POST", body: JSON.stringify(input) }, { retry: false }),
  updatePipeline: (id: string, patch: Partial<PipelineInput>) =>
    j<Pipeline>(`/pipelines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deletePipeline: (id: string) =>
    j<void>(`/pipelines/${encodeURIComponent(id)}`, { method: "DELETE" }, { retry: false }),
  // ── v2 projects ("crews" in code, docs/architecture/crews.md) ──
  listCrews: () => j<Crew[]>("/crews"),
  getCrew: (id: string) => j<Crew>(`/crews/${encodeURIComponent(id)}`),
  createCrew: (input: CrewInput) =>
    // retry: false, as for pipelines: a replay would hit its own name.
    j<Crew>("/crews", { method: "POST", body: JSON.stringify(input) }, { retry: false }),
  updateCrew: (id: string, patch: CrewPatch) =>
    j<Crew>(`/crews/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteCrew: (id: string) =>
    j<void>(`/crews/${encodeURIComponent(id)}`, { method: "DELETE" }, { retry: false }),
  /** Make a note of a project, or write it again. */
  writeCrewNote: (id: string, noteId: string, text: string) =>
    j<CrewNote>(`/crews/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, { method: "PUT", body: JSON.stringify({ text }) }),
  deleteCrewNote: (id: string, noteId: string) =>
    j<void>(`/crews/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`, { method: "DELETE" }, { retry: false }),
  /** The project's orchestrator, made now when it has none, with `choice` applied while it has never run. */
  openCrewLead: (id: string, choice: { agent?: string; model?: string; effort?: string | null } = {}) =>
    j<Task>(`/crews/${encodeURIComponent(id)}/lead`, { method: "POST", body: JSON.stringify(choice) }),
  /** Go on now with what the orchestrator waits to do until an account has quota again. Never retried: it starts a turn. */
  retryCrewLead: (id: string) => j<Task>(`/crews/${encodeURIComponent(id)}/lead/retry`, { method: "POST" }, { retry: false }),
  /** Stop all: end every task of a project; its orchestrator rests until the user writes to it. */
  stopCrew: (id: string) => j<{ stopped: number }>(`/crews/${encodeURIComponent(id)}/stop`, { method: "POST" }, { retry: false }),
  /** Trust texts from outside that the project's orchestrator read (`Crew.outside`). */
  trustCrewOutside: (id: string, what: { ids?: string[]; authors?: string[] }) =>
    j<Crew>(`/crews/${encodeURIComponent(id)}/trust`, { method: "POST", body: JSON.stringify(what) }, { retry: false }),
  /** Say yes or no to something its orchestrator wants to do with a task (`Crew.actions`). */
  decideCrewAction: (id: string, actionId: string, decision: { allow: boolean; text?: string; always?: boolean }) =>
    j<Crew>(`/crews/${encodeURIComponent(id)}/actions/${encodeURIComponent(actionId)}`, { method: "POST", body: JSON.stringify(decision) }, { retry: false }),
  /** A message to the project's orchestrator. Never retried: a replay would send it twice. */
  sendCrewMessage: (id: string, text: string, opts: { typed?: boolean } = {}) =>
    j<{ ok: true; taskId: string; runId: string; pending?: true; unresolvedRefs?: string[] }>(
      `/crews/${encodeURIComponent(id)}/messages`,
      { method: "POST", body: JSON.stringify(opts.typed ? { text, typed: true } : { text }) },
      { retry: false },
    ),
  // ── Agents + Pipelines bundle (docs/plans/agents-pipelines-import-export.md K4) ──
  /** The canonical bundle text for a selection, plus its counts and
   *  export-time warnings. Read-only, so a replay is harmless. */
  exportBundle: (selection: BundleSelection) =>
    jObject<BundleExportResponse>("/bundle/export", { method: "POST", body: JSON.stringify(selection) }),
  /** Save the export to ~/Downloads (revealed in Finder) or a folder picked
   *  in the native panel. `retry: false` — a replay would write a second,
   *  numbered copy (or open a second panel). Only the folder target opens a
   *  panel, so only it suspends the busy banner. */
  saveBundle: (selection: BundleSelection, target: "downloads" | "folder") => {
    const request = () =>
      jObject<BundleSaveResponse>(
        "/bundle/export/save",
        { method: "POST", body: JSON.stringify({ ...selection, target }) },
        { retry: false },
      );
    return target === "folder" ? withCoreBusySuspended(request) : request();
  },
  /** Choose file: the native Open panel, filtered to .json. `retry: false` —
   *  a replay would open the panel twice. */
  pickBundleFile: () =>
    withCoreBusySuspended(() =>
      jObject<BundlePickResponse>("/bundle/pick-file", { method: "POST", body: "{}" }, { retry: false }),
    ),
  /** Dry run: what importing `text` would create, rename and bind. `signal`
   *  lets the import dialog drop a preview it no longer wants (the dialog
   *  closed or got new text) instead of waiting for it to land. */
  previewBundleImport: (text: string, options: BundleImportOptions, signal?: AbortSignal) =>
    jObject<BundleImportPlan>("/bundle/import/preview", { method: "POST", body: JSON.stringify({ text, options }), signal }),
  /** Commit an import — all or nothing. 409 `{ error, plan }` when blocked,
   *  or when the re-plan no longer matches the previewed `planFingerprint`.
   *  `retry: false` — a replay after a lost response would import twice. */
  importBundle: (text: string, options: BundleImportOptions, planFingerprint: string) =>
    jObject<BundleImportResponse>(
      "/bundle/import",
      { method: "POST", body: JSON.stringify({ text, options, planFingerprint }) },
      { retry: false },
    ),
  /** A pipeline TASK's live run: the parent task plus every hidden task
   *  belonging to it (`GET /tasks/:id/pipeline`) — what `PipelineRunView`
   *  needs in one round-trip. `steps` holds the step tasks and, beside them,
   *  the helper tasks they delegated to (`helperOfTaskId` set,
   *  `pipelineStepId` null). 404 unknown task, 400 the task isn't a pipeline
   *  task. */
  getPipelineRun: (taskId: string) =>
    j<{ task: Task; steps: Task[] }>(`/tasks/${encodeURIComponent(taskId)}/pipeline`),
  /** Manually advance a blocked (or just-settled) pipeline execution: start
   *  `nextStepIds`, or `null` to finish the run here. `handoff` seeds the
   *  synthetic handoff recorded for this manual transition (e.g. a
   *  free-text purpose/summary typed in the Advance form); `fromTaskId`
   *  disambiguates which blocked execution is being advanced when more than
   *  one is blocked at once. `retry: false` — a replay would double-start
   *  the next step(s). */
  advancePipeline: (
    taskId: string,
    body: { nextStepIds: string[] | null; handoff?: Partial<Handoff>; fromTaskId?: string },
  ) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/pipeline/advance`, {
      method: "POST",
      body: JSON.stringify(body),
    }, { retry: false }),
  /** Decide a pending human gate — `accept` continues through its outgoing
   *  edges (comment optional), `return` re-runs the gate's sole incoming
   *  source (comment required, `mode` fresh by default). `stepId` + `seq`
   *  identify the gate. `retry: false` — a replay would double-launch. */
  reviewPipeline: (
    taskId: string,
    body: {
      stepId: string;
      seq: number;
      decision: "accept" | "return";
      comment?: string;
      nextStepIds?: string[];
      mode?: "fresh" | "resume";
    },
  ) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/pipeline/review`, {
      method: "POST",
      body: JSON.stringify(body),
    }, { retry: false }),
  /** Retry the pipeline's current blocked/cancelled execution. `taskId`
   *  disambiguates which blocked step task to retry when several are
   *  blocked at once; omit to retry the run's only/most-recent block.
   *  `retry: false` — a replay would double-spawn the retry. */
  retryPipeline: (taskId: string, body?: { taskId?: string }) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/pipeline/retry`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }, { retry: false }),
  /** Stop every active execution of a pipeline run and return the parent
   *  task to `ready` (state `cancelled`) — mirrors Stop on an ordinary
   *  task. `retry: false` to match every other cancel-shaped mutation. */
  cancelPipeline: (taskId: string) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/pipeline/cancel`, { method: "POST" }, { retry: false }),
  /** Restart a finished pipeline run (`done`/`cancelled`/`blocked`) from its
   *  start step, discarding the prior run's history — a fresh execution of
   *  the same parent task. Mirrors `startPipelineRun`'s own return shape
   *  (same as `/tasks/:id/start`'s bounded-spawn-await shape, item 16) —
   *  NOT a `Task`: the route hands back the server result verbatim.
   *  `retry: false` to match every other run-mutating pipeline route. */
  restartPipeline: (taskId: string) =>
    j<{ runId: string; pending?: true }>(`/tasks/${encodeURIComponent(taskId)}/pipeline/restart`, { method: "POST" }, { retry: false }),
  listAgentModels: () => j<AgentModelMap>("/agent-models"),
  /** Per-harness model catalog (fx account-scoped, one entry per enabled
   *  harness) — see `HarnessModelMap`. */
  listHarnessModels: () => j<HarnessModelMap>("/agent-models/harnesses"),
  /** Force a fresh discovery probe. Omit `harnessId` to refresh every
   *  enabled harness; pass one to refresh just that harness (the picker's
   *  manual ↻ button). Always returns the unchanged kind-level map — refetch
   *  `listHarnessModels()` separately for the per-harness view. */
  refreshAgentModels: (harnessId?: string) =>
    j<AgentModelMap>(
      harnessId ? `/agent-models?harness=${encodeURIComponent(harnessId)}` : "/agent-models",
      { method: "POST" },
    ),
  listProjects: () => j<Project[]>("/projects"),
  /** Resolve a selected path to its git top-level (issue #291) — used by the
   *  Select Projects dialog to dedupe a selection by repository root. */
  getProjectRepoRoot: (path: string) =>
    j<{ root: string }>(`/projects/repo-root?path=${encodeURIComponent(path)}`),
  /** The native folder panel; registers the pick as a project. */
  pickProject: (startingFolder?: string) =>
    withCoreBusySuspended(() =>
      j<{ project: Project | null }>("/projects/pick", {
        method: "POST",
        body: JSON.stringify({ startingFolder }),
      }),
    ),
  deleteProject: (p: string) =>
    j<void>("/projects", { method: "DELETE", body: JSON.stringify({ path: p }) }),
  cloneProject: (input: {
    url: string;
    provider?: GitProvider;
    dest?: string;
    eli5?: boolean;
    agent?: string;
    mode?: string;
    model?: string;
    effort?: string | null;
    speed?: Speed;
    maxMode?: boolean;
    agentProfileId?: string;
    /** Client-minted uuid so the caller can subscribe to this clone's
     *  `clone_progress` AppEvents (via `subscribeCloneProgress`) BEFORE
     *  awaiting this call, and so `cancelClone` can name the right one.
     *  The server mints its own when omitted and echoes it back either way. */
    cloneId?: string;
  }) =>
    // retry: false — a replay after a lost response would re-enter the route
    // against a destination the first attempt already filled (502 "already
    // exists") while that clone and its explainer task are live, or race a
    // second `git clone` into the same directory.
    j<{ project: Project; provider: GitProvider; eli5TaskId: string | null; eli5Error: string | null; cloneId: string }>(
      "/projects/clone",
      { method: "POST", body: JSON.stringify(input) },
      { retry: false },
    ),
  /** Kill the in-flight `git clone` behind `cloneId` (the id passed to, or
   *  echoed back by, `cloneProject`). Resolves `{ ok: true }` on success; the
   *  held `cloneProject` call then rejects with an `ApiError` whose
   *  `.status === 409` and whose `.body` carries `{ cancelled: true }` —
   *  `CloneProjectDialog` checks that shape to tell a user-initiated cancel
   *  apart from a real clone failure. Throws (`ApiError`, `.status === 404`)
   *  when nothing was in flight for that id — the clone may have just
   *  finished on its own, which callers should treat as a benign race, not
   *  a failure to report. */
  cancelClone: (cloneId: string) =>
    j<{ ok: true }>(`/projects/clone/${encodeURIComponent(cloneId)}`, { method: "DELETE" }),
  /** Per-project branch nomenclature. GET resolves to built-in defaults when the
   *  project has no stored config, so the form always gets a usable shape. */
  getProjectBranchConfig: (p: string) =>
    j<BranchNamingConfig>(`/projects/settings?path=${encodeURIComponent(p)}`),
  setProjectBranchConfig: (p: string, config: BranchNamingConfig) =>
    j<Project>("/projects/settings", {
      method: "PUT",
      body: JSON.stringify({ path: p, config }),
    }),
  /** Open a native file/folder picker and return the chosen references.
   *  WKWebView never exposes `File.path`, so this native panel is the only
   *  reliable way to turn a user pick into an absolute path. Returns `[]` on
   *  cancel. `isDirectory` follows `mode`. */
  pickRefs: (mode: "files" | "folder", startingFolder?: string) =>
    withCoreBusySuspended(() =>
      j<{ refs: TaskReference[] }>("/refs/pick", {
        method: "POST",
        body: JSON.stringify({ mode, startingFolder }),
      }),
    ).then((r) => r.refs),
  /** Resolve absolute paths (pulled from a drag/drop's file:// URLs) into
   *  references — the server stats each for directory-ness and drops any
   *  that no longer exist. */
  resolveRefs: (paths: string[]) =>
    j<{ refs: TaskReference[] }>("/refs/resolve", {
      method: "POST",
      body: JSON.stringify({ paths }),
    }).then((r) => r.refs),
  /** `resolveRefs` for the `file://` paths of the user's OWN drop or paste
   *  (`capture-refs` rung 1, and nothing else): the same stat, plus
   *  `previewTwins: true`, which asks the core to also write a preview twin of
   *  each image so its thumbnail survives macOS's privacy block on the folder
   *  (docs/architecture/security.md, "Preview twins"). `names` are the basenames
   *  of the `File`s the same drop/paste carried; the core twins only a path one
   *  of them vouches for, so a `file://` line in dragged text (agent output)
   *  can't make it copy a file the user never dropped. Every other caller of
   *  `/refs/resolve` names agent-chosen paths and must keep using
   *  `resolveRefs`, which never sends the flag. */
  resolveCapturedRefs: (paths: string[], names: string[]) =>
    j<{ refs: TaskReference[] }>("/refs/resolve", {
      method: "POST",
      body: JSON.stringify({ paths, names, previewTwins: true }),
    }).then((r) => r.refs),
  /** Recover the real paths of the drag/drop that just ended, off the macOS
   *  drag pasteboard — WKWebView exposes no `file://` URLs on a drop, so this
   *  is the fallback for non-image files/folders dragged from Finder. The
   *  server stats each (directory-ness correct, nonexistent dropped).
   *  `names` are the basenames of the `File`s the drop carried; the core
   *  writes preview twins only for non-uploadable images those names vouch
   *  for, so a drag pasteboard an agent rewrote mid-drag can't make it copy a
   *  file the user never dropped. */
  dragRefs: (names: string[]) =>
    j<{ refs: TaskReference[] }>("/refs/drag", {
      method: "POST",
      body: JSON.stringify({ names }),
    }).then((r) => r.refs),
  listBranches: (dir: string) =>
    j<BranchInfo[]>(`/projects/branches?path=${encodeURIComponent(dir)}`),
  /** `git fetch --all --prune` on the project so newly pushed remote branches
   *  show up in the branch picker. Resolves once the fetch completes; the
   *  caller re-lists branches afterwards. */
  gitFetch: (dir: string) =>
    j<{ ok: true }>("/projects/fetch", {
      method: "POST",
      body: JSON.stringify({ path: dir }),
    }),
  /** Fast-forward a single local `branch` to its upstream (the picker's Git Pull
   *  button). The caller re-lists branches afterwards so the behind indicator
   *  refreshes. Rejects (ApiError) on divergence, missing upstream, or network
   *  failure — the git stderr rides along as the error message. */
  gitPull: (dir: string, branch: string) =>
    j<{ ok: true }>("/projects/pull", {
      method: "POST",
      body: JSON.stringify({ path: dir, branch }),
    }),
  /** Push a local `branch` to its remote and set upstream (the New PR composer's
   *  Push button) so a local-only branch can be opened as a pull request.
   *  Rejects (ApiError) on a rejected push, missing remote, or network failure —
   *  the git stderr rides along as the error message. */
  gitPush: (dir: string, branch: string) =>
    j<{ ok: true; remote?: string }>("/projects/push", {
      method: "POST",
      body: JSON.stringify({ path: dir, branch }),
    }),
  listGitHubItems: (input: {
    path: string;
    kind: GitHubItemKind;
    state: GitHubItemState;
    query?: string;
    labels?: string[];
    assignee?: string;
    createdByMe?: boolean;
    assignedToMe?: boolean;
    reviewRequested?: boolean;
    searchQuery?: string;
    page?: number;
    sort?: "created" | "updated" | "comments";
    direction?: "asc" | "desc";
  }) => {
    const q = new URLSearchParams({
      path: input.path,
      kind: input.kind,
      state: input.state,
    });
    if (input.query) q.set("q", input.query);
    if (input.labels && input.labels.length > 0) q.set("labels", input.labels.join(","));
    if (input.assignee) q.set("assignee", input.assignee);
    if (input.createdByMe) q.set("createdByMe", "1");
    if (input.assignedToMe) q.set("assignedToMe", "1");
    if (input.reviewRequested) q.set("reviewRequested", "1");
    if (input.searchQuery) q.set("searchQuery", input.searchQuery);
    if (input.page) q.set("page", String(input.page));
    if (input.sort) q.set("sort", input.sort);
    if (input.direction) q.set("direction", input.direction);
    return j<GitHubListResult>(`/github/items?${q.toString()}`);
  },
  /** Multi-repo aggregation (G8/F15) — "All repositories" in the GitHub
   *  dialog. Same filters as `listGitHubItems`, fanned out server-side across
   *  every path with a GitHub remote and merged into one list; each item
   *  carries its own repo's path as `sourcePath`. `page`/"Load more" aren't
   *  supported — the aggregate result always covers the first page per repo. */
  listGitHubItemsAcrossRepos: (input: {
    paths: string[];
    kind: GitHubItemKind;
    state: GitHubItemState;
    query?: string;
    labels?: string[];
    assignee?: string;
    createdByMe?: boolean;
    assignedToMe?: boolean;
    reviewRequested?: boolean;
    searchQuery?: string;
    sort?: "created" | "updated" | "comments";
    direction?: "asc" | "desc";
  }) =>
    j<GitHubListResult>("/github/items-aggregate", {
      method: "POST",
      body: JSON.stringify({
        paths: input.paths,
        kind: input.kind,
        state: input.state,
        q: input.query,
        labels: input.labels,
        assignee: input.assignee,
        createdByMe: input.createdByMe,
        assignedToMe: input.assignedToMe,
        reviewRequested: input.reviewRequested,
        searchQuery: input.searchQuery,
        sort: input.sort,
        direction: input.direction,
      }),
    }),
  getGitHubRepoPermissions: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<{ ok: true } & GitHubRepoPermissions>(`/github/repo-permissions?${q.toString()}`);
  },
  getGitHubPullDiff: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<TaskDiff>(`/github/pull-diff?${q.toString()}`);
  },
  getGitHubPullDetail: (path: string, number: number) => {
    const q = new URLSearchParams({ path, number: String(number) });
    return j<{ ok: true; item: GitHubListItem }>(`/github/pull-detail?${q.toString()}`);
  },
  /** A single issue plus its full comment thread — powers every "create a
   *  task from this issue" entry point (dialog, New Task form paste-URL).
   *  `opts.includeComments: false` (the "View issue" prefill's use case, which
   *  only needs the item) appends `includeComments=false` to skip the
   *  server's comments fetch; omitted (the default `true`) sends no query
   *  param at all, matching every other optional-flag param in this file. */
  getGitHubIssueThread: (path: string, number: number, opts?: { includeComments?: boolean }) => {
    const q = new URLSearchParams({ path, number: String(number) });
    if (opts?.includeComments === false) q.set("includeComments", "false");
    return j<{ ok: true } & GitHubIssueThreadResult>(`/github/issue-thread?${q.toString()}`);
  },
  getGitHubPullChecks: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubChecksResult>(`/github/pull-checks?${q.toString()}`);
  },
  getGitHubPullMergeability: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubPullMergeability>(`/github/pull-mergeability?${q.toString()}`);
  },
  updateGitHubPullBranch: (input: { path: string; number: number }) =>
    j<{ ok: true; message?: string }>("/github/pull-update-branch", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reopenGitHubPull: (input: { path: string; number: number }) =>
    j<{ ok: true; message?: string; item: GitHubListResult["items"][number] }>("/github/pull-reopen", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubPullDraft: (input: { path: string; number: number; draft: boolean }) =>
    j<{ ok: true; draft: boolean; message?: string }>("/github/pull-draft", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubPullAutoMerge: (input: { path: string; number: number; enable: boolean; mergeMethod?: GitHubPullMergeMethod }) =>
    j<{ ok: true; autoMergeEnabled: boolean; message?: string }>("/github/pull-auto-merge", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubPullCommits: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubPullCommitsResult>(`/github/pull-commits?${q.toString()}`);
  },
  getGitHubPullLinkedIssues: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubLinkedIssuesResult>(`/github/pull-linked-issues?${q.toString()}`);
  },
  getGitHubPullDefaults: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubPullDefaultsResult>(`/github/pull-defaults?${q.toString()}`);
  },
  // Create-all-PRs facts for one repository: its forge identity, remotes,
  // default branch, remote branch list, whether each `heads` entry exists on
  // the remote, and whether the task's stored base is stale (docs/architecture/multi-repo-tasks.md).
  getPullTargets: (input: {
    path: string;
    heads: string[];
    storedBase?: string | null;
    storedBaseSha?: string | null;
    liveHead?: string | null;
    /** `false` skips the forge branch listing (existence is then looked up by name). */
    listBranches?: boolean;
  }) => {
    const q = new URLSearchParams({ path: input.path });
    for (const head of input.heads) q.append("head", head);
    if (input.listBranches === false) q.set("branches", "none");
    if (input.storedBase) q.set("storedBase", input.storedBase);
    if (input.storedBaseSha) q.set("storedBaseSha", input.storedBaseSha);
    if (input.liveHead) q.set("liveHead", input.liveHead);
    return j<PullTargetsResult & { ok: true }>(`/github/pull-targets?${q.toString()}`);
  },
  // `kind` ("pulls"|"issues") lets GitLab/Bitbucket route to the right
  // notes/comments endpoint (their APIs split MR/PR comments from issue
  // comments, unlike GitHub's single endpoint) — see git-host.ts's
  // `ListCommentsInput` doc comment. Optional/additive: omitted, the server
  // defaults to "pulls" (GitHub ignores it entirely).
  listGitHubComments: (input: { path: string; number: number; kind?: GitHubItemKind }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    if (input.kind) q.set("kind", input.kind);
    return j<GitHubCommentsResult>(`/github/comments?${q.toString()}`);
  },
  createGitHubComment: (input: { path: string; number: number; body: string; kind?: GitHubItemKind }) =>
    // retry: false — a replay would post a duplicate PR/issue comment.
    j<{ comment: GitHubComment }>("/github/comments", {
      method: "POST",
      body: JSON.stringify(input),
    }, { retry: false }),
  getGitHubViewer: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<{ ok: true; login: string }>(`/github/viewer?${q.toString()}`);
  },
  // Provider detection (T4, docs/plans/multi-provider-git-modal.md) — call
  // before the other GitHub* helpers to learn which provider (GitHub/GitLab/
  // Bitbucket) a project's git remote resolves to.
  getProviderInfo: (path: string) => {
    const q = new URLSearchParams({ path });
    return j<{ ok: true; provider: GitProvider; owner: string; name: string; host: string; remoteHost: string; webHost?: string }>(
      `/github/provider-info?${q.toString()}`,
    );
  },
  listGitHubLabels: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubLabelsResult>(`/github/labels?${q.toString()}`);
  },
  createGitHubLabel: (input: { path: string; name: string; color: string; description?: string }) =>
    j<{ ok: true; label: GitHubRepoLabel }>("/github/labels", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateGitHubLabel: (input: { path: string; name: string; newName?: string; color?: string; description?: string }) =>
    j<{ ok: true; label: GitHubRepoLabel }>("/github/label-update", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubLabel: (input: { path: string; name: string }) =>
    j<{ ok: true; message?: string }>("/github/label-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubAssignees: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubAssigneesResult>(`/github/assignees?${q.toString()}`);
  },
  listGitHubMilestones: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubMilestonesResult>(`/github/milestones?${q.toString()}`);
  },
  createGitHubMilestone: (input: { path: string; title: string; description?: string; dueOn?: string }) =>
    j<{ ok: true; milestone: GitHubRepoMilestone }>("/github/milestones", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateGitHubMilestone: (input: {
    path: string;
    number: number;
    title?: string;
    description?: string;
    dueOn?: string | null;
    state?: "open" | "closed";
  }) =>
    j<{ ok: true; milestone: GitHubRepoMilestone }>("/github/milestone-update", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubMilestone: (input: { path: string; number: number }) =>
    j<{ ok: true; message?: string }>("/github/milestone-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubReleases: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubReleasesResult>(`/github/releases?${q.toString()}`);
  },
  createGitHubRelease: (input: {
    path: string;
    tagName: string;
    name?: string;
    body?: string;
    draft?: boolean;
    prerelease?: boolean;
    targetCommitish?: string;
  }) =>
    j<{ ok: true; release: GitHubRelease }>("/github/releases", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateGitHubRelease: (input: {
    path: string;
    id: number;
    name?: string;
    body?: string;
    draft?: boolean;
    prerelease?: boolean;
    tagName?: string;
  }) =>
    j<{ ok: true; release: GitHubRelease }>("/github/release-update", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubRelease: (input: { path: string; id: number }) =>
    j<{ ok: true; message?: string }>("/github/release-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubTags: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubTagsResult>(`/github/tags?${q.toString()}`);
  },
  listGitHubWorkflowRuns: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubWorkflowRunsResult>(`/github/workflow-runs?${q.toString()}`);
  },
  listGitHubWorkflows: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubWorkflowsResult>(`/github/workflows?${q.toString()}`);
  },
  rerunGitHubWorkflowRun: (input: { path: string; runId: number; failedOnly?: boolean }) =>
    j<{ ok: true; message: string }>("/github/workflow-rerun", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  cancelGitHubWorkflowRun: (input: { path: string; runId: number }) =>
    j<{ ok: true; message: string }>("/github/workflow-cancel", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  dispatchGitHubWorkflow: (input: { path: string; workflowId: number; ref: string; inputs?: Record<string, string> }) =>
    j<{ ok: true; message: string }>("/github/workflow-dispatch", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getGitHubCommitStatus: (input: { path: string; ref: string }) => {
    const q = new URLSearchParams({ path: input.path, ref: input.ref });
    return j<GitHubCommitStatusResult>(`/github/commit-status?${q.toString()}`);
  },
  updateGitHubComment: (input: { path: string; commentId: number; kind: "issue" | "review"; body: string }) =>
    j<{ ok: true; comment: GitHubComment }>("/github/comment-update", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubComment: (input: { path: string; commentId: number; kind: "issue" | "review" }) =>
    j<{ ok: true; message?: string }>("/github/comment-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createGitHubPullLineComment: (input: {
    path: string;
    number: number;
    body: string;
    filePath: string;
    line: number;
    side: "LEFT" | "RIGHT";
  }) =>
    j<{ comment: GitHubPullLineComment }>("/github/pull-line-comment", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubPullReviewComments: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubPullReviewCommentsResult>(`/github/pull-review-comments?${q.toString()}`);
  },
  listGitHubPullReviews: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubPullReviewsResult>(`/github/pull-reviews?${q.toString()}`);
  },
  getGitHubPullReviewThreads: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({
      path: input.path,
      number: String(input.number),
    });
    return j<GitHubPullReviewThreadsResult>(`/github/pull-review-threads?${q.toString()}`);
  },
  setGitHubReviewThreadResolved: (input: { path: string; threadId: string; resolved: boolean }) =>
    j<{ ok: true; resolved: boolean; message?: string }>("/github/review-thread-resolve", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  replyGitHubPullLineComment: (input: { path: string; number: number; commentId: number; body: string }) =>
    j<{ comment: GitHubPullLineComment }>("/github/pull-line-comment-reply", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  reviewGitHubPull: (input: {
    path: string;
    number: number;
    event: GitHubPullReviewEvent;
    body?: string;
    comments?: { path: string; line: number; side: "LEFT" | "RIGHT"; body: string }[];
  }) =>
    j<{ ok: true; message?: string }>("/github/pull-review", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  mergeGitHubPull: (input: {
    path: string;
    number: number;
    method: GitHubPullMergeMethod;
    title?: string;
    message?: string;
  }) =>
    j<GitHubPullMergeResult>("/github/pull-merge", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  closeGitHubPull: (input: { path: string; number: number; comment?: string }) =>
    j<{ ok: true; message?: string; item?: GitHubListResult["items"][number]; commentPosted?: boolean }>("/github/pull-close", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createGitHubPull: (input: {
    path: string;
    title: string;
    head: string;
    base: string;
    body?: string;
    draft?: boolean;
    reviewers?: string[];
    /** When set, the server appends the created PR to this task's `prs`
     *  atomically with creation — see `Task.prs`. */
    taskId?: string;
  }) =>
    // `retry: false`: creating a PR is not idempotent, so a dropped response
    // must never re-send it. A forge's "already exists" answer arrives as an
    // `ApiError` whose `body` carries `code: "already-exists"` and, when the
    // forge's own lookup found it, `existingUrl` (read by `alreadyOpenOf`).
    j<{ ok: true; message?: string; item: GitHubListResult["items"][number] }>("/github/pull-create", {
      method: "POST",
      body: JSON.stringify(input),
    }, { retry: false }),
  createGitHubIssue: (input: {
    path: string;
    title: string;
    body?: string;
    labels?: string[];
    assignees?: string[];
    milestone?: number | null;
  }) =>
    j<{ ok: true; message?: string; item: GitHubListResult["items"][number] }>("/github/issue-create", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateGitHubIssue: (input: {
    path: string;
    number: number;
    kind?: GitHubItemKind;
    title?: string;
    body?: string;
    state?: "open" | "closed";
    labels?: string[];
    assignees?: string[];
    milestone?: number | null;
  }) =>
    j<{ ok: true; message?: string; item: GitHubListResult["items"][number] }>("/github/issue-update", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubIssueLock: (input: { path: string; number: number; locked: boolean; lockReason?: string }) =>
    j<{ ok: true; locked: boolean; message?: string }>("/github/issue-lock", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubIssuePinned: (input: { path: string; number: number; pinned: boolean }) =>
    j<{ ok: true; pinned: boolean; message?: string }>("/github/issue-pin", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getGitHubIssuePinned: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({ path: input.path, number: String(input.number) });
    return j<{ ok: true; pinned: boolean }>(`/github/issue-pinned?${q.toString()}`);
  },
  listGitHubSubIssues: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({ path: input.path, number: String(input.number) });
    return j<GitHubSubIssuesResult>(`/github/sub-issues?${q.toString()}`);
  },
  addGitHubSubIssue: (input: { path: string; number: number; childNumber: number }) =>
    j<{ ok: true; subIssue: GitHubSubIssue; message?: string }>("/github/sub-issue-add", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  removeGitHubSubIssue: (input: { path: string; number: number; childId: number }) =>
    j<{ ok: true; message?: string }>("/github/sub-issue-remove", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  transferGitHubIssue: (input: { path: string; number: number; targetRepo: string }) =>
    j<{ ok: true; url: string; message?: string }>("/github/issue-transfer", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubProjectsV2: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubProjectsV2Result>(`/github/projects?${q.toString()}`);
  },
  getGitHubProjectItems: (input: { path: string; projectId: string }) => {
    const q = new URLSearchParams({ path: input.path, projectId: input.projectId });
    return j<GitHubProjectItemsResult>(`/github/project-items?${q.toString()}`);
  },
  addGitHubProjectItem: (input: { path: string; projectId: string; contentNumber: number; contentKind: "issue" | "pr" }) =>
    j<{ ok: true; itemId: string }>("/github/project-item-add", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  removeGitHubProjectItem: (input: { path: string; projectId: string; itemId: string }) =>
    j<{ ok: true; message?: string }>("/github/project-item-remove", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubProjectItemStatus: (input: { path: string; projectId: string; itemId: string; fieldId: string; optionId: string }) =>
    j<{ ok: true; message?: string }>("/github/project-item-status", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubDiscussions: (input: { path: string }) => {
    const q = new URLSearchParams({ path: input.path });
    return j<GitHubDiscussionsResult>(`/github/discussions?${q.toString()}`);
  },
  getGitHubDiscussion: (input: { path: string; number: number }) => {
    const q = new URLSearchParams({ path: input.path, number: String(input.number) });
    return j<{ ok: true; detail: GitHubDiscussionDetail }>(`/github/discussion?${q.toString()}`);
  },
  createGitHubDiscussion: (input: { path: string; categoryId: string; title: string; body: string }) =>
    j<{ ok: true; number: number; url: string }>("/github/discussion-create", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  addGitHubDiscussionComment: (input: { path: string; discussionId: string; body: string }) =>
    j<{ ok: true; commentId: string }>("/github/discussion-comment", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  setGitHubDiscussionAnswer: (input: { path: string; commentId: string; answer: boolean }) =>
    j<{ ok: true; isAnswer: boolean }>("/github/discussion-answer", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubDiscussion: (input: { path: string; discussionId: string }) =>
    j<{ ok: true; message?: string }>("/github/discussion-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteGitHubDiscussionComment: (input: { path: string; commentId: string }) =>
    j<{ ok: true; message?: string }>("/github/discussion-comment-delete", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  requestGitHubPullReviewers: (input: { path: string; number: number; reviewers: string[]; teamReviewers?: string[] }) =>
    j<{ ok: true; message?: string }>("/github/pull-reviewers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  applyGitHubSuggestion: (input: { path: string; number: number; commentId: number }) =>
    j<{ ok: true; message: string }>("/github/pull-apply-suggestion", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  listGitHubReactions: (input: { path: string; subject: GitHubReactionSubject; viewer?: string }) => {
    const q = new URLSearchParams({
      path: input.path,
      subjectType: input.subject.type,
      subjectId: String(input.subject.id),
    });
    if (input.viewer) q.set("viewer", input.viewer);
    return j<GitHubReactionsResult>(`/github/reactions?${q.toString()}`);
  },
  addGitHubReaction: (input: { path: string; subject: GitHubReactionSubject; content: GitHubReactionContent }) =>
    j<{ ok: true; reactionId: number; content: GitHubReactionContent }>("/github/reaction-add", {
      method: "POST",
      body: JSON.stringify({
        path: input.path,
        subjectType: input.subject.type,
        subjectId: input.subject.id,
        content: input.content,
      }),
    }),
  removeGitHubReaction: (input: { path: string; subject: GitHubReactionSubject; reactionId: number }) =>
    j<{ ok: true }>("/github/reaction-remove", {
      method: "POST",
      body: JSON.stringify({
        path: input.path,
        subjectType: input.subject.type,
        subjectId: input.subject.id,
        reactionId: input.reactionId,
      }),
    }),
  listGitHubNotifications: (input: { path: string; all?: boolean }) => {
    const q = new URLSearchParams({ path: input.path, all: input.all ? "true" : "false" });
    return j<GitHubNotificationsResult>(`/github/notifications?${q.toString()}`);
  },
  markGitHubNotificationRead: (input: { path: string; threadId: string }) =>
    j<{ ok: true }>("/github/notification-read", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  markAllGitHubNotificationsRead: (input: { path: string }) =>
    j<{ ok: true; message: string }>("/github/notifications-read-all", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  getGitHubThreadSubscription: (input: { path: string; threadId: string }) => {
    const q = new URLSearchParams({ path: input.path, threadId: input.threadId });
    return j<{ ok: true; subscribed: boolean; ignored: boolean }>(`/github/thread-subscription?${q.toString()}`);
  },
  setGitHubThreadSubscription: (input: { path: string; threadId: string; ignored: boolean }) =>
    j<{ ok: true; subscribed: boolean; ignored: boolean }>("/github/thread-subscription", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  unsubscribeGitHubThread: (input: { path: string; threadId: string }) =>
    j<{ ok: true }>("/github/thread-unsubscribe", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  /** Stored per-host git credentials (GitHub, GitLab, and Bitbucket all
   *  share this store) + hosts detected across registered projects — drives
   *  the "Git host tokens" Settings section. Route path kept as
   *  `/github/tokens` for back-compat with existing stored credentials. */
  listGitHubTokens: () => j<GitHubTokensResult>("/github/tokens"),
  /** Upsert the credential for `input.host`. Returns the refreshed list —
   *  never the raw token. */
  setGitHubToken: (input: { host: string; token: string; label?: string | null }) =>
    j<GitHubTokensResult>("/github/tokens", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  deleteGitHubToken: (host: string) =>
    j<{ ok: true }>(`/github/tokens/${encodeURIComponent(host)}`, { method: "DELETE" }),
  listPreferences: () => j<Record<string, string>>("/preferences"),
  /** `retry: false` where a replay after a lost answer could overwrite a
   *  newer write of the same key (onboarding's start and dismiss). */
  setPreference: (key: string, value: string, opts?: { retry?: boolean }) =>
    j<void>(
      `/preferences/${encodeURIComponent(key)}`,
      { method: "PUT", body: JSON.stringify({ value }) },
      opts?.retry === false ? { retry: false } : undefined,
    ),
  listClaudeSessions: () => j<ClaudeSessionList>("/claude-sessions"),
  recheckClaudeSessions: () =>
    j<ClaudeSessionList>("/claude-sessions/recheck", { method: "POST" }),
  /** `retry: false` — a replay after a lost response would import the same
   *  sessions again. */
  importClaudeSessions: (ids: string[], crewId?: string) =>
    j<{ results: { id: string; taskId?: string; error?: string }[] }>("/claude-sessions/import", {
      method: "POST",
      body: JSON.stringify({ ids, crewId }),
    }, { retry: false }),
  /** `branch` is the one the caller showed; omitted, the server uses the
   *  transcript's latest branch. */
  checkoutClaudeSession: (sessionId: string, branch?: string) =>
    j<{ ok: true; branch: string } | { error: string }>("/claude-sessions/checkout", {
      method: "POST",
      body: JSON.stringify(branch ? { sessionId, branch } : { sessionId }),
    }),
  /** Re-run a failed history backfill. `retry: false` — a replay after the
   *  server already flipped the row to `importing` comes back as "import is
   *  not failed" and would show that as the failure. */
  retryClaudeSessionImport: (taskId: string) =>
    j<{ ok: true }>(`/tasks/${encodeURIComponent(taskId)}/claude-session/retry`, { method: "POST" }, { retry: false }),
  /** OpenCode sessions started outside Agetor (D-13), per enabled OpenCode
   *  harness × registered project. */
  listOpencodeSessions: () => j<OpencodeSessionList>("/opencode-sessions"),
  /** Same list, bypassing the scanner's 10 s cache. */
  recheckOpencodeSessions: () =>
    j<OpencodeSessionList>("/opencode-sessions/recheck", { method: "POST" }),
  /** `harnessId` names the OpenCode harness to import under (default: the
   *  one that listed each session). `retry: false` — a replay after a lost
   *  response would import the same sessions again. */
  importOpencodeSessions: (ids: string[], harnessId?: string, crewId?: string) =>
    j<{ results: { id: string; taskId?: string; error?: string }[] }>("/opencode-sessions/import", {
      method: "POST",
      body: JSON.stringify({ ids, ...(harnessId ? { harnessId } : {}), crewId }),
    }, { retry: false }),
  /** Re-run a failed OpenCode history backfill. `retry: false` for the same
   *  reason as `retryClaudeSessionImport`. */
  retryOpencodeSessionImport: (taskId: string) =>
    j<{ ok: true }>(`/tasks/${encodeURIComponent(taskId)}/opencode-session/retry`, { method: "POST" }, { retry: false }),
  /** `GET /db/stats` — file/WAL size, reclaimable bytes, the Compact estimate
   *  and the archived-history retention bookkeeping (Settings → General). */
  getDbStats: () => j<DbStats>("/db/stats"),
  /** `POST /db/compact` — `VACUUM` + WAL truncate. Blocks the core for the
   *  whole duration (the request itself is the freeze), so it suspends the
   *  busy banner for its lifetime; the Settings modal owns the user-facing
   *  "Agetor won't respond" copy. Refused with a 409 `ApiError` (message =
   *  the server's "N task(s) running — …" text, body carries
   *  `activeRunCount`) while any run is active. `retry: false` — never
   *  replayed. */
  compactDb: (): Promise<DbCompactResult> =>
    withCoreBusySuspended(() => j<DbCompactResult>("/db/compact", { method: "POST" }, { retry: false })),
  /** `POST /db/retention/run` — runs one archived-history retention pass now.
   *  400 when the preference is `off`, 409 while a pass is already running
   *  (both thrown as `ApiError`). `retry: false`. */
  runRetentionPass: () =>
    j<RetentionPassResult>("/db/retention/run", { method: "POST" }, { retry: false }),
  listAgentCapabilities: (opts: { agent: string; workdir?: string | null; branch?: string; task?: string | null; multiRepo?: boolean; signal?: AbortSignal }) => {
    // Slash commands/skills + MCP/skill/plugin extensions in one fetch. `agent`
    // is a harness id (built-ins use id-equals-kind, so "claude-code" / "codex"
    // still works). The server resolves to the harness via getByIdOrKind and
    // reads from the harness's own home when set. `workdir` is optional — the
    // server always includes user-level entries + plugins even without one
    // (project-level commands/skills only exist once a workdir is known);
    // omitted/empty means "no workdir" rather than an empty-string one, same
    // convention as `listProjectFiles`'s `ref`. `task`: the id of a task with
    // several repositories, whose Claude session runs at its workspace root;
    // the server looks that folder up itself. `multiRepo`: the same before
    // there is a task: its workspace root will be no repository, so what the
    // session finds only from a repository's own folder is left out. Sent for
    // every kind of agent; the server knows which ones it concerns.
    const q = new URLSearchParams({ agent: opts.agent });
    if (opts.workdir) q.set("workdir", opts.workdir);
    if (opts.branch) q.set("branch", opts.branch);
    if (opts.task) q.set("task", opts.task);
    if (opts.multiRepo) q.set("multiRepo", "1");
    return j<{ commands: AvailableCommand[]; extensions: AvailableExtension[] }>(
      `/agent-discovery?${q.toString()}`,
      opts.signal ? { signal: opts.signal } : undefined,
    );
  },
  // -- Claude extensions (docs/plans/claude-mcp-plugins-parity.md §3.13) -------------------------------------------------------
  // One method per route. Every refusal is a `ClaudeExtApiError`. A method typed `ExtReply<…>` may answer `{ pending, jobId }`:
  // call it through `runClaudeExtAction` (claude-ext-store.ts), which follows the job to its result.

  /** Reads only: starts no session. */
  getClaudeExtOverview: (taskId: string, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/overview", { scope: { task: taskId }, signal: opts?.signal }),

  listClaudeExtServers: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/servers", { scope, signal: opts?.signal }),
  addClaudeExtServer: (scope: ExtScope, body: ServerAddRequest) =>
    claudeExtCall("POST /claude-ext/servers", { scope, body }),
  editClaudeExtServer: (scope: ExtScope, name: string, body: ServerEditRequest) =>
    claudeExtCall("PUT /claude-ext/servers/:name", { scope, param: name, body }),
  /** `storedIn` is the row's own `scope`; `own` is the row's `own`: a backup account's own entry, removed there and not on the stack's first account. */
  removeClaudeExtServer: (scope: ExtScope, name: string, storedIn: ExtConfigScope, own?: boolean) =>
    claudeExtCall("DELETE /claude-ext/servers/:name", { scope, param: name, query: { scope: storedIn, ...(own ? { own: "1" as const } : {}) } }),
  toggleClaudeExtServer: (taskId: string, name: string, enabled: boolean) =>
    claudeExtCall("POST /claude-ext/servers/:name/toggle", { scope: { task: taskId }, param: name, body: { enabled } }),
  reconnectClaudeExtServer: (scope: ExtScope, name: string) =>
    claudeExtCall("POST /claude-ext/servers/:name/reconnect", { scope, param: name }),
  startClaudeExtServerSignIn: (scope: ExtScope, name: string) =>
    claudeExtCall("POST /claude-ext/servers/:name/sign-in", { scope, param: name }),
  /** `url` is the address the browser ended on, pasted by the user. */
  submitClaudeExtServerCallback: (scope: ExtScope, name: string, url: string) =>
    claudeExtCall("POST /claude-ext/servers/:name/sign-in/callback", { scope, param: name, body: { url } }),
  cancelClaudeExtServerSignIn: (scope: ExtScope, name: string) =>
    claudeExtCall("POST /claude-ext/servers/:name/sign-in/cancel", { scope, param: name }),
  signOutClaudeExtServer: (scope: ExtScope, name: string) =>
    claudeExtCall("POST /claude-ext/servers/:name/sign-out", { scope, param: name }),
  /** When `claude` refuses it, the error's `extra("ext-claude-failed")` may carry the page to add the connector on by hand. */
  addClaudeExtConnector: (scope: ExtScope, body: ConnectorAddRequest) =>
    claudeExtCall("POST /claude-ext/connectors", { scope, body }),
  getClaudeExtCensus: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/census", { scope, signal: opts?.signal }),
  checkClaudeExtCensus: (scope: ExtScope) =>
    claudeExtCall("POST /claude-ext/census", { scope }),
  pickClaudeExtConnector: (scope: ExtScope, body: CensusPickRequest) =>
    claudeExtCall("PUT /claude-ext/census", { scope, body }),
  approveClaudeExtProjectServer: (scope: ExtScope, name: string, body: ProjectServerDecisionRequest) =>
    claudeExtCall("POST /claude-ext/project-servers/:name/approve", { scope, param: name, body }),
  rejectClaudeExtProjectServer: (scope: ExtScope, name: string, body: ProjectServerDecisionRequest) =>
    claudeExtCall("POST /claude-ext/project-servers/:name/reject", { scope, param: name, body }),
  answerClaudeExtAsk: (taskId: string, askId: string, body: AskAnswerRequest) =>
    claudeExtCall("POST /claude-ext/asks/:id/answer", { scope: { task: taskId }, param: askId, body }),

  listClaudeExtPlugins: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/plugins", { scope, signal: opts?.signal }),
  /** `ext-confirm-command`: send it again with the error's `hash` as `acceptCommand` once the user confirmed the command. */
  installClaudeExtPlugin: (scope: ExtScope, body: PluginInstallRequest) =>
    claudeExtCall("POST /claude-ext/plugins/install", { scope, body }),
  getClaudeExtPluginDetails: (scope: ExtScope, id: string, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/plugins/:id", { scope, param: id, signal: opts?.signal }),
  updateClaudeExtPlugin: (scope: ExtScope, id: string, body: PluginScopeRequest) =>
    claudeExtCall("POST /claude-ext/plugins/:id/update", { scope, param: id, body }),
  enableClaudeExtPlugin: (scope: ExtScope, id: string, body: PluginScopeRequest) =>
    claudeExtCall("POST /claude-ext/plugins/:id/turn-on", { scope, param: id, body }),
  disableClaudeExtPlugin: (scope: ExtScope, id: string, body: PluginScopeRequest) =>
    claudeExtCall("POST /claude-ext/plugins/:id/turn-off", { scope, param: id, body }),
  uninstallClaudeExtPlugin: (scope: ExtScope, id: string, body: PluginScopeRequest) =>
    claudeExtCall("POST /claude-ext/plugins/:id/uninstall", { scope, param: id, body }),
  getClaudeExtPluginOptions: (scope: ExtScope, id: string, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/plugins/:id/options", { scope, param: id, signal: opts?.signal }),
  saveClaudeExtPluginOptions: (scope: ExtScope, id: string, body: PluginOptionsRequest) =>
    claudeExtCall("PUT /claude-ext/plugins/:id/options", { scope, param: id, body }),
  addClaudeExtMarketplace: (scope: ExtScope, body: MarketplaceAddRequest) =>
    claudeExtCall("POST /claude-ext/marketplaces", { scope, body }),
  removeClaudeExtMarketplace: (scope: ExtScope, name: string) =>
    claudeExtCall("DELETE /claude-ext/marketplaces/:name", { scope, param: name }),
  updateClaudeExtMarketplace: (scope: ExtScope, name: string) =>
    claudeExtCall("POST /claude-ext/marketplaces/:name/update", { scope, param: name }),

  listClaudeExtSkills: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/skills", { scope, signal: opts?.signal }),
  createClaudeExtSkill: (scope: ExtScope, body: SkillCreateRequest) =>
    claudeExtCall("POST /claude-ext/skills", { scope, body }),
  reloadClaudeExtSkills: (scope: ExtScope) =>
    claudeExtCall("POST /claude-ext/skills/reload", { scope }),
  setClaudeExtSkillState: (scope: ExtScope, name: string, body: SkillStateRequest) =>
    claudeExtCall("PUT /claude-ext/skills/:name/state", { scope, param: name, body }),
  /** A look: it takes the read lane's signal, so one given up or left gives its connection back. */
  previewClaudeExtSkillImport: (scope: ExtScope, body: SkillImportPreviewRequest, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("POST /claude-ext/skills/import/preview", { scope, body, signal: opts?.signal }),
  importClaudeExtSkills: (scope: ExtScope, body: SkillImportRequest) =>
    claudeExtCall("POST /claude-ext/skills/import", { scope, body }),

  listClaudeExtRules: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/rules", { scope, signal: opts?.signal }),
  addClaudeExtRule: (scope: ExtScope, body: RuleAddRequest) =>
    claudeExtCall("POST /claude-ext/rules", { scope, body }),
  removeClaudeExtRule: (scope: ExtScope, body: RuleRemoveRequest) =>
    claudeExtCall("POST /claude-ext/rules/remove", { scope, body }),
  addClaudeExtFolder: (scope: ExtScope, body: FolderAddRequest) =>
    claudeExtCall("POST /claude-ext/folders", { scope, body }),
  removeClaudeExtFolder: (scope: ExtScope, body: FolderRemoveRequest) =>
    claudeExtCall("POST /claude-ext/folders/remove", { scope, body }),
  listClaudeExtHooks: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/hooks", { scope, signal: opts?.signal }),
  addClaudeExtHook: (scope: ExtScope, body: HookAddRequest) =>
    claudeExtCall("POST /claude-ext/hooks", { scope, body }),
  updateClaudeExtHook: (scope: ExtScope, body: HookUpdateRequest) =>
    claudeExtCall("POST /claude-ext/hooks/update", { scope, body }),
  removeClaudeExtHook: (scope: ExtScope, body: HookRemoveRequest) =>
    claudeExtCall("POST /claude-ext/hooks/remove", { scope, body }),
  /** `backupId` comes from the answer of the edit to take back. */
  undoClaudeExtSettings: (scope: ExtScope, backupId: string) =>
    claudeExtCall("POST /claude-ext/settings/undo", { scope, body: { backupId } }),

  getClaudeExtAccount: (scope: ExtScope, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/account", { scope, signal: opts?.signal }),
  /** The core waits for the end itself; `signIn` of the account read says how it went. */
  startClaudeExtAccountSignIn: (scope: ExtScope) =>
    claudeExtCall("POST /claude-ext/account/sign-in", { scope }),
  submitClaudeExtAccountCode: (scope: ExtScope, body: AccountSignInCodeRequest) =>
    claudeExtCall("POST /claude-ext/account/sign-in/code", { scope, body }),

  /** The guarded reload of plugins, skills and servers; `ext-held` when it would cost the conversation. */
  reloadClaudeExt: (scope: ExtScope) =>
    claudeExtCall("POST /claude-ext/reload", { scope }),
  applyClaudeExtChanges: (taskId: string, mode: SessionApplyRequest["mode"]) =>
    claudeExtCall("POST /claude-ext/session/apply", { scope: { task: taskId }, body: { mode } }),
  restartClaudeExtSession: (taskId: string) =>
    claudeExtCall("POST /claude-ext/session/restart", { scope: { task: taskId } }),
  /** For `runClaudeExtAction`, which is the one place that follows a job. */
  getClaudeExtJob: (scope: ExtScope, jobId: string, opts?: ClaudeExtReadOpts) =>
    claudeExtCall("GET /claude-ext/jobs/:id", { scope, param: jobId, signal: opts?.signal }),

  /** File/directory listing for the `@` file-reference popover and
   *  highlighter — `GET /files/index`. Two modes, chosen by whether `ref` is
   *  given: with a `ref`, the server resolves tracked files at that ref via
   *  `git ls-tree` (the shape a not-yet-created worktree will have once it's
   *  materialized); without one, it resolves the live working tree via
   *  `git ls-files` (tracked + untracked, minus ignored/deleted). `ref` is
   *  omitted from the request entirely when blank/null so the server always
   *  sees "no ref" rather than an empty-string one. `truncated` is true when
   *  the listing hit the server's file-count cap.
   *
   *  `q` switches to server-side search mode (monorepo fallback past the 20k
   *  display cap): when set — the empty string counts, `null`/`undefined`
   *  omit the param entirely — the server ranks files + derived directories
   *  over the ENTIRE listing with the shared `filterFileEntries` scorer and
   *  returns up to `limit` (server default 50) matches; `truncated` then
   *  reports the internal 250k scan cap instead of the 20k display cap. See
   *  `searchProjectFiles` (`use-project-files.ts`), the `@` popover's
   *  consumer of this mode. `signal` lets a superseded per-keystroke search
   *  release its connection (`searchProjectFileScopes`). */
  listProjectFiles: (scope: { dir: string; ref?: string | null; q?: string | null; limit?: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams({ dir: scope.dir });
    if (scope.ref) params.set("ref", scope.ref);
    if (scope.q != null) params.set("q", scope.q);
    if (scope.limit != null) params.set("limit", String(scope.limit));
    return j<{ files: string[]; truncated: boolean }>(`/files/index?${params.toString()}`, signal ? { signal } : undefined);
  },
  /** Every task by default. The board poll passes `{ archived: "exclude",
   *  keep }` so archived tasks stay server-side unless a view needs them
   *  (`TaskListArchived`, docs/architecture/core-responsiveness.md). */
  listTasks: (opts?: TaskListOptions) => j<Task[]>(taskListPath(opts)),
  /** `GET /tasks?delta=1[&since=cursor]` - the board's delta refresh. An older
   *  core ignores `delta=1` and answers a bare array; that comes back as is (a
   *  full list) for the caller to treat as a snapshot with no cursor. */
  listTaskDelta: async (opts?: TaskListOptions, since?: string | null): Promise<TaskDelta | Task[]> => {
    const body = await j<unknown>(taskDeltaPath(opts, since));
    if (isTaskDelta(body)) return body;
    if (Array.isArray(body)) return body as Task[];
    throw new Error("unexpected /tasks response");
  },
  /** Single task by id, fresh from the server (bypasses the 2s board poll's
   *  staleness). Used to re-check a task's persisted draft right after the
   *  panel seeds from a possibly-stale polled object — see RunPanel's
   *  pristine-adopt seeding. 404s (task deleted) surface as ApiError. */
  getTask: (id: string) => j<Task>(`/tasks/${id}`),
  createTask: (input: {
    title: string;
    prompt: string;
    /** The person typed the prompt (New Task only). Never set for a prompt the app composed from an issue or a PR. */
    promptTyped?: boolean;
    /** Harness id — see `listHarnesses()`. Built-in ids are `claude-code` / `codex`. */
    agent: string;
    workdir: string;
    isolation: Isolation;
    /** Selected repositories (issue #291). 2+ makes it a multi-repository
     *  task; the server validates, dedupes by git root and derives the
     *  workspace. Requires `isolation: "worktree"`. */
    repositories?: { path: string; baseRef?: string }[];
    baseRef?: string;
    /** Explicit branch name for worktree isolation. Overrides the project's
     *  nomenclature; the server validates it and makes it unique. */
    branch?: string;
    /** Check the worktree out on this pre-existing branch (e.g. a PR's head
     *  branch) instead of minting a fresh one. Requires worktree isolation. */
    existingBranch?: string;
    mode?: string | null;
    model?: string | null;
    effort?: string | null;
    speed?: Speed;
    maxMode?: boolean;
    /** Initial column. Defaults to "backlog" if omitted. */
    column?: ColumnId;
    references?: TaskReference[];
    taskType?: TaskType;
    /** URL of the issue this task is created from — validated and same-repo
     *  checked server-side (`createTask`); powers "View issue" and the
     *  PR-body `Closes #N` prefill. */
    issueUrl?: string;
    /** Full markdown snapshot of the issue + its comment thread, written to
     *  a per-task file and attached as a reference. Only meaningful
     *  alongside `issueUrl`. */
    issueSnapshot?: string;
    /** Id of an {@link AgentProfile} to launch from — the server resolves it
     *  and overrides `agent`/`model`/`effort`/`mode`/`speed`/`maxMode` from the
     *  profile (body-provided values for those fields are ignored); 400 on an
     *  unknown id. */
    agentProfileId?: string | null;
    /** Id of a {@link Pipeline} to launch this task as the parent run of —
     *  mutually exclusive with `agentProfileId` (400 when both are sent).
     *  See `docs/plans/pipelines.md` D1. */
    pipelineId?: string;
  }) =>
    // retry: false — a replay would create a duplicate task + branch.
    j<Task>("/tasks", { method: "POST", body: JSON.stringify(input) }, { retry: false }),
  /** `opts.retry: false` for an account-switch PATCH: the core copies the
   *  transcript before answering, and a replay after a lost response would
   *  copy it twice (same reason as `switchTaskAccount`). */
  /** `promptTyped`: the person typed this edit of the prompt (it keeps a typed prompt theirs, never makes another one so). */
  updateTask: (id: string, patch: Partial<Task> & { promptTyped?: boolean }, opts?: { retry?: boolean }) =>
    j<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(patch) }, opts),
  moveTask: (id: string, column: ColumnId) =>
    j<Task>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ column }) }),
  deleteTask: (id: string) => j<void>(`/tasks/${id}`, { method: "DELETE" }),
  // `pending: true` (optional): the server returned before the agent spawn
  // finished; the run row already exists (task-details-blank-while-session-restores.md §3.1).
  // `queued`: no run yet, the task waits for a free place in its project (docs/architecture/crews.md).
  startTask: (id: string) => j<{ runId: string; pending?: true; queued?: undefined } | QueuedStart>(`/tasks/${id}/start`, { method: "POST" }),
  /** The pull requests and issue a task of a project follows. */
  getTaskFollow: (id: string) => j<TaskFollow>(`/tasks/${encodeURIComponent(id)}/follow`),
  setTaskFollow: (id: string, on: boolean) => j<TaskFollow>(`/tasks/${encodeURIComponent(id)}/follow`, { method: "PUT", body: JSON.stringify({ on }) }),
  /** Moves a task to another project. `addedFolders`: what that project got with it. */
  moveTaskToProject: (id: string, crewId: string) =>
    j<{ task: Task; addedFolders: string[] }>(`/tasks/${encodeURIComponent(id)}/project`, { method: "PUT", body: JSON.stringify({ crewId }) }),
  /** Takes a waiting task out of its project's line. */
  unqueueTask: (id: string) => j<{ removed: boolean }>(`/tasks/${encodeURIComponent(id)}/unqueue`, { method: "POST" }),
  /** `force: true` bypasses the done-column gate (still rejects an active
   *  run) — used by the Worktrees page's "Archive & delete" flow to archive
   *  a stale worktree's task regardless of its current column. `stopRun:
   *  true` additionally stops any in-flight run/background agents before
   *  archiving — required (server-enforced) to archive a running/blocked
   *  task at all; the caller is expected to confirm with the user first.
   *  `forceWorktree: true` discards uncommitted changes in the worktree's
   *  checkout during teardown (never the branch, commits, or run/AI
   *  history) — also part of the Worktrees page's "Archive & delete", after
   *  the caller has warned the user. `awaitTeardown: true` makes the
   *  request block until the worktree removal has actually finished (no
   *  timeout is set server-side), and the response then carries a
   *  `teardown` outcome describing whether the directory is really gone —
   *  omit it and the archive returns immediately with teardown deferred to
   *  a background queue, as before. Omitting all four flags sends no body,
   *  matching the original archive-from-`done` callers unchanged.
   *
   *  `retry: false` only when `awaitTeardown` is set — matching
   *  `createTask`/`sendRunInput`'s idiom above. The route sets an unbounded
   *  server timeout and blocks on the *entire* per-workdir teardown FIFO
   *  (every same-repo teardown queued ahead of this one), which can run well
   *  past WKWebView's own request timeout even though the operation is
   *  succeeding server-side. A default retry on that timeout would silently
   *  re-issue a second, non-idempotent archive against a task the user may
   *  have already resumed (re-running `dropSession`/`killTerminalsForTask`,
   *  re-queuing a second worktree teardown behind the first). The
   *  fire-and-forget archive (no `awaitTeardown`, e.g. the kanban button)
   *  returns fast and keeps the default retry — it isn't the non-idempotent
   *  hazard this guards against. */
  archiveTask: (
    id: string,
    opts?: { force?: boolean; stopRun?: boolean; forceWorktree?: boolean; awaitTeardown?: boolean },
  ) =>
    j<Task & { teardown?: WorktreeTeardownResult }>(`/tasks/${id}/archive`, {
      method: "POST",
      ...(opts?.force || opts?.stopRun || opts?.forceWorktree || opts?.awaitTeardown
        ? {
            body: JSON.stringify({
              force: !!opts.force,
              stopRun: !!opts.stopRun,
              forceWorktree: !!opts.forceWorktree,
              awaitTeardown: !!opts.awaitTeardown,
            }),
          }
        : {}),
    }, opts?.awaitTeardown ? { retry: false } : undefined),
  unarchiveTask: (id: string) => j<Task>(`/tasks/${id}/unarchive`, { method: "POST" }),

  /** Every git worktree materialized on disk under `dataDir/worktrees/`,
   *  cross-referenced against the tasks table. Drives the Worktrees page. */
  listWorktrees: () => j<WorktreeInfo[]>("/worktrees"),
  /** Removes an orphaned worktree directory (no owning task row) — a
   *  task-backed worktree is torn down via `archiveTask(id, { force: true })`
   *  instead, since deleting it destroys the ticket. */
  deleteWorktree: (id: string) => j<void>(`/worktrees/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** On-demand live dirty/ahead/merged status for a single worktree — not part
   *  of the bulk listing above (that stays fs+DB-only to avoid a subprocess
   *  fan-out per poll). Fetched per row by the Worktrees page. */
  getWorktreeGitStatus: (id: string) =>
    j<WorktreeGitStatus>(`/worktrees/${encodeURIComponent(id)}/git-status`),

  // Terminal tabs. State is in-memory on the bun side; the live byte stream
  // runs over the WebSocket whose URL `terminalSocketUrl` builds.
  listTerminals: (owner: TerminalOwner) => j<TerminalTab[]>(terminalsOf(owner)),
  /** `place` is where the shell starts: a repository's name for a task, a folder's path for a project. */
  createTerminal: (owner: TerminalOwner, place: string | null) =>
    j<TerminalTab>(terminalsOf(owner), {
      method: "POST",
      body: JSON.stringify(place === null ? {} : owner.kind === "task" ? { repo: place } : { folder: place }),
    }),
  closeTerminal: (id: string) => j<void>(`/terminals/${id}`, { method: "DELETE" }),
  /** Mint a single-use, 30 s ticket for a terminal's duplex stream and return
   *  the ws:// URL that redeems it (P7/D13). WebSockets can't set the
   *  Authorization header, and the master token must never ride a URL, so the
   *  upgrade carries `?ticket=` instead — bound to this terminal id, consumed
   *  by the first upgrade. Callers mint a fresh one per connect AND per
   *  reconnect. `retry: false`: a replayed POST would burn a second ticket,
   *  and the caller's own reconnect loop is the retry policy. */
  terminalSocketUrl: async (id: string): Promise<string> => {
    const { ticket } = await j<{ ticket: string; expiresAt: number }>(
      `/terminals/${encodeURIComponent(id)}/ws-ticket`,
      { method: "POST" },
      { retry: false },
    );
    return `ws://127.0.0.1:${API_PORT}/terminals/${encodeURIComponent(id)}/ws?ticket=${encodeURIComponent(ticket)}`;
  },
  /** Where a panel of Agetor's own browser speaks to the core, opened with a ticket of its own like a terminal's stream. */
  browserSocketUrl: async (owner: BrowserOwner): Promise<string> => {
    const { ticket } = await j<{ ticket: string }>("/browser/ticket", { method: "POST", body: JSON.stringify(owner) }, { retry: false });
    return `ws://127.0.0.1:${API_PORT}/browser/ws?ticket=${encodeURIComponent(ticket)}`;
  },
  /** Whether there is a Chrome for the browser in the app. */
  browserFound: () => j<{ found: boolean }>("/browser").then((r) => r.found),
  listConnections: () => j<Connection[]>("/connections"),
  addConnection: (input: ConnectionInput) => j<Connection>("/connections", { method: "POST", body: JSON.stringify(input) }, { retry: false }),
  updateConnection: (id: string, patch: Partial<ConnectionInput>) => j<Connection>(`/connections/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeConnection: (id: string) => j<void>(`/connections/${encodeURIComponent(id)}`, { method: "DELETE" }, { retry: false }),
  /** Reads its tools again, and answers when that is done. */
  checkConnection: (id: string) => j<Connection>(`/connections/${encodeURIComponent(id)}/check`, { method: "POST" }, { retry: false }),
  beginConnectionSignIn: (id: string) => j<{ url: string }>(`/connections/${encodeURIComponent(id)}/sign-in`, { method: "POST" }, { retry: false }),
  signOutConnection: (id: string) => j<Connection>(`/connections/${encodeURIComponent(id)}/sign-in`, { method: "DELETE" }, { retry: false }),
  browserProfiles: () => j<BrowserProfile[]>("/browser/profiles"),
  addBrowserProfile: (profile: BrowserProfilePatch) => j<BrowserProfile>("/browser/profiles", { method: "POST", body: JSON.stringify(profile) }, { retry: false }),
  updateBrowserProfile: (id: string, patch: BrowserProfilePatch) => j<BrowserProfile>(`/browser/profiles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteBrowserProfile: (id: string) => j<void>(`/browser/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }, { retry: false }),
  /** Throws away everything the profile kept. */
  signOutBrowserProfile: (id: string) => j<void>(`/browser/profiles/${encodeURIComponent(id)}/sign-out`, { method: "POST" }, { retry: false }),
  listRuns: (taskId: string) => j<Run[]>(`/tasks/${taskId}/runs`),
  /** Backward page of a task's persisted events, older than `beforeId`
   *  (exclusive) — drives the run panel's "Load earlier" affordance once the
   *  bounded SSE replay window (`EVENTS_REPLAY_LIMIT`) has been exhausted.
   *  `beforeId` is required by the route; `limit` defaults server-side to
   *  `EVENTS_REPLAY_LIMIT` when omitted. */
  fetchTaskEventsPage: (taskId: string, beforeId: number, limit?: number) => {
    const q = new URLSearchParams({ beforeId: String(beforeId) });
    if (limit) q.set("limit", String(limit));
    return j<TaskEventsPage>(`/tasks/${taskId}/events/page?${q.toString()}`);
  },
  /** Past sent messages across every task and harness, newest first — backs
   *  `MessageHistoryPicker`'s "insert a past message" dropdown. `taskId` only
   *  selects which task's endpoint is called (and gates 404-on-unknown-task);
   *  it does not scope the returned payload. */
  fetchMessageHistory: (taskId: string, limit?: number) => {
    const q = limit ? `?${new URLSearchParams({ limit: String(limit) }).toString()}` : "";
    return j<{ messages: SentMessageItem[] }>(`/tasks/${taskId}/messages/history${q}`);
  },
  /** Background/sub agents tracked for a task — drives the run panel's
   *  read-only per-subagent tab strip. Polled like `listRuns`; live deltas
   *  also arrive on the task SSE as `stream: "subagent"` events. */
  listSubagents: (taskId: string) => j<Subagent[]>(`/tasks/${taskId}/subagents`),
  /** End one background agent, monitor or command of the task and leave the main turn running (`POST /tasks/:id/subagents/:subId/stop`).
   *  404: no such task or tab; 409: this harness cannot stop that item alone; 502: the host did not take the command; 503: reconnecting. */
  stopSubagent: (taskId: string, subagentId: string) =>
    j<{ ok: boolean }>(`/tasks/${encodeURIComponent(taskId)}/subagents/${encodeURIComponent(subagentId)}/stop`, { method: "POST" }, { retry: false }),
  /** The background work the task's agent host reports (`GET /tasks/:id/background-tasks`): commands, monitors, subagents and
   *  the wake-ups Claude scheduled. 409 when no agent host serves the task in this core. */
  listBackgroundTasks: (taskId: string) => j<BackgroundTasksResponse>(`/tasks/${encodeURIComponent(taskId)}/background-tasks`),
  /** Stop one item of that list (`POST /tasks/:id/background-tasks/:bgId/stop`); the main turn goes on. 409: an ambient item or no live host. */
  stopBackgroundTask: (taskId: string, backgroundTaskId: string) =>
    j<{ ok: boolean }>(
      `/tasks/${encodeURIComponent(taskId)}/background-tasks/${encodeURIComponent(backgroundTaskId)}/stop`,
      { method: "POST" },
      { retry: false },
    ),
  /** Everything the task's worktree changed vs its pinned base. Empty `files`
   *  + a `note` when there's no worktree or no diff. */
  getTaskDiff: (taskId: string, repo?: string | null) =>
    j<TaskDiff>(`/tasks/${taskId}/diff${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`),
  getTaskTests: (taskId: string) => j<TaskWebTests>(`/tasks/${taskId}/tests`),
  runTaskTests: (taskId: string, ask: WebTestAsk) => j<TaskWebTests>(`/tasks/${taskId}/tests/run`, { method: "POST", body: JSON.stringify(ask) }),
  stopTaskTests: (taskId: string) => j<{ ok: boolean }>(`/tasks/${taskId}/tests/stop`, { method: "POST" }),
  getTaskGitStatus: (taskId: string) =>
    j<TaskGitStatus>(`/tasks/${taskId}/git-status`),
  /** Which branches deleting the task would remove (`task.branch`, plus the
   *  branch a drifted worktree is actually on), after the default-branch /
   *  PR-head / held-by-another-task exclusions — read before the delete
   *  confirm so the dialog can name them. Read-only. */
  getTaskTeardownPreview: (taskId: string) =>
    j<TaskTeardownPreview>(`/tasks/${encodeURIComponent(taskId)}/teardown-preview`),
  cancelRun: (runId: string) =>
    j<{ cancelled: boolean }>(`/runs/${runId}/cancel`, { method: "POST" }),
  // Mirrors the orchestrator's `SendInputResult` (src/bun/orchestrator.ts) —
  // keep the two in sync.
  //
  // `typed: true` only for text the person typed in the message box: Claude then gets it as their own words. Never for
  // text the app wrote or quoted (Commit & push, Resolve conflicts, diff lines, saved drafts)
  // (docs/architecture/agent-host.md, "Who typed a message").
  sendRunInput: (runId: string, line: string, opts: { typed?: boolean } = {}) =>
    // retry: false — a replay would paste a duplicate message into a live
    // agent session.
    j<
      // `unresolvedRefs` = raw `@` tokens the server-side expansion left
      // verbatim. The webview deliberately doesn't render it post-send —
      // PromptComposer's inline warning covers it pre-send.
      // `pending: true` (optional): the server returned before the agent spawn
      // finished; the run row already exists (task-details-blank-while-session-restores.md §3.1).
      | { delivered: true; runId: string; unresolvedRefs?: string[]; pending?: true }
      | { delivered: false; reason: string }
    >(
      `/runs/${runId}/input`,
      { method: "POST", body: JSON.stringify(opts.typed ? { line, typed: true } : { line }) },
      { retry: false },
    ),
  /** Bumps the task's read watermark to its latest assistant event, clearing
   *  `task.unread`. Called on opening/switching/closing the run panel — see
   *  App.tsx's `selected`-tracking effect. Returns the full updated Task so
   *  the caller can reconcile it into board state immediately (optimistic —
   *  don't wait for the next poll). Idempotent; safe to fire-and-forget. */
  markTaskSeen: (taskId: string) =>
    j<Task>(`/tasks/${taskId}/seen`, { method: "POST" }),
  /** Re-flags a task's read watermark as unread — the board's task context
   *  menu's "Mark as unread" entry, restoring `task.unread`'s "New messages"
   *  dot. No-op (server-side) when the task has no assistant messages yet
   *  (`task.hasAssistantMessages` is the client-side gate for showing the
   *  menu entry at all). Returns the full updated Task so the caller can
   *  merge only the `unread` field back into board state, same as
   *  `markTaskSeen`. */
  markTaskUnread: (taskId: string) =>
    j<Task>(`/tasks/${taskId}/seen`, { method: "DELETE" }),

  // Messages backlog — saved, not-yet-sent draft messages parked on a task.
  // Every mutation returns the full updated Task so the caller can re-sync.
  addBacklogItem: (taskId: string, input: { text: string; references?: TaskReference[] }) =>
    j<Task>(`/tasks/${taskId}/backlog`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateBacklogItem: (
    taskId: string,
    itemId: string,
    patch: { text?: string; references?: TaskReference[] },
  ) =>
    j<Task>(`/tasks/${taskId}/backlog/${itemId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteBacklogItem: (taskId: string, itemId: string) =>
    j<Task>(`/tasks/${taskId}/backlog/${itemId}`, { method: "DELETE" }),
  /** Replace the backlog order with `order` (item ids, desired sequence). */
  reorderBacklog: (taskId: string, order: string[]) =>
    j<Task>(`/tasks/${taskId}/backlog`, {
      method: "PUT",
      body: JSON.stringify({ order }),
    }),

  // The task's message queue (`queued_inputs`): what was typed that no turn has read yet, and what may not have been
  // delivered. Every call answers with the queue after the change (`QueueResponse`).
  getTaskQueue: (taskId: string) => j<QueueResponse>(`/tasks/${taskId}/queue`),
  /** The waiting messages go in this order (ids); a message that is no longer waiting is a 409. */
  reorderTaskQueue: (taskId: string, order: string[]) =>
    j<QueueResponse>(`/tasks/${taskId}/queue`, { method: "PUT", body: JSON.stringify({ order }) }),
  /** Take a waiting message back, or dismiss one that "may not have been delivered". */
  removeQueuedMessage: (taskId: string, messageId: string) =>
    j<QueueResponse>(`/tasks/${taskId}/queue/${messageId}`, { method: "DELETE" }),
  /** "Send again" on a message that may not have been delivered. */
  sendQueuedMessageAgain: (taskId: string, messageId: string) =>
    j<QueueResponse>(`/tasks/${taskId}/queue/${messageId}/send-again`, { method: "POST" }),

  // Cursor plans — detected `createPlanToolCall` records on `task.plans`.
  // Every mutation returns the full updated Task so the caller can re-sync.
  /** Persist (or clear, with `null`) unapproved edits to a pending plan.
   *  Rejected (400) once the plan is no longer `pending`. */
  savePlanEdit: (taskId: string, planId: string, editedContent: string | null) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/plans/${encodeURIComponent(planId)}`, {
      method: "PATCH",
      body: JSON.stringify({ editedContent }),
    }),
  /** Approve a pending plan: the server writes the effective content
   *  (edited ?? original) to a `.plan.md` file in the task's worktree and
   *  auto-sends an approval message that resumes the agent.
   *  `retry: false` — like `sendRunInput`, a replay would re-send a
   *  duplicate approval message to a live agent session. */
  /** Resolves to the updated Task. A profile-bound cursor task in Plan mode
   *  (which the route can't switch to Auto) additionally carries `warning`,
   *  the same line the route writes to the transcript. */
  approvePlan: (taskId: string, planId: string) =>
    j<Task & { warning?: string }>(`/tasks/${encodeURIComponent(taskId)}/plans/${encodeURIComponent(planId)}/approve`, {
      method: "POST",
    }, { retry: false }),

  /** Resume a PAUSED fx model response (Vercel AI Gateway rate-limit
   *  recovery — see `resumeFxRecovery` in orchestrator.ts). Sends no new
   *  prompt; fx continues from its own checkpoint. `retry: false` — like
   *  `approvePlan`, a replay would spawn a second continue-recovery run
   *  against a checkpoint the first request already consumed. Rejected
   *  (400/404/409) via the thrown `ApiError` when the task isn't fx, is
   *  archived, has no resumable paused response, or already has a turn
   *  in flight. */
  resumeFxRecovery: (taskId: string) =>
    j<{ ok: true; runId: string }>(`/tasks/${encodeURIComponent(taskId)}/fx-resume`, {
      method: "POST",
    }, { retry: false }),

  /** Cancel a pending fx auto-resume timer (`task.fxRecovery.autoResume`)
   *  without touching the pause itself — the paused response stays paused,
   *  resumable only via a manual `resumeFxRecovery` from here on. `retry:
   *  false` — like `resumeFxRecovery`, a replay against an already-cancelled
   *  (or already-fired) timer should surface as a real 400/404, not be
   *  silently retried. */
  cancelFxAutoResume: (taskId: string) =>
    j<{ ok: true }>(`/tasks/${encodeURIComponent(taskId)}/fx-auto-resume`, {
      method: "DELETE",
    }, { retry: false }),

  // Composer draft — the single unsent text+refs autosaved from the task
  // details modal. Every mutation returns the full updated Task.
  setTaskDraft: (taskId: string, draft: TaskDraft) =>
    j<Task>(`/tasks/${taskId}/draft`, {
      method: "PUT",
      body: JSON.stringify(draft),
    }),
  clearTaskDraft: (taskId: string) =>
    j<Task>(`/tasks/${taskId}/draft`, { method: "DELETE" }),
  /** Append dictated text to a task's draft in one server transaction
   *  (docs/plans/agetor-whisper.md §7.4). `retry: false`: a replay after a lost
   *  response would append the text twice. */
  appendTaskDraft: (taskId: string, text: string) =>
    j<Task>(`/tasks/${encodeURIComponent(taskId)}/draft/append`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }, { retry: false }),

  // Voice dictation (docs/plans/agetor-whisper.md §3.11). Every route is
  // desktop-only (`APP`); the CLI token and a phone get 403.
  getDictation: () => j<DictationStatus>("/dictation"),
  /** Validates and stores the settings; answers the fresh status. A patch: a
   *  field left out keeps its stored value, so a caller sends only what it
   *  changes and can't overwrite an edit made elsewhere. */
  putDictationSettings: (settings: Partial<DictationSettings>) =>
    dictationCall(() => j<DictationStatus>("/dictation/settings", { method: "PUT", body: JSON.stringify(settings) })),
  /** Start or resume a model download. Progress arrives as `dictation_model` events. */
  startDictationModelDownload: (id: DictationModelId) =>
    dictationCall(() => j<unknown>(`/dictation/models/${encodeURIComponent(id)}/download`, { method: "POST" })).then(() => undefined),
  /** Cancel a download; the `.partial` file stays so a retry resumes. */
  cancelDictationModelDownload: (id: DictationModelId) =>
    dictationCall(() => j<unknown>(`/dictation/models/${encodeURIComponent(id)}/download`, { method: "DELETE" })).then(() => undefined),
  /** Unload the model and delete its file and any `.partial`. */
  removeDictationModel: (id: DictationModelId) =>
    dictationCall(() => j<unknown>(`/dictation/models/${encodeURIComponent(id)}`, { method: "DELETE" })).then(() => undefined),
  /** Start the helper and load the model, and reset its idle timer. Fire and
   *  forget: a failure is swallowed here, because a warm-up that didn't happen
   *  only means the load runs when the recording stops. An aborted `signal`
   *  (the recording ended) drops the request, so it holds no connection. */
  warmDictation: (signal?: AbortSignal): Promise<void> =>
    j<unknown>("/dictation/warm", { method: "POST", signal }).then(() => undefined, () => undefined),
  /** Language of the first seconds of a recording (the framed body from
   *  `encodeDictationBody`). Never rejects: any failure, an aborted `signal`
   *  included, answers `language: null`, so the final transcribe detects it
   *  instead. */
  detectDictationLanguage: (body: Uint8Array, signal?: AbortSignal): Promise<{ language: string | null }> =>
    j<{ language: string | null }>("/dictation/detect", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: body as BodyInit,
      signal,
    }, { retry: false }).then(
      (r) => ({ language: r && typeof r.language === "string" ? r.language : null }),
      () => ({ language: null }),
    ),
  /** Transcribe a finished recording. Rejects with a `DictationApiError` (its
   *  `code` is the server's `DictationErrorCode`); an aborted `signal` rejects
   *  with the fetch's own AbortError. `retry: false`: the audio was already
   *  taken, so a replay would only meet 409 busy. */
  transcribeDictation: async (
    body: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{ text: string; language: string | null; noSpeech: boolean }> => {
    return dictationCall(() => j<{ text: string; language: string | null; noSpeech: boolean }>("/dictation/transcribe", {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: body as BodyInit,
      signal,
    }, { retry: false }));
  },
  /** Cancel an in-flight transcription by its request id. An unknown id is a 204. */
  cancelDictationTranscribe: (requestId: string) =>
    j<unknown>(`/dictation/transcribe/${encodeURIComponent(requestId)}`, { method: "DELETE" }).then(() => undefined),
  /** Open System Settings → Privacy → Microphone (a no-op on a headless core). */
  openMicrophoneSettings: () =>
    j<unknown>("/dictation/open-mic-settings", { method: "POST" }).then(() => undefined),
  /**
   * Open a file or directory with the OS default app. `path` may be absolute
   * or, when `taskId` is supplied, relative to the task's cwd
   * (worktreePath ?? workdir).
   */
  openPath: (input: { path: string; taskId?: string }) =>
    j<{ opened: boolean; path: string }>(`/open-path`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  /**
   * Reveal a file or directory in the Finder (`open -R`), same abs-or-
   * task-relative + existsSync contract as `openPath`. macOS-only — the
   * `POST /reveal-path` route (landing alongside this in the same branch)
   * answers 501 under the headless backend, same as `/open-path`.
   */
  revealPath: (input: { path: string; taskId?: string }) =>
    j<{ revealed: boolean; path: string }>(`/reveal-path`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  /**
   * Open an http(s) or mailto URL in the OS default browser. The webview is
   * sandboxed; `target="_blank"` does nothing, so anchor clicks need to
   * round-trip through the Bun main process to reach `Utils.openExternal`.
   */
  openExternal: (url: string) =>
    j<{ opened: boolean; url: string }>(`/open-external`, {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  /** Absolute, TOKEN-LESS URL for an inline thumbnail of a referenced image
   *  path. The route needs the `Authorization` header, which an `<img src>`
   *  can't send, so image consumers pass this to `useAuthedObjectUrl` /
   *  `<AuthedImg>` (fetch with the header, show a `blob:` URL). `GET
   *  /files/preview` answers 401 without the header, 400 for a non-absolute
   *  or non-image path, 404 when the path doesn't exist (or isn't a regular
   *  file), and 200 with the raw image bytes otherwise. */
  filePreviewUrl: (path: string): string =>
    `${BASE}/files/preview?path=${encodeURIComponent(path)}`,

  /** Absolute, token-less URL for a task's worktree-diff binary blob (old or
   *  new side of a binary file), for `BinaryFilePreview`. Backed by `GET
   *  /tasks/:id/diff/blob`, which resolves `side: "old"` via `git show
   *  <baseRef>:<path>` and `side: "new"` from the on-disk file in the task's
   *  cwd (worktree or workdir), mirroring what `getTaskDiff`'s underlying
   *  `git diff` compared. Fetched with the header, never used as a bare
   *  `<img src>`. */
  taskDiffBlobUrl: (taskId: string, path: string, side: "old" | "new", repo?: string | null): string =>
    `${BASE}/tasks/${taskId}/diff/blob?path=${encodeURIComponent(path)}&side=${side}${repo ? `&repo=${encodeURIComponent(repo)}` : ""}`,

  /** Absolute, token-less URL for a GitHub PR's binary blob (old or new
   *  side), for `BinaryFilePreview`. Identifying params mirror
   *  `getGitHubPullDiff` (`path`, `number`) exactly, plus the blob-specific
   *  `filePath` (repo-relative file path — carried as a distinct param name
   *  from `path`, which is the local repo dir used to resolve the GitHub
   *  remote) and `side`. Backed by `GET /github/pull-blob`: the old side
   *  anchors at the PR's merge base (the `.diff` shown is a three-dot
   *  diff), the new side at the PR head sha. */
  pullBlobUrl: (opts: { path: string; number: number; filePath: string; side: "old" | "new" }): string => {
    const q = new URLSearchParams({
      path: opts.path,
      number: String(opts.number),
      filePath: opts.filePath,
      side: opts.side,
    });
    return `${BASE}/github/pull-blob?${q.toString()}`;
  },

  /** Fetch binary blob bytes via an `Authorization: Bearer` header — used
   *  for PDF panes, which go through `fetch`/pdf.js rather than an `<img>`
   *  tag. `url` is typically one of `taskDiffBlobUrl`'s / `pullBlobUrl`'s
   *  token-less outputs; the header is the only credential. Throws an `Error` whose
   *  message distinguishes a missing blob ("missing", 404) from one over
   *  the server's size cap ("too-large", 413) from one the core couldn't read
   *  ("denied", 403) from any other failure, so callers can render a matching
   *  empty state. */
  fetchBlobBytes: async (url: string): Promise<ArrayBuffer> => {
    const res = await fetch(url, {
      headers: { "authorization": `Bearer ${API_TOKEN}` },
    });
    if (!res.ok) {
      if (res.status === 404) throw new Error("missing");
      if (res.status === 413) throw new Error("too-large");
      if (res.status === 403) throw new Error("denied");
      throw new Error(`${res.status} ${res.statusText}`);
    }
    return res.arrayBuffer();
  },
  /** Persist an in-memory image (clipboard paste or macOS floating-thumbnail
   *  drag) to disk and get back its absolute path. Bypasses `j()` because the
   *  body is raw bytes, not JSON. */
  uploadScreenshot: async (blob: Blob): Promise<{ path: string; basename: string }> => {
    const res = await fetch(`${BASE}/screenshots`, {
      method: "POST",
      headers: {
        "content-type": blob.type || "application/octet-stream",
        "authorization": `Bearer ${API_TOKEN}`,
      },
      body: blob,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = body && typeof body === "object" && "error" in body && body.error
        ? String((body as { error: unknown }).error)
        : `${res.status} ${res.statusText}`;
      throw new Error(msg);
    }
    return body as { path: string; basename: string };
  },

  /** Byte-copy fallback for a path-less non-image file (dropped or pasted)
   *  that has no recoverable original path — the server writes the raw bytes
   *  to `dataDir/attachments/` and returns the on-disk path. Bypasses `j()`
   *  because the body is raw bytes, not JSON; same shape as
   *  `uploadScreenshot`. */
  uploadAttachment: async (blob: Blob, name: string): Promise<{ path: string; basename: string }> => {
    const res = await fetch(`${BASE}/attachments?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        "content-type": blob.type || "application/octet-stream",
        "authorization": `Bearer ${API_TOKEN}`,
      },
      body: blob,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = body && typeof body === "object" && "error" in body && body.error
        ? String((body as { error: unknown }).error)
        : `${res.status} ${res.statusText}`;
      throw new Error(msg);
    }
    return body as { path: string; basename: string };
  },

  /** Answer claude's AskUserQuestion (an agent host's card). One entry per
   *  question in the original tool input, in the same order.
   *
   *  `ok: false` means the card was already resolved, or (Cursor, restart
   *  follow-up) the card could not take the answer; `delivery` says a
   *  follow-up message was involved. A request for a card that another
   *  request is still answering is refused 409 (thrown as `ApiError`). */
  skipAskQuestions: (id: string, reason?: string) =>
    j<{ ok: boolean; error?: string }>(`/ask-questions/${id}/answer`, {
      method: "POST",
      // `reason` is an OpenCode card's optional user-typed note; empty sends none.
      body: JSON.stringify(opencodeSkipBody(reason)),
    }),
  answerAskQuestions: (id: string, body: { answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }> }) =>
    j<{
      ok: boolean;
      /** `"message"`: the answer went to a card with no live child as a follow-up message. */
      delivery?: "message";
    }>(
      `/ask-questions/${id}/answer`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
  /** Answer a Claude host card (a `tmux_prompt`, the kept card name): `key` must be one of the keys advertised on the
   *  request, or `reject`. The server validates against the recorded set before the answer goes to the agent host. */
  answerTmuxPrompt: (id: string, body: TmuxPromptAnswerBody) =>
    // `retry: false`: a replayed answer is a second answer to the same card.
    j<{ ok: boolean; error?: string }>(`/tmux-prompts/${id}/answer`, {
      method: "POST",
      body: JSON.stringify(body),
    }, { retry: false }),
  /** Answer an fx ACP permission request. `{ optionId }` must be one of the
   *  option ids the request advertised — the server validates against the
   *  recorded set before echoing it back into the ACP RPC reply.
   *  `{ cancel: true }` is the Stop/delete path. `message` is an OpenCode
   *  card's optional user-typed reason and rides only with `optionId:
   *  "reject"` (the server refuses it anywhere else). */
  answerFxPermission: (id: string, body: { optionId: string; message?: string } | { cancel: true }) =>
    j<{ ok: boolean }>(`/fx-permissions/${id}/answer`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  listPendingInteractions: (taskId: string) =>
    j<PendingInteraction[]>(`/tasks/${taskId}/interactions/pending`),
  /** The cards of every task, each with the task the board shows it under. */
  listPendingInbox: () => j<PendingInbox<PendingInteraction>>("/interactions/pending"),
  /** Re-parse a run's events from claude's on-disk JSONL session
   *  transcript. Use when the persisted `run_events` rows pre-date the
   *  structured-event refactor (the legacy mapper truncated tool inputs
   *  at 500 chars, so the in-DB copy is missing the tail bytes). Returns
   *  an empty list + `reason` when the JSONL is gone or the run had no
   *  claude session id (e.g. codex runs).
   *
   *  `limit`, when passed, bounds the rebuild to the most recent `limit`
   *  mapped events (ascending) and the response carries `hasMore` — so an
   *  automatic/background rebuild doesn't silently replace the panel's
   *  bounded live window with an unbounded full-history dump. Omitted
   *  (the manual "Rebuild from session JSONL" button's case), the server
   *  returns the legacy full array with no `hasMore` field. */
  rebuildRunEvents: (runId: string, limit?: number) =>
    j<{ events: RunEvent[]; hasMore?: boolean; source?: string; reason?: string; throughEventId?: number }>(
      `/runs/${runId}/rebuild-events${limit ? `?limit=${limit}` : ""}`,
    ),

  /** Tell the core what the window shows (focus, the open task, its view). The core decides every OS notification from it
   *  (src/bun/notification-policy.ts); the webview no longer posts or clears one. Fire-and-forget: `lib/presence-report.ts`
   *  debounces, dedupes and backs off. */
  reportPresence: (input: { focused: boolean; selectedTaskId: string | null; view: "run-panel" | "pipeline" | null }) =>
    j<{ ok: boolean }>("/app/presence", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  /** App-wide lifecycle event stream. Live-only (no replay) — subscribers
   *  see events from the moment they connect. Used by the toast hook in
   *  App.tsx to surface success / error / pending-input across every task
   *  without subscribing per-task. */
  subscribeGlobalEvents(
    onEvent: (e: GlobalEvent) => void,
    /** Connection state of this one stream (the board's poll cadence follows it). */
    onConnection?: (connected: boolean) => void,
  ): () => void {
    // `beat=1`: a heartbeat every second, which the busy banner reads instead
    // of probing `/health` over a connection it may not get (lib/core-busy.ts).
    const close = openEventStream(
      `${BASE}/events?${CORE_HEARTBEAT_PARAM}=1`,
      {
        onOpen: () => {
          setCoreHeartbeatConnected(true);
          onConnection?.(true);
        },
        onClose: () => {
          setCoreHeartbeatConnected(false);
          onConnection?.(false);
        },
        onMessage: (data) => {
          try {
            const parsed: unknown = JSON.parse(data);
            if (isCoreHeartbeatFrame(parsed)) {
              noteCoreHeartbeat({ dbOldestMs: parsed.db.oldestMs });
              return;
            }
            noteCoreFrame();
            if ((parsed as { type?: unknown }).type === "ping") return;
            onEvent(parsed as GlobalEvent);
          } catch { /* ignore */ }
        },
        // Logged so a future debug session has a breadcrumb when toasts stop
        // arriving (typically: stale token, backend restart). The reader
        // reconnects on its own except after a 401/403/404, so this is
        // informational — no UI surfacing.
        onError: (e) => { console.warn("[agetor] global events stream error", e); },
      },
      { headers: authHeaders() },
    );
    // Closing the stream ourselves never calls `onClose`, and beats stop
    // either way: without this the banner would call a stream nobody reads a
    // stalled core.
    return () => {
      close();
      setCoreHeartbeatConnected(false);
    };
  },

  /** App-level event stream — carries `quit_request` (the main process
   *  sends it when the user hits Cmd+Q while runs are active), `open_task`
   *  (a native-notification deep-link click), `harness_usage` (a fresh
   *  usage/quota snapshot from the background poller or a force-refresh —
   *  see `getAllUsage`/`refreshHarnessUsage`), and `agent_models_changed`
   *  (the model-discovery scheduler re-probed one or more harnesses and at
   *  least one catalog changed — refetch `listAgentModels`/
   *  `listHarnessModels`). No type whitelist here: every `AppEvent` variant
   *  is forwarded to `onEvent` as-is, so a new variant needs no change in
   *  this function. Live-only (no replay), so a consumer that keeps state fed
   *  by these events reads it again when `onConnection(true)` fires. */
  subscribeAppEvents(
    onEvent: (e: AppEvent) => void,
    /** Connection state of this one stream, each change once, `false` on unsubscribing too (`setClaudeExtStreamReady` follows it). */
    onConnection?: (connected: boolean) => void,
  ): () => void {
    let connected = false;
    const tell = (now: boolean): void => {
      if (now === connected) return;
      connected = now;
      onConnection?.(now);
    };
    const stop = openEventStream(
      `${BASE}/app/events`,
      {
        onOpen: () => tell(true),
        onClose: () => tell(false),
        onMessage: (data) => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === "ping") return;
            onEvent(parsed as AppEvent);
          } catch { /* ignore */ }
        },
        onError: (e) => { console.warn("[agetor] app events stream error", e); },
      },
      { headers: authHeaders() },
    );
    return () => {
      stop();
      // A stream that is stopped tells nobody itself, and the next one's `true` has to count as a change.
      tell(false);
    };
  },

  /** Tell the main process to quit, with the choice the user made in the
   *  QuitConfirmDialog: `tasks: "keep"` ("Quit and keep tasks running") leaves
   *  every agent host working; `"stop"` ("Stop all tasks and quit") stops
   *  them. Fire-and-forget: the response races process exit. `completely`
   *  repeats the "Quit Agetor Completely" intent of the `quit_request` that
   *  raised the dialog (the background core stops too). `retry: false`: the
   *  process is going away, a replay would only chase a dead socket. */
  forceQuit: (opts: { tasks: ForceQuitTasks; completely?: boolean }) =>
    j<{ ok: boolean }>(
      "/app/force-quit",
      {
        method: "POST",
        body: JSON.stringify({ tasks: opts.tasks, ...(opts.completely ? { completely: true } : {}) }),
      },
      { retry: false },
    ),

  /** "Keep Agetor running in the background" state (docs/plans/always-on-host.md
   *  §3.3). `fresh` bypasses the core's short status cache. */
  getBackground: (opts?: { fresh?: boolean }) =>
    j<BackgroundStatus>(`/background${opts?.fresh ? "?fresh=1" : ""}`),
  /** Registers the login item. `retry: false` on the mutations below: a replay
   *  after a lost answer could flip the switch back. */
  turnOnBackground: () =>
    j<BackgroundStatus>("/background", { method: "POST" }, { retry: false }),
  turnOffBackground: () =>
    j<BackgroundStatus>("/background", { method: "DELETE" }, { retry: false }),
  /** Boots the stopped supervisor now; 409 `{code}` when it can't. */
  startBackground: () =>
    j<BackgroundStatus>("/background/start", { method: "POST" }, { retry: false }),
  /** Opens System Settings › Login Items. */
  openLoginItems: () =>
    j<{ ok: true }>("/background/open-settings", { method: "POST" }, { retry: false }),
  getRemoteAccess: () => j<RemoteAccessStatus>("/remote-access"),
  /** Turning remote access ON is native-only (the Remote Access… box); the
   *  webview can only turn it off. */
  turnOffRemoteAccess: () =>
    j<RemoteAccessStatus>("/remote-access", { method: "DELETE" }, { retry: false }),
  /** The paired phones and why a row is not trusted. There is no route that pairs a phone or changes its level: only the app's native window does. */
  getRemoteDevices: () => j<RemoteDevicesResult>("/remote-access/devices"),
  revokeRemoteDevice: (id: string) =>
    j<{ ok: true }>(`/remote-access/devices/${encodeURIComponent(id)}`, { method: "DELETE" }, { retry: false }),
  revokeAllRemoteDevices: () => j<{ ok: true }>("/remote-access/devices", { method: "DELETE" }, { retry: false }),
  getRemoteLog: (opts: { limit?: number; beforeSeq?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.beforeSeq !== undefined) q.set("beforeSeq", String(opts.beforeSeq));
    const qs = q.size > 0 ? `?${q.toString()}` : "";
    return j<RemoteLogResult>(`/remote-access/log${qs}`);
  },
  /** The name phones show for this Mac (at most 40 characters). */
  setMacName: (name: string) =>
    j<void>("/preferences/remoteMacName", { method: "PUT", body: JSON.stringify({ value: name }) }),

  /** How long a phone that isn't used stays paired. */
  setDeviceExpiry: (choice: DeviceExpiry) =>
    j<void>(`/preferences/${DEVICE_EXPIRY_PREF}`, { method: "PUT", body: JSON.stringify({ value: choice }) }),

  subscribeRun(runId: string, onEvent: (e: RunEvent) => void): () => void {
    return openEventStream(
      `${BASE}/runs/${runId}/events`,
      {
        onMessage: (data) => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === "ping") return;
            onEvent(parsed as RunEvent);
          } catch { /* ignore */ }
        },
        onError: (e) => { console.warn("[agetor] run events stream error", runId, e); },
      },
      { headers: authHeaders() },
    );
  },
  /** Unified task-level event stream: every run's events, merged in id
   *  order. Replaces per-run subscriptions for the run panel so the user
   *  sees the whole conversation as one scrollback.
   *
   *  `onReplayMeta`, when supplied, receives the named `replay_meta` frame the
   *  server sends as the FIRST frame of every (re)connect — the bounded
   *  replay window's earliest event id and whether older history exists
   *  (drives the run panel's "Load earlier" button). It's a *named* SSE
   *  event (`event: replay_meta`), invisible to `onmessage`, so registering
   *  the listener only when a caller asks for it costs nothing for callers
   *  that don't care.
   *
   *  The meta also tells how the server answered a reconnect: `resumedAfter`
   *  is the event id the replay continued after (only newer rows follow), and
   *  `snapshotRequired` means the server could not resume (a gap, or too much
   *  to send) and sent a fresh bounded window the caller must reset to.
   *  `openEventStream` remembers the last SSE id and sends it as
   *  `Last-Event-ID` on every reconnect, so resumption needs no caller code. */
  subscribeTask(
    taskId: string,
    onEvent: (e: RunEvent) => void,
    onReplayMeta?: (meta: TaskEventsReplayMeta) => void,
  ): () => void {
    return openEventStream(
      `${BASE}/tasks/${taskId}/events`,
      {
        onMessage: (data) => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === "ping") return;
            onEvent(parsed as RunEvent);
          } catch { /* ignore */ }
        },
        // Named frame: invisible to `onMessage`, so registering it only when
        // a caller asks costs nothing for callers that don't care.
        events: onReplayMeta
          ? {
              [TASK_EVENTS_REPLAY_META_EVENT]: (data) => {
                // Tolerant shape check: a malformed meta is dropped, never cast.
                const meta = parseReplayMeta(data);
                if (meta) onReplayMeta(meta);
              },
            }
          : undefined,
        onError: (e) => { console.warn("[agetor] task events stream error", taskId, e); },
      },
      { headers: authHeaders() },
    );
  },
};

// The Create-all-PRs button gate reads each repository's forge identity through
// a module cache (`provider-info-cache.ts`); this is its one network source.
setProviderInfoFetcher(async (path) => {
  const info = await api.getProviderInfo(path);
  return { host: info.host, owner: info.owner, name: info.name, remoteHost: info.remoteHost };
});
