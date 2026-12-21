/**
 * The `/claude-ext` routes (docs/plans/claude-mcp-plugins-parity.md §3.13). `server.ts` holds each key and a one-line delegate;
 * who may call them is in `ROUTE_POLICY`. What every request needs is here, once: its scope, the CLI caller's access to the
 * accounts it writes to, the response budget, the jobs, the error bodies, and the last look at what leaves the core.
 */

import { randomUUID } from "node:crypto";
import { cutTo, escapeControlChars, stripControls } from "../../shared/terminal-text.ts";
import {
  ACCEPT_REPLACE_PARAM,
  isExtPending,
  mcpSecretValues,
  redactHookConfig,
  redactMcpConfig,
  scrubSecrets,
  type ClaudeExtRoute,
  type ClaudeExtRoutes,
  type ExtChangeResult,
  type ExtErrorBody,
  type ExtJob,
  type ExtOk,
  type ExtPending,
  type ExtScope,
  type HooksResponse,
  type PluginOptionsResponse,
  type PluginsResponse,
  type ServersResponse,
} from "../../shared/claude-ext.ts";
import type { AppEvent } from "../../shared/types.ts";
import { currentGitHelperAuthority } from "../core-spawn.ts";
import { isDbWorkerError } from "../route-policy.ts";
import { withAcceptedReplacements } from "./account-write.ts";
import type { ClaudeRestartResult } from "../orchestrator.ts";
import type { ClaudeExt } from "./index.ts";
import { whileChanging } from "./session.ts";
import { ExtError, type CopyOutcome, type ExtSession } from "./types.ts";

/** Every preference with this prefix is the manager's own: never listed, and refused in `PUT /preferences/:key`. */
export const CLAUDE_EXT_PREF_PREFIX = "claudeExt:";

/** The webview has about six connections and needs three for streams, so a long request gives its own back after this long. */
const BUDGET_MS = 1_500;
const JOB_KEPT_MS = 10 * 60_000;
const CENSUS_OLD_MS = 24 * 60 * 60_000;
/** The window reads the servers every few seconds: an old census that cannot be renewed is not tried each time. */
const CENSUS_RETRY_MS = 60 * 60_000;
const MESSAGE_MAX_CHARS = 4_000;

type Services = Omit<ClaudeExt, "approvals" | "context" | "launchHold">;

export interface ClaudeExtRoutesDeps {
  /** `getClaudeExt`: nothing is built before the first request. */
  ext(): Services;
  /** `gateStackMemberRoots`: the refusal when the CLI caller may not reach one of the accounts' folders. */
  gateAccounts(req: Request, harnessIds: readonly string[]): Promise<Response | null>;
  /** `restartClaudeSession` (orchestrator.ts). */
  restartSession(taskId: string): Promise<ClaudeRestartResult>;
  /** `claudeExtTaskChanged`. */
  taskChanged(taskId: string): void;
  tell(event: AppEvent): void;
  headers(req: Request): Record<string, string>;
  now?: () => number;
  budgetMs?: number;
  /** Tests only: when each account's duplicates were last asked for. */
  censusAskedAt?: Map<string, number>;
}

/* ── The table ──────────────────────────────────────────────────────────── */

const JOB_ROUTE = "GET /claude-ext/jobs/:id";
type WorkRoute = Exclude<ClaudeExtRoute, typeof JOB_ROUTE>;
type TaskOnlyRoute =
  | "GET /claude-ext/overview"
  | "POST /claude-ext/servers/:name/toggle"
  | "POST /claude-ext/asks/:id/answer"
  | "POST /claude-ext/session/apply"
  | "POST /claude-ext/session/restart";

type BodyOf<R extends WorkRoute> = ClaudeExtRoutes[R]["body"];
type AnswerOf<R extends WorkRoute> = Exclude<ClaudeExtRoutes[R]["response"], ExtPending>;

interface Call<R extends WorkRoute> {
  ext: Services;
  scope: R extends TaskOnlyRoute ? { task: string } : ExtScope;
  /** The account that answers. */
  harnessId: string;
  /** The path's `:name` or `:id`. */
  param: string;
  query: URLSearchParams;
  /** An object when the route takes a body. What is in it was checked by nobody yet. */
  body: BodyOf<R>;
}

/** The flags follow from the shared types, so a route cannot answer `ExtPending` where its type does not say so. */
type Spec<R extends WorkRoute> = {
  run(call: Call<R>): AnswerOf<R> | Promise<AnswerOf<R>>;
  /** Redacts what `run` answered once more. `secrets`: the ones this request brought. */
  again?(answer: AnswerOf<R>, secrets: readonly string[]): AnswerOf<R>;
  /** It starts `claude` commands: equal reads at the same time share one answer. */
  share?: true;
} & (ExtPending extends ClaudeExtRoutes[R]["response"] ? { long: true } : { long?: undefined })
  & (BodyOf<R> extends undefined ? { body?: undefined } : { body: true })
  & (R extends TaskOnlyRoute ? { taskOnly: true } : { taskOnly?: undefined });

type Table = { [R in WorkRoute]: Spec<R> };

const OK = { ok: true } as const;
const invalid = (message: string): ExtError => new ExtError("invalid", message);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An answer of a change that a stack copy followed: `mirrored`, and what the copy did not bring (`ExtChangeResult`). Nothing more
 * for a change no copy follows.
 */
function answerWithCopy(copy: CopyOutcome): ExtOk {
  const answer: ExtOk & Pick<ExtChangeResult, "mirrored" | "kept" | "note"> = {
    ...OK,
    ...(copy.stacked ? { mirrored: copy.copied } : {}),
    ...(copy.kept.length > 0 ? { kept: copy.kept } : {}),
    ...(copy.note === undefined ? {} : { note: copy.note }),
  };
  return answer;
}

/** Text from Claude or a plugin, as it may be shown. */
const showable = (text: string, secrets: readonly string[] = []): string => cutTo(stripControls(scrubSecrets(text, secrets), true), MESSAGE_MAX_CHARS);

/** An `error` beside an answer: why a server did not connect, or a plugin did not load. */
const errorAgain = <T extends { error?: string }>(answer: T, secrets?: readonly string[]): T =>
  (typeof answer.error === "string" ? { ...answer, error: showable(answer.error, secrets) } : answer);

/** `project.entry` stays as it is: it is the repository's own text, shown because the user decides on it. */
const serversAgain = (answer: ServersResponse): ServersResponse => ({
  ...answer,
  servers: answer.servers.map((row) => errorAgain({ ...row, config: row.config && redactMcpConfig(row.config) }, mcpSecretValues(row.config))),
});
const hooksAgain = (answer: HooksResponse): HooksResponse => ({
  ...answer,
  hooks: answer.hooks.map((row) => ({ ...row, config: redactHookConfig(row.config) })),
});
const pluginsAgain = (answer: PluginsResponse): PluginsResponse => ({ ...answer, installed: answer.installed.map((row) => errorAgain(row)) });

const optionsAgain = (answer: PluginOptionsResponse): PluginOptionsResponse => ({
  ...answer,
  options: answer.options.map((o) => (o.sensitive ? { ...o, value: undefined, default: undefined } : o)),
});

const liveSession = (ext: Services, scope: ExtScope): ExtSession | undefined =>
  ("task" in scope ? ext.sessions.live().find((s) => s.taskId === scope.task) : undefined);

function makeTable(deps: ClaudeExtRoutesDeps, refreshOldCensus: (ext: Services, answer: ServersResponse) => void): Table {
  return {
    "GET /claude-ext/overview": { taskOnly: true, run: ({ ext, scope }) => ext.notices.overview(scope.task) },

    "GET /claude-ext/servers": {
      run: async ({ ext, scope }) => {
        const answer = await ext.servers.list(scope);
        refreshOldCensus(ext, answer);
        return answer;
      },
      again: serversAgain,
    },
    "POST /claude-ext/servers": {
      long: true,
      body: true,
      run: ({ ext, scope, body }) => ext.servers.add(scope, body),
      again: (answer, secrets) => ({ ...answer, failed: answer.failed.map((f) => errorAgain(f, secrets)) }),
    },
    "PUT /claude-ext/servers/:name": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.servers.edit(scope, param, body) },
    "DELETE /claude-ext/servers/:name": {
      long: true,
      run: ({ ext, scope, param, query }) => {
        const from = query.get("scope");
        if (from !== "user" && from !== "local" && from !== "project") throw invalid("Say where the server is stored: scope is user, local or project");
        return ext.servers.remove(scope, param, from, query.get("own") === "1");
      },
    },
    "POST /claude-ext/servers/:name/toggle": {
      taskOnly: true,
      long: true,
      body: true,
      run: ({ ext, scope, param, body }) => {
        if (typeof body.enabled !== "boolean") throw invalid("Say whether the server is on: enabled is true or false");
        return ext.servers.toggle(scope, param, body.enabled);
      },
    },
    "POST /claude-ext/servers/:name/reconnect": { long: true, run: ({ ext, scope, param }) => ext.servers.reconnect(scope, param), again: errorAgain },
    "POST /claude-ext/servers/:name/sign-in": { run: ({ ext, scope, param }) => ext.servers.startSignIn(scope, param) },
    "POST /claude-ext/servers/:name/sign-in/callback": {
      long: true,
      body: true,
      run: ({ ext, scope, param, body }) => ext.servers.submitCallback(scope, param, body.url),
      again: errorAgain,
    },
    "POST /claude-ext/servers/:name/sign-in/cancel": {
      run: ({ ext, scope, param }) => {
        ext.servers.cancelSignIn(scope, param);
        return OK;
      },
    },
    "POST /claude-ext/servers/:name/sign-out": { long: true, run: ({ ext, scope, param }) => ext.servers.signOut(scope, param) },
    "POST /claude-ext/connectors": { long: true, body: true, run: ({ ext, scope, body }) => ext.servers.addConnector(scope, body) },
    "GET /claude-ext/census": { run: async ({ ext, harnessId }) => ({ census: await ext.census.stored(harnessId) }) },
    "POST /claude-ext/census": {
      long: true,
      run: async ({ ext, harnessId }) => {
        const census = await ext.census.run(harnessId);
        ext.notices.changed(harnessId);
        return { census };
      },
    },
    "PUT /claude-ext/census": {
      body: true,
      run: async ({ ext, harnessId, body }) => {
        if (typeof body.server !== "string" || (body.connector !== null && typeof body.connector !== "string")) {
          throw invalid("Name the server, and the connector or null to show it again");
        }
        await ext.census.pick(harnessId, body.server, body.connector);
        ext.notices.changed(harnessId);
        return { census: await ext.census.stored(harnessId) };
      },
    },
    "POST /claude-ext/project-servers/:name/approve": {
      long: true,
      body: true,
      run: ({ ext, scope, param, body }) => ext.servers.approve(scope, param, body),
      again: errorAgain,
    },
    "POST /claude-ext/project-servers/:name/reject": {
      long: true,
      body: true,
      run: ({ ext, scope, param, body }) => ext.servers.reject(scope, param, body),
      again: errorAgain,
    },
    "POST /claude-ext/asks/:id/answer": {
      taskOnly: true,
      body: true,
      run: async ({ ext, scope, param, body }) => {
        await ext.asks.answerParkedAsk(scope.task, param, body);
        deps.taskChanged(scope.task);
        return OK;
      },
    },

    "GET /claude-ext/plugins": { share: true, run: ({ ext, scope }) => ext.plugins.list(scope), again: pluginsAgain },
    "POST /claude-ext/plugins/install": { long: true, body: true, run: ({ ext, scope, body }) => ext.plugins.install(scope, body) },
    "GET /claude-ext/plugins/:id": { share: true, run: ({ ext, scope, param }) => ext.plugins.details(scope, param) },
    "POST /claude-ext/plugins/:id/update": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.plugins.update(scope, param, body) },
    "POST /claude-ext/plugins/:id/turn-on": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.plugins.enable(scope, param, body) },
    "POST /claude-ext/plugins/:id/turn-off": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.plugins.disable(scope, param, body) },
    "POST /claude-ext/plugins/:id/uninstall": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.plugins.uninstall(scope, param, body) },
    "GET /claude-ext/plugins/:id/options": { share: true, run: ({ ext, scope, param }) => ext.plugins.options(scope, param), again: optionsAgain },
    "PUT /claude-ext/plugins/:id/options": {
      long: true,
      body: true,
      run: ({ ext, scope, param, body }) => ext.plugins.setOptions(scope, param, body),
      again: (answer, secrets) => (answer.notSaved ? { ...answer, notSaved: answer.notSaved.map((n) => ({ ...n, message: showable(n.message, secrets) })) } : answer),
    },
    "POST /claude-ext/marketplaces": { long: true, body: true, run: ({ ext, scope, body }) => ext.plugins.addMarketplace(scope, body) },
    "DELETE /claude-ext/marketplaces/:name": { long: true, run: ({ ext, scope, param }) => ext.plugins.removeMarketplace(scope, param) },
    "POST /claude-ext/marketplaces/:name/update": { long: true, run: ({ ext, scope, param }) => ext.plugins.updateMarketplace(scope, param) },

    "GET /claude-ext/skills": { run: ({ ext, scope }) => ext.skills.list(scope) },
    // Every change below can wait for a lock, a copy to the stack's other accounts and a reload: an answer or a job by 1.5 s.
    "POST /claude-ext/skills": { long: true, body: true, run: ({ ext, scope, body }) => ext.skills.create(scope, body) },
    "POST /claude-ext/skills/reload": { long: true, run: ({ ext, scope }) => ext.skills.reload(scope) },
    "PUT /claude-ext/skills/:name/state": { long: true, body: true, run: ({ ext, scope, param, body }) => ext.skills.setState(scope, param, body) },
    "POST /claude-ext/skills/import/preview": { long: true, body: true, run: ({ ext, scope, body }) => ext.skills.previewImport(scope, body) },
    "POST /claude-ext/skills/import": { long: true, body: true, run: ({ ext, scope, body }) => ext.skills.importPreviewed(scope, body) },

    "GET /claude-ext/rules": { run: ({ ext, scope }) => ext.rules.list(scope) },
    "POST /claude-ext/rules": { long: true, body: true, run: ({ ext, scope, body }) => ext.rules.add(scope, body) },
    "POST /claude-ext/rules/remove": { long: true, body: true, run: ({ ext, scope, body }) => ext.rules.remove(scope, body) },
    "POST /claude-ext/folders": { long: true, body: true, run: ({ ext, scope, body }) => ext.rules.addFolder(scope, body) },
    "POST /claude-ext/folders/remove": { long: true, body: true, run: ({ ext, scope, body }) => ext.rules.removeFolder(scope, body) },
    "GET /claude-ext/hooks": { run: ({ ext, scope }) => ext.hooks.list(scope), again: hooksAgain },
    "POST /claude-ext/hooks": { long: true, body: true, run: ({ ext, scope, body }) => ext.hooks.add(scope, body) },
    "POST /claude-ext/hooks/update": { long: true, body: true, run: ({ ext, scope, body }) => ext.hooks.update(scope, body) },
    "POST /claude-ext/hooks/remove": { long: true, body: true, run: ({ ext, scope, body }) => ext.hooks.remove(scope, body) },
    "POST /claude-ext/settings/undo": {
      long: true,
      body: true,
      run: async ({ ext, harnessId, body }) => {
        const account = ext.accountsOfBackup(body.backupId)[0] ?? harnessId;
        const copy = await ext.settings.undo(body.backupId);
        try {
          await ext.propagate.afterChange(account, { kind: "settings" });
        } catch (err) {
          // The file is put back: saying it failed would be wrong. Claude reads its settings by itself.
          console.warn(`[agetor:claude-ext] an undo is stored, but the app was not told: ${nameOf(err)}`);
        }
        return answerWithCopy(copy);
      },
    },

    "GET /claude-ext/account": {
      run: ({ ext, scope }) => ext.account.get(scope),
      again: (answer) => (answer.signInError === undefined ? answer : { ...answer, signInError: showable(answer.signInError) }),
    },
    "POST /claude-ext/account/sign-in": { run: ({ ext, scope }) => ext.account.startSignIn(scope) },
    "POST /claude-ext/account/sign-in/code": {
      body: true,
      run: async ({ ext, scope, body }) => {
        await ext.account.submitCode(scope, body);
        return OK;
      },
    },

    "POST /claude-ext/reload": {
      long: true,
      run: async ({ ext, scope }) => {
        // A task's own session or nothing: while its connection is down, a helper session's reload would be told as the task's.
        const session = liveSession(ext, scope) ?? (await ext.sessions.get(scope));
        return { ...OK, ...(await ext.propagate.reload(session)) };
      },
    },
    "POST /claude-ext/session/apply": {
      taskOnly: true,
      long: true,
      body: true,
      run: async ({ ext, scope, body }): Promise<ExtChangeResult> => {
        if (body.mode !== "now" && body.mode !== "next-session") throw invalid('mode is "now" or "next-session"');
        const session = liveSession(ext, scope);
        if (!session) return { ...OK, waiting: 0, held: false, note: "This task has no running session. Its next one starts with every change." };
        return { ...OK, ...(await ext.propagate.apply(session, body.mode)) };
      },
    },
    "POST /claude-ext/session/restart": {
      taskOnly: true,
      run: async ({ scope }) => {
        const done = await deps.restartSession(scope.task);
        if (!done.ok) {
          throw new ExtError(done.code, {
            "ext-busy": done.code === "ext-busy" && done.notReady
              ? "This session can't be restarted at the moment: it is starting or ending, waiting for your answer, or out of reach. Try again in a moment."
              : "Claude is still working on this task. Restart the session when it is done.",
            "ext-not-confirmed": "The session was told to end, but it could not be checked that it has. Try again in a moment.",
            "not-found": "This task has no Claude session to restart.",
          }[done.code]);
        }
        return OK;
      },
    },
  };
}

/* ── One request ────────────────────────────────────────────────────────── */

/** Exactly one of `task` and `harness`, once. */
function scopeOf(query: URLSearchParams): ExtScope {
  const task = query.getAll("task");
  const harness = query.getAll("harness");
  const [id] = [...task, ...harness];
  if (task.length + harness.length !== 1 || !id) throw invalid("Name a task or an account: exactly one of the query parameters task and harness");
  return task.length === 1 ? { task: id } : { harness: id };
}

/** The values of a request no answer may repeat. Which of a plugin's options are sensitive is not known here, so all of them are. */
function secretsOf(body: unknown): string[] {
  if (!isObject(body)) return [];
  const texts = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(texts) : typeof v === "string" && v.length >= 4 ? [v] : []);
  const signIn = "code" in body ? [...texts(body.code), ...(typeof body.code === "string" ? texts(body.code.split("#")) : []), ...texts(body.state)] : [];
  return [...mcpSecretValues(body), ...(isObject(body.values) ? Object.values(body.values).flatMap(texts) : []), ...signIn];
}

interface Failure {
  status: number;
  body: ExtErrorBody;
}

const nameOf = (err: unknown): string => (err instanceof Error ? err.name : "unknown error");

/** What a failed request answers. Only an `ExtError` was written to be shown: any other message can quote a definition or Claude's output. */
function failureOf(route: string, err: unknown, secrets: readonly string[]): Failure {
  if (err instanceof ExtError) {
    return { status: err.status, body: { ...extrasOf(err, secrets), error: showable(err.message, secrets), code: err.code } as ExtErrorBody };
  }
  console.error(`[agetor:claude-ext] ${route} failed: ${nameOf(err)}`);
  // No code: the list of codes is closed, and none of them says this.
  return { status: 500, body: { error: "Something went wrong in Agetor. Try again." } as ExtErrorBody };
}

const shownCommand = (command: string): string => command.split("\n").map((line) => escapeControlChars(line)).join("\n");

/**
 * What an error carries beside its message, as it may be shown. What another account of a stack holds is the user's own text
 * (a rule, a hook's command, a folder): it is scrubbed and cut like any other text from a settings file. The `accept` token is
 * only ids. A command that is to be confirmed is the marketplace's text, shown whole so that it can be judged: only what would
 * not show, or would show as something else, is written as an escape. What runs is what `claude` has under the hash.
 */
function extrasOf(err: ExtError, secrets: readonly string[]): object {
  const extra: unknown = err.extra;
  if (!isObject(extra)) return {};
  if (err.code === "ext-confirm-command") return typeof extra.command === "string" ? { ...extra, command: shownCommand(extra.command) } : extra;
  if (err.code !== "ext-stack-replaces") return extra;
  const replaces = Array.isArray(extra.replaces) ? extra.replaces : [];
  return {
    ...extra,
    replaces: replaces.filter(isObject).map((r) => ({
      ...r,
      label: typeof r.label === "string" ? showable(r.label, secrets) : "",
      text: typeof r.text === "string" ? showable(r.text, secrets) : "",
    })),
  };
}

/** The routes layer's own 503 (`applyRoutePolicy`) for a job, whose request was answered long before. */
function jobFailureOf(route: string, err: unknown, secrets: readonly string[]): Failure {
  if (!isDbWorkerError(err)) return failureOf(route, err, secrets);
  const body = err.name === "DbRestartingError"
    ? { error: "database restarting", code: "db-restarting" }
    : { error: "database unavailable", code: "db-unavailable" };
  return { status: 503, body: body as unknown as ExtErrorBody };
}

interface Job {
  /** Null while it runs. */
  endedAt: number | null;
  shown: ExtJob;
}

export interface ClaudeExtRouter {
  /** Answers one request. `given`: the body, where `server.ts` read it. Rejects only with a database worker error, which the routes layer answers. */
  handle(route: ClaudeExtRoute, req: Request, given?: unknown): Promise<Response>;
}

export function makeClaudeExtRoutes(deps: ClaudeExtRoutesDeps): ClaudeExtRouter {
  const now = deps.now ?? Date.now;
  const budgetMs = deps.budgetMs ?? BUDGET_MS;
  const jobs = new Map<string, Job>();
  /** The reads under way that others may share: callers of one Git authority, as what git could read differs between them. */
  const shared = new Map<string, Promise<unknown>>();
  const censusAskedAt = deps.censusAskedAt ?? new Map<string, number>();

  const table = makeTable(deps, (ext, { context, censusAt }) => {
    if (censusAt === null || now() - censusAt < CENSUS_OLD_MS) return;
    // One that is over says nothing any more, and its account may be gone.
    for (const [id, at] of censusAskedAt) if (now() - at >= CENSUS_RETRY_MS) censusAskedAt.delete(id);
    if (censusAskedAt.has(context.harnessId)) return;
    censusAskedAt.set(context.harnessId, now());
    ext.census.scheduleRefresh(context.harnessId);
  });

  const answer = (req: Request, body: object, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...deps.headers(req) } });

  function forgetOldJobs(): void {
    for (const [id, job] of jobs) if (job.endedAt !== null && now() - job.endedAt >= JOB_KEPT_MS) jobs.delete(id);
  }

  /** The answer when it is there in time, else a job that goes on. */
  async function withinBudget(work: Promise<object>, leftMs: number, failed: (err: unknown) => Failure, ended: () => void): Promise<object> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, leftMs));
    });
    const first = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    if (first) return first;

    forgetOldJobs();
    const job: Job = { endedAt: null, shown: { state: "running" } };
    const jobId = randomUUID();
    jobs.set(jobId, job);
    void work
      .then((result): ExtJob => ({ state: "done", result }), (err: unknown): ExtJob => {
        const { status, body } = failed(err);
        return { state: "failed", status, error: body };
      })
      .then((shown) => {
        job.shown = shown;
        job.endedAt = now();
        ended();
      })
      .catch((err: unknown) => console.warn(`[agetor:claude-ext] telling the app about an ended job failed: ${nameOf(err)}`));
    return { pending: true, jobId } satisfies ExtPending;
  }

  async function run<R extends WorkRoute>(route: R, req: Request, given: unknown, secrets: string[]): Promise<Response> {
    const started = performance.now();
    const spec = table[route];
    const query = new URL(req.url).searchParams;
    const scope = scopeOf(query);
    if (spec.taskOnly && !("task" in scope)) throw invalid("This can only be asked for a task");
    const params = (req as Request & { params?: Record<string, string> }).params ?? {};
    const body = spec.body ? (given === undefined ? await req.json().catch(() => null) : given) : undefined;
    if (spec.body && !isObject(body)) throw invalid("The request needs a JSON object as its body");
    secrets.push(...secretsOf(body));

    const ext = deps.ext();
    const { harnessId, accounts } = await ext.accountsOf(scope);
    const changes = !route.startsWith("GET ");
    if (changes) {
      // An id names the file it puts back, which can be another account's than the one the request names, and an account that
      // gets an entry of its own back, which can have left that one's stack since.
      const [other, ...givenBack] = route === "POST /claude-ext/settings/undo" ? ext.accountsOfBackup((body as { backupId: string }).backupId) : [];
      const refused = await deps.gateAccounts(req, other === undefined ? accounts : [...new Set([...accounts, ...(await ext.accountsOf({ harness: other })).accounts, ...givenBack])]);
      if (refused) return refused;
    }

    const call = { ext, scope, harnessId, param: params.name ?? params.id ?? "", query, body } as Call<R>;
    const work = async (): Promise<object> => {
      const result = await spec.run(call);
      return spec.again ? spec.again(result, secrets) : result;
    };

    if (!changes) {
      if (!spec.share) return answer(req, await work());
      const key = JSON.stringify([route, scope, call.param, currentGitHelperAuthority()]);
      let reading = shared.get(key);
      if (!reading) {
        const mine = work().finally(() => {
          if (shared.get(key) === mine) shared.delete(key);
        });
        shared.set(key, (reading = mine));
      }
      return answer(req, (await reading) as object);
    }

    // A read that began before the change ended may show the state before it: the next one does not join it. The sessions it
    // asks stay until it ends, the core does not idle out under it, and what it would replace on a stack's other accounts is
    // what the request accepted, also in a job.
    const change = whileChanging(() => withAcceptedReplacements(query.get(ACCEPT_REPLACE_PARAM), work)).finally(() => shared.clear());
    if (!spec.long) return answer(req, await change);
    const result = await withinBudget(change, budgetMs - (performance.now() - started), (err) => jobFailureOf(route, err, secrets), () => {
      deps.tell({ type: "claude_ext_changed", harnessId, ...("task" in scope ? { taskId: scope.task } : {}) });
    });
    return answer(req, result, isExtPending(result) ? 202 : 200);
  }

  return {
    async handle(route, req, given) {
      const secrets: string[] = [];
      try {
        if (route !== JOB_ROUTE) return await run(route, req, given, secrets);
        forgetOldJobs();
        // The id alone names it: an account removed meanwhile must not hide how its removal's last job ended.
        const job = jobs.get((req as Request & { params?: Record<string, string> }).params?.id ?? "");
        if (!job) throw new ExtError("not-found", "Agetor no longer knows how that ended. Look at the list again.");
        return answer(req, job.shown);
      } catch (err) {
        if (isDbWorkerError(err)) throw err;
        const { status, body } = failureOf(route, err, secrets);
        return answer(req, body, status);
      }
    },
  };
}
