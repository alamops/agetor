import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import type { AgetorClient, CoreInfo } from "../api-client.ts";
import type { Task, RunEvent, HarnessLimitState, HarnessStack } from "../../shared/types.ts";
import { CREW_TASK_STATUS_PREFIX, crewFileScopes, parseCrewTaskNotice } from "../../shared/crew-lead.ts";
import { crewTaskNoticeText, browserShotsLine, gitNoticeLine } from "../chat-notices.ts";
import { parseBrowserShots } from "../../shared/browser-tools.ts";
import { parseGitNotice } from "../../shared/crew-git.ts";
import { FX_RECOVERY_STATUS_PREFIX, HARNESS_SWAP_STATUS_PREFIX, commitPushPrompt, isInternalStatusSentinel } from "../../shared/types.ts";
import { formatHarnessSwapNotice, parseHarnessSwapNotice, stackPositionText } from "../../shared/harness-stack.ts";
import {
  fxAutoResumeCountdownText,
  fxRecoveryNoticeText,
  isTaskFxPaused,
  parseFxRecoveryPayload,
} from "../../shared/fx-recovery.ts";
import { userMessageLines, type PlainLine } from "../../shared/user-message.ts";
import { COMPACTION_SUMMARY_LABEL, compactionSummaryLine } from "../../shared/compaction.ts";
import { type Crew, EARLIER_TASKS_ID, queuedStartText } from "../../shared/crew.ts";
import { pipelineStepProgress, splitHandoffMessage } from "../../shared/pipeline.ts";
import { mayContainHandoffOpenTag } from "../../shared/handoff-locator.ts";
import { HANDOFF_DIGEST_LABEL, collapseHandoffPromptSpans, handoffDigestLine } from "../../shared/handoff-digest.ts";
import { escapeControlChars, escapeFreeText, truncateText } from "../../shared/terminal-text.ts";
import {
  parseSentFilesToolUse,
  parseSentFilesToolResult,
  sanitizeToolResultAttachments,
  sentFilesSummaryLine,
  type SentFilesRequest,
  type SentFilesResult,
} from "../../shared/sent-files.ts";
import { useTasks } from "./useTasks.ts";
import { crewForDir, useCrews } from "./useCrews.ts";
import { useHarnessStacks } from "./useHarnessStacks.ts";
import { stackMarkers } from "../stack-display.ts";
import { useCoalescedStream, eventKey } from "./useCoalescedStream.ts";
import { useSpinner } from "./useSpinner.ts";
import { useGlobalEvents, type Toast } from "./useGlobalEvents.ts";
import { Composer } from "./Composer.tsx";
import { AnswerOverlay } from "./AnswerOverlay.tsx";
import { runControl, resumableRunId } from "../run-logic.ts";
import { Logo } from "./logo.tsx";
import { fileScopeForTask, fileScopesForTask } from "./at-complete.ts";
import { splitNamedScopePath } from "../../shared/file-scope.ts";
import { isMultiRepoTask } from "../../shared/multi-repo.ts";
import { addScopeRoots, buildFileEntries, type FileEntry } from "../../shared/at-file-filter.ts";
// `../at-warn.ts` is owned by a sibling — import its pure exports only, never edit the file.
import { discoveredExtensionNames, filterUnresolvedRefs } from "../at-warn.ts";
import { trimmedResultNote } from "../commands/logs.ts";
import { isHiddenToolEvent } from "../../shared/tool-visibility.ts";
import { cursorAskFromToolUse, cursorAskPlainLines } from "../../shared/cursor-ask.ts";
import { supersededToolUseIndexes } from "../../shared/tool-use-revisions.ts";

type Mode = "nav" | "compose" | "answer";

// Surface the most actionable columns first.
const COLUMN_ORDER = ["running", "blocked", "review", "ready", "backlog", "done"];

/** One board row: the task plus its nesting depth — `1` for a pipeline step
 *  task listed under its expanded parent, `2` for a helper task listed under
 *  the step that asked for it, `0` for everything else. */
export interface DashboardRow {
  task: Task;
  depth: 0 | 1 | 2;
}

/** The project a task belongs to. A task that names none is one of Earlier tasks. */
const crewIdOf = (task: Task): string => task.crewLeadOf ?? task.crewId ?? EARLIER_TASKS_ID;

/**
 * Pure board-row builder for the dashboard's task list (L-CLI10). Archived
 * tasks are dropped; hidden pipeline tasks (`pipelineParentId` set,
 * docs/plans/pipelines.md D11) are dropped too UNLESS their parent's id is
 * in `expandedParents` — then they render right under that parent: step tasks
 * at `depth: 1` in creation order, each followed by its helper tasks
 * (`helperOfTaskId`) at `depth: 2`, so either can be selected and its
 * transcript streamed (a parent never has a transcript of its own). A helper
 * whose step row isn't listed comes after the steps. Top-level rows keep the
 * actionable-columns-first `COLUMN_ORDER` sort; a hidden row's own column
 * never reorders it away from its parent. Orphans (parent row gone) stay
 * hidden — there is no parent row to expand them under; `agetor ls --steps`
 * still lists them.
 *
 * With `crewId` only the tasks of that project are listed. Its orchestrator's
 * own task is never a row here: the dashboard gives it one above the tasks.
 */
export function dashboardRows(tasks: Task[], expandedParents: ReadonlySet<string>, crewId: string | null = null): DashboardRow[] {
  const live = tasks.filter((t) => t.archivedAt == null);
  const top = live
    .filter((t) => t.pipelineParentId == null && t.crewLeadOf == null && (crewId === null || crewIdOf(t) === crewId))
    .sort((a, b) => COLUMN_ORDER.indexOf(a.column) - COLUMN_ORDER.indexOf(b.column));
  const rows: DashboardRow[] = [];
  for (const t of top) {
    rows.push({ task: t, depth: 0 });
    if (t.pipelineId && expandedParents.has(t.id)) {
      const hidden = live
        .filter((s) => s.pipelineParentId === t.id)
        .sort((a, b) => a.createdAt - b.createdAt);
      const steps = hidden.filter((s) => !s.helperOfTaskId);
      const helpers = hidden.filter((s) => s.helperOfTaskId);
      for (const step of steps) {
        rows.push({ task: step, depth: 1 });
        for (const h of helpers) if (h.helperOfTaskId === step.id) rows.push({ task: h, depth: 2 });
      }
      for (const h of helpers) {
        if (!steps.some((step) => step.id === h.helperOfTaskId)) rows.push({ task: h, depth: 2 });
      }
    }
  }
  return rows;
}

/**
 * The task header's active-account line (`<label> · 2/3`), or null when the
 * account is in no stack. Mirrors the webview RunPanel's line and the CLI's
 * `· 2/3` suffix. A one-member stack has nothing to fail over to, so its line
 * is the bare label with no `1/1` position (review N1). Labels are
 * caller-escaped before rendering.
 */
export function activeAccountLine(
  task: Pick<Task, "agent">,
  stacks: readonly HarnessStack[],
): string | null {
  const stack = stacks.find((st) => st.members.some((m) => m.harnessId === task.agent));
  if (!stack) return null;
  const index = stack.members.findIndex((m) => m.harnessId === task.agent);
  if (index < 0) return null;
  const member = stack.members[index]!;
  const position = stackPositionText(stack, task.agent);
  return position === null ? member.label : `${member.label} · ${position}`;
}

export function Dashboard({
  client,
  core,
  dataDir,
}: {
  client: AgetorClient;
  core: CoreInfo;
  dataDir?: string;
}) {
  const { exit } = useApp();
  const { tasks, onTasksChanged } = useTasks(client);
  const { stacks, limitStates } = useHarnessStacks(client);
  // Pipeline parents whose step and helper rows are currently shown inline
  // (`p` toggles) — hidden by default, same as the board and `agetor ls`,
  // since they are an implementation detail of the parent (D11); expanding one
  // is the only way to reach their transcripts from the TUI.
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(() => new Set());
  // One project at a time (docs/architecture/crews.md#the-terminal-app). Null:
  // the projects are not known, or there are none, and every task is listed.
  const { crews, refresh: refreshCrews } = useCrews(client);
  const [openCrewId, setOpenCrewId] = useState<string | null>(null);
  const crew = crews?.find((c) => c.id === openCrewId) ?? (crews ? crewForDir(crews, process.cwd()) : undefined) ?? null;
  const boardRows = useMemo(() => dashboardRows(tasks, expandedParents, crew?.id), [tasks, expandedParents, crew?.id]);
  const sorted = useMemo(() => boardRows.map((r) => r.task), [boardRows]);
  // The orchestrator is the first row, above the tasks. Its own (hidden) task
  // exists from the first message on.
  const hasLead = crew !== null && !crew.leadOff;
  const lead = hasLead ? (tasks.find((t) => t.crewLeadOf === crew.id) ?? null) : null;
  const above = hasLead ? 1 : 0;
  const [rawSel, setSel] = useState(0);
  const sel = Math.max(0, Math.min(rawSel, sorted.length + above - 1));
  const onLead = hasLead && sel === 0;
  const selected = onLead ? (lead ?? undefined) : sorted[sel - above];
  // A pipeline parent never runs an agent of its own, so its event stream
  // is always silent — don't spend a connection on it; the detail pane
  // explains where the transcripts live instead.
  const events = useCoalescedStream(selected && !selected.pipelineId ? selected.id : null, dataDir);
  const [status, setStatus] = useState("");
  const [mode, setMode] = useState<Mode>("nav");
  // One number per opened answer overlay. An overlay closed with Esc while its
  // POST is in flight still reports its result, but only the overlay that is
  // open now may close the answer mode (a late result must not yank a newer
  // overlay, or the compose box, back to the board).
  const answerSessionRef = useRef(0);
  // The compose/answer target is PINNED by id when the mode opens — the 1.5s
  // poll re-sorts the board, so following `sorted[sel]` could redirect a send
  // or answer to whatever task slid into that slot. Resolve by id each render
  // so runId / pendingInteractionCount stay fresh but the task can't change.
  const [targetId, setTargetId] = useState<string | null>(null);
  const target = targetId ? tasks.find((t) => t.id === targetId) ?? null : null;
  // Set instead while a message to a project's orchestrator is typed: the first
  // one goes out before there is a task.
  const [targetCrewId, setTargetCrewId] = useState<string | null>(null);
  const targetCrew = targetCrewId ? crews?.find((c) => c.id === targetCrewId) ?? null : null;
  // Hidden pipeline step and helper tasks (D11, docs/plans/pipelines.md) —
  // same tasks `sorted` already filters off the board — so one succeeding/
  // failing/blocking mid-pipeline never pops a toast naming a task id the user has
  // no way to find; the parent's own column transitions still toast.
  const hiddenTaskIds = useMemo(
    () => new Set(tasks.filter((t) => t.pipelineParentId != null).map((t) => t.id)),
    [tasks],
  );
  const leadNames = useMemo(
    () => new Map(tasks.filter((t) => t.crewLeadOf != null).map((t) => [t.id, t.title])),
    [tasks],
  );
  const toast = useGlobalEvents(dataDir, hiddenTaskIds, (e) => {
    if (e.kind === "tasks-changed") onTasksChanged(e.cursor);
    if (e.kind === "crew") refreshCrews();
  }, leadNames);
  const waitingElsewhere = useMemo(
    () => (crew ? tasks.filter((t) => t.pendingInteractionCount > 0 && t.pipelineParentId == null && crewIdOf(t) !== crew.id).length : 0),
    [tasks, crew],
  );

  // Never let a mode get stranded (and the keyboard dead) if the target task
  // disappears from the board while composing / answering.
  useEffect(() => {
    if (mode !== "nav" && !target && !targetCrew) setMode("nav");
  }, [mode, target, targetCrew]);

  const anyRunning = useMemo(() => lead?.column === "running" || sorted.some((t) => t.column === "running"), [sorted, lead]);
  const frame = useSpinner(anyRunning);
  // Countdown clock for the `⏸ auto-resume m:ss` row/detail hints
  // (`docs/plans/fx-recovery-follow-ups.md` §2/T6) — same "decoupled from
  // data, zero cost when idle" shape as `useSpinner`/`frame` above: only
  // ticks (1/s) while some VISIBLE (non-archived, currently `sorted`) task
  // has a pending `fxRecovery.autoResume` timer, and every countdown read
  // (`fxAutoResumeCountdownText`) takes this shared `now` rather than
  // calling `Date.now()` per row, so all rows/the detail pane repaint in
  // lockstep on the same tick.
  const hasPendingAutoResume = useMemo(
    () => sorted.some((t) => t.fxRecovery?.autoResume != null),
    [sorted],
  );
  const now = useClockTick(hasPendingAutoResume);

  // `@` file-reference listing for the composer's popover — see at-complete.ts
  // and docs/architecture/at-file-references.md. Cached by SCOPE (dir+ref), not by task id: a task
  // cached pre-run under `{dir: workdir, ref: baseRef}` must NOT keep serving
  // that listing once its worktree materializes and `fileScopeForTask` starts
  // returning `{dir: worktreePath}` — same `cacheKey` shape as the webview's
  // `use-project-files.ts`. A fetch failure degrades to no suggestions rather
  // than blocking the composer.
  const [composeFileEntries, setComposeFileEntries] = useState<FileEntry[]>([]);
  const [composeListingError, setComposeListingError] = useState<string | null>(null);
  // Whether the last fetch for the CURRENT scope hit the server's
  // `MAX_PROJECT_FILES` cap (the monorepo fallback in docs/architecture/at-file-references.md) — when true,
  // the local `composeFileEntries` listing is known-incomplete, so the
  // composer's `@` popover falls back to a per-keystroke server-side search
  // instead of ranking only the capped local set (see `composeRemoteSearch`
  // below).
  const [composeTruncated, setComposeTruncated] = useState(false);
  // Entries are cached per SCOPE but only trusted while the task's column is
  // unchanged: a column transition means a run settled (or started) and the
  // agent may have written files since the fetch — the TUI mirror of the
  // webview composer's `fileScopeRefreshToken={task.column}`.
  const fileEntriesCache = useRef<Map<string, { entries: FileEntry[]; column: string; truncated: boolean }>>(new Map());
  // `target` is resolved by id (see above) so this stays valid even though
  // `sorted` reshuffles every 1.5s poll.
  const composeScope = target ? fileScopeForTask(target) : null;
  // Multi-repository tasks (issue #291): one scope per repository, entries
  // prefixed with the workspace name. A single-repository task keeps exactly
  // today's `composeScope`/key.
  // The project's folders for its orchestrator, each under its own name too.
  const composeScopes = targetCrew
    ? crewFileScopes(targetCrew.folders).map((sc) => ({ ...sc, ref: null }))
    : target ? fileScopesForTask(target) : [];
  // `isMultiRepoTask`, not the scope count: a multi task left with one
  // repository (issue #291) still lists through its one named scope.
  const composeMulti = targetCrew !== null || (target ? isMultiRepoTask(target) : false);
  const composeScopeKey = composeMulti
    ? composeScopes.map((sc) => `${sc.name}:${sc.dir} ${sc.ref ?? ""}`).join("|")
    : composeScope ? `${composeScope.dir} ${composeScope.ref ?? ""}` : null;
  // Stable string (unlike `target`'s per-poll identity) — its CHANGE is the
  // run-settle signal that invalidates the listing cache below.
  const composeColumn = target ? target.column : null;

  // `agentDiscovery`'s `@name` extension names for a task (the ExtensionPicker's
  // own mention syntax, e.g. `@github` — never a file reference). Delegates
  // the actual fetch/mapping to `discoveredExtensionNames` (`../at-warn.ts`,
  // owned by a sibling — shared with `commands/add.ts`/`commands/lifecycle.ts`
  // so all three surfaces agree on what's exempt and on fail-open-to-empty
  // behavior), adding only a per-task-id cache on top: unlike the file-listing
  // scope, agent/workdir/branch don't change mid-task the way a worktree
  // materializing does, so there's no need to key this on scope.
  const extensionNamesCache = useRef<Map<string, Set<string>>>(new Map());
  const getExtensionNames = async (task: Task): Promise<Set<string>> => {
    const cached = extensionNamesCache.current.get(task.id);
    if (cached) return cached;
    const names = await discoveredExtensionNames(client, task);
    extensionNamesCache.current.set(task.id, names);
    return names;
  };

  useEffect(() => {
    if (mode !== "compose" || !composeScopeKey || (!targetCrew && !(target && composeScope))) return;
    // Fire-and-forget: warm the `@name` extension-exemption set used by the
    // post-send/post-start "won't resolve" warning (see `getExtensionNames`
    // below) — independent of, and no slower than, the file listing fetch.
    if (target) void getExtensionNames(target);
    setComposeListingError(null);
    const cached = fileEntriesCache.current.get(composeScopeKey);
    if (cached && cached.column === composeColumn) {
      setComposeFileEntries(cached.entries);
      setComposeTruncated(cached.truncated);
      return;
    }
    let alive = true;
    // No cache at all → clear so a previous scope's suggestions can't leak.
    // A stale-COLUMN hit keeps showing while the refetch runs (better than
    // flashing the popover empty mid-compose).
    if (!cached) {
      setComposeFileEntries([]);
      setComposeTruncated(false);
    } else {
      setComposeFileEntries(cached.entries);
      setComposeTruncated(cached.truncated);
    }
    const columnAtFetch = composeColumn ?? "";
    void (async () => {
      try {
        if (composeMulti) {
          // Per-scope failure must not blank the whole listing: keep the other
          // repositories' rows (and, for a failed one, the rows it last
          // contributed to THIS task) exactly like the webview's
          // `useProjectFileScopes` merge. A `Promise.all` over the raw calls
          // rejected as soon as one repository failed, so a single flaky
          // scope hid every healthy repository's files.
          const results = await Promise.all(
            composeScopes.map(async (sc) => {
              try {
                const res = await client.listProjectFiles({ dir: sc.dir, ref: sc.ref });
                return { sc, res, error: null as string | null };
              } catch (e) {
                return {
                  sc,
                  res: null,
                  error: (e as Error).message || "file listing unavailable",
                };
              }
            }),
          );
          if (!alive) return;
          const merged: string[] = [];
          let truncated = false;
          let anyError: string | null = null;
          let contributed = false;
          for (const { sc, res, error } of results) {
            if (res) {
              merged.push(...res.files.map((f) => `${sc.name}/${f}`));
              if (res.truncated) truncated = true;
              contributed = true;
              continue;
            }
            anyError ??= error;
            // Keep whatever this repository last contributed to this task's
            // cached listing (entries are already `<name>/`-prefixed), so a
            // transient failure doesn't make a repository that was listing
            // fine a moment ago disappear from the popover.
            const prefix = `${sc.name}/`;
            for (const entry of cached?.entries ?? []) {
              if (entry.path.startsWith(prefix)) merged.push(entry.path);
            }
            if (cached?.truncated) truncated = true;
          }
          if (merged.length > 0) contributed = true;
          // The merged listing only holds paths inside each repository, so a
          // repository with no files contributes nothing and a bare
          // `@<name>` (a real directory at the workspace root) had no row to
          // match. Add one root row per scope — same contract as the webview
          // composer (`use-project-files.ts`). When NOTHING could be listed
          // (every repository failed and none had a cached answer), stay
          // empty so the composer renders its "listing unavailable" notice
          // instead of a misleading set of bare roots.
          const entries = contributed
            ? addScopeRoots(
              buildFileEntries(merged),
              composeScopes.flatMap((sc) => (sc.name ? [sc.name] : [])),
            )
            : [];
          // Cache only a COMPLETE listing. A partial one is refetched the next
          // time this scope opens (its cache entry stays absent/stale) instead
          // of serving a repository-less listing for the rest of the column.
          if (!anyError) {
            fileEntriesCache.current.set(composeScopeKey, { entries, column: columnAtFetch, truncated });
          }
          setComposeFileEntries(entries);
          setComposeTruncated(truncated);
          setComposeListingError(anyError);
          return;
        }
        const { files, truncated } = await client.listProjectFiles(composeScope!);
        if (!alive) return;
        const entries = buildFileEntries(files);
        fileEntriesCache.current.set(composeScopeKey, { entries, column: columnAtFetch, truncated });
        setComposeFileEntries(entries);
        setComposeTruncated(truncated);
      } catch (e) {
        // Best-effort: no suggestions this time, composer still usable — but
        // tell it WHY, so an @ query renders a notice instead of silently
        // never suggesting (a failed listing must not read as an empty repo).
        if (alive) setComposeListingError((e as Error).message || "file listing unavailable");
      }
    })();
    return () => {
      alive = false;
    };
    // `sorted`/`target`/`composeScope` change every 1.5s poll (new object
    // identity even when the scope is unchanged) and must NOT retrigger this
    // fetch on their own — only a compose-mode open for a different task OR
    // an actual scope change (tracked via the stable `composeScopeKey`
    // string) should.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, targetId, targetCrewId, composeScopeKey, composeColumn, client]);

  // Monorepo fallback (docs/architecture/at-file-references.md): once the local listing for the
  // current scope came back `truncated` (the 20k `MAX_PROJECT_FILES` cap),
  // per-keystroke ranking over only that capped set would miss real matches
  // further down the tree — so hand the composer a server-side search
  // instead, via `GET /files/index`'s additive `q`/`limit` params. `scope`
  // is captured from whichever render created this memo; its `dir`/`ref`
  // content is guaranteed identical across every render for which
  // `composeScopeKey` (the actual dep below) is unchanged, so a stale
  // object reference here is never a stale VALUE — same trick the file-
  // listing effect above already relies on to stay poll-stable.
  const composeRemoteSearch = useMemo(() => {
    if (!composeTruncated) return undefined;
    // A multi-repository task's listing spans several scopes. One search per
    // scope, prefixed with the workspace name (matching the merged local
    // listing), keeps deep-tree matches available in every repository instead
    // of falling back to local-only ranking.
    const scopes: Array<{ name: string | null; dir: string; ref?: string | null }> = composeMulti
      ? composeScopes
      : composeScope
        ? [{ name: null, ...composeScope }]
        : [];
    if (scopes.length === 0) return undefined;
    const multi = composeMulti;
    return async (q: string): Promise<FileEntry[] | null> => {
      // A `<repo>/…` query routes to that repository with the alias stripped
      // (it is a client-side layout prefix, not part of the repo's tree); an
      // unprefixed query searches every repository.
      const named = multi ? splitNamedScopePath(scopes, q) : null;
      // Trailing slashes are directory syntax the server's path search
      // doesn't index (`frontend/src/` → `src`).
      const targets = (named
        ? [{ scope: named.scope, local: named.path }]
        : scopes.map((scope) => ({ scope, local: q }))
      ).map((t) => ({ ...t, local: t.local.replace(/\/+$/, "") }));
      // Nothing left to search (`@frontend/` alone): answer `null`, which the
      // composer treats as "no remote answer" and keeps the local rows (the
      // repository's root row and its first entries). `[]` would read as an
      // authoritative zero matches and blank the popover.
      if (targets.length === 0 || targets.some((t) => !t.local)) return null;
      const results = await Promise.all(
        targets.map(async ({ scope, local }) => {
          try {
            const { files } = await client.listProjectFiles({ dir: scope.dir, ref: scope.ref, q: local, limit: 5 });
            return files.map((path) => (multi && scope.name ? `${scope.name}/${path}` : path));
          } catch {
            return null;
          }
        }),
      );
      // `null` only when EVERY request failed — a partial failure keeps the
      // answers that did succeed. Otherwise Composer.tsx would treat a
      // transient network hiccup as an authoritative "zero matches" and blank
      // the popover's local rows (review finding, commit 720dffd).
      if (results.every((r) => r === null)) return null;
      const successes = results.filter((r): r is string[] => r !== null);
      // Round-robin the per-repository rankings instead of concatenating:
      // concatenation let the first repository's 5 rows hide every later
      // repository's matches entirely. Same rationale as the webview's
      // `searchProjectFileScopes`.
      const out: FileEntry[] = [];
      for (let i = 0; out.length < 5; i++) {
        let added = false;
        for (const rows of successes) {
          const path = rows[i];
          if (!path) continue;
          out.push({ path, isDirectory: path.endsWith("/") });
          added = true;
          if (out.length >= 5) break;
        }
        if (!added) break;
      }
      return out;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composeTruncated, composeScopeKey, composeMulti, client]);

  /** The answer overlay's `onDone`, bound to the overlay it was rendered for:
   *  the result always reaches the status line, and the mode goes back to the
   *  board only while that same overlay is still the open one. */
  const answerDoneFor = (session: number) => (msg: string) => {
    setStatus(msg);
    setMode((m) => (m === "answer" && answerSessionRef.current === session ? "nav" : m));
  };

  const sendMessage = (task: Task, text: string, okLabel = "→ sent") => {
    if (task.pendingInteractionCount > 0) {
      setStatus("answer the pending question first (g)");
      return;
    }
    void (async () => {
      try {
        // Mirror `agetor send`: the live run if any, else the newest so the
        // backend resumes the session.
        const runs = task.runId ? [] : await client.getRuns(task.id);
        const runId = resumableRunId(task, runs);
        if (!runId) {
          setStatus("no run yet — press s to start");
          return;
        }
        const res = await client.sendInput(runId, text);
        if (res.delivered === false) {
          setStatus(`! ${res.reason ?? "not delivered"}`);
        } else if (res.unresolvedRefs?.length) {
          // Surface the send-time expansion's leftovers inline — a transient
          // one-line heads-up after the message is already gone, mirroring
          // the webview's "won't resolve" warning at send time. Filtered
          // through the same discovery-based exemption `agetor send`/`agetor
          // add --issue` use (`filterUnresolvedRefs` in `../at-warn.ts`) so an
          // `@name` extension mention (e.g. `@github`) doesn't false-warn.
          const extensionNames = await getExtensionNames(task);
          const filtered = filterUnresolvedRefs(res.unresolvedRefs, { extensionNames });
          const fragment = unresolvedWarningFragment(filtered);
          setStatus(fragment ? truncateText(`${okLabel}${fragment}`, 120) : okLabel);
        } else {
          setStatus(okLabel);
        }
      } catch (e) {
        setStatus(`! ${(e as Error).message}`);
      }
    })();
  };

  /** `agetor projects say`, from here. */
  const sendToLead = (to: Crew, text: string) => {
    void (async () => {
      try {
        const res = await client.sendCrewMessage(to.id, text);
        const unresolved = res.unresolvedRefs?.length
          ? filterUnresolvedRefs(res.unresolvedRefs, { extensionNames: await getExtensionNames(await client.getTask(res.taskId)) })
          : [];
        setStatus(truncateText(`→ sent${unresolvedWarningFragment(unresolved)}`, 120));
      } catch (e) {
        setStatus(`! ${(e as Error).message}`);
      }
    })();
  };
  const writeToLead = (to: Crew) => {
    if ((lead?.pendingInteractionCount ?? 0) > 0) return setStatus("answer it first (g)");
    setTargetId(null);
    setTargetCrewId(to.id);
    setMode("compose");
  };

  useInput((input, key) => {
    if (input === "q" || (key.ctrl && input === "c")) return exit();
    if (key.upArrow || input === "k") setSel((s) => Math.max(0, s - 1));
    if (key.downArrow || input === "j") setSel((s) => Math.min(sorted.length + above - 1, s + 1));
    if (key.tab && crews && crews.length > 1 && crew) {
      const at = crews.findIndex((c) => c.id === crew.id);
      setOpenCrewId(crews[(at + (key.shift ? crews.length - 1 : 1)) % crews.length]!.id);
      return setSel(0);
    }
    if (input === "o" && crew) {
      if (!hasLead) return setStatus("no orchestrator here");
      setSel(0);
      return writeToLead(crew);
    }
    if (onLead && crew) {
      if (input === "m") return writeToLead(crew);
      if (input === "s") return setStatus("write to it (m)");
      if (input === "c") return setStatus("ask it for that (m)");
      if (input === "p") return;
    }
    if (input === "m" && selected) {
      setTargetCrewId(null);
      setTargetId(selected.id);
      return setMode("compose");
    }
    if (input === "g" && selected) {
      if (selected.pendingInteractionCount > 0) {
        answerSessionRef.current += 1;
        setTargetCrewId(null);
        setTargetId(selected.id);
        return setMode("answer");
      }
      setStatus("nothing to answer");
      return;
    }
    if (input === "c" && selected) {
      // No column gate: committing mid-turn is supported (the prompt folds
      // into the in-flight run), and a task held in `running` by background
      // agents may have finished work ready to commit anyway.
      sendMessage(selected, commitPushPrompt(selected), "→ commit & push requested");
      return;
    }
    if (input === "p" && selected) {
      // Toggle a pipeline parent's step and helper rows (L-CLI10). On one of
      // them, `p` collapses its parent and moves the cursor back onto it.
      if (selected.pipelineId) {
        const id = selected.id;
        setExpandedParents((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
      } else if (selected.pipelineParentId) {
        const parentId = selected.pipelineParentId;
        setExpandedParents((prev) => {
          const next = new Set(prev);
          next.delete(parentId);
          return next;
        });
        const parentIdx = sorted.findIndex((t) => t.id === parentId);
        if (parentIdx >= 0) setSel(parentIdx + above);
      } else {
        setStatus("not a pipeline task");
      }
      return;
    }
    if (input === "s" && selected && selected.pipelineId) {
      // Pipeline (parent) task — mirror what plain Run does server-side
      // (`startPipelineRun` routes a blocked/cancelled run to retry-in-
      // place) but call the route that names the action honestly (M-CLI2):
      // blocked/cancelled → retry; running → point at `x`; otherwise (idle,
      // or done — where the server answers 409 "pipeline already finished —
      // restart it explicitly", surfaced verbatim) → start.
      const sid = selected.id.slice(0, 8);
      const runStatus = selected.pipelineRun?.status;
      if (runStatus === "blocked" || runStatus === "cancelled") {
        void client
          .retryPipeline(selected.id)
          .then(() => setStatus(`↻ retrying ${sid}`))
          .catch((e) => setStatus(`! ${(e as Error).message}`));
        return;
      }
      if (runControl(selected) === "stop") {
        setStatus("running — x stops");
        return;
      }
      void client
        .startTask(selected.id)
        .then((res) => setStatus(res.queued ? `○ ${sid} is ${queuedStartText(res.position)}` : `▸ started pipeline ${sid}`))
        .catch((e) => setStatus(`! ${(e as Error).message}`));
      return;
    }
    if (input === "s" && selected) {
      const sid = selected.id.slice(0, 8);
      const ctrl = runControl(selected);
      if (ctrl === "run") {
        const task = selected;
        void (async () => {
          try {
            const res = await client.startTask(task.id);
            if (res.queued) {
              setStatus(`○ ${sid} is ${queuedStartText(res.position)}`);
              return;
            }
            if (res.unresolvedRefs?.length) {
              // The discovery set may not be warmed yet — this task may never
              // have been composed to (`getExtensionNames` fails open to an
              // empty set on a discovery error, so a missing/erroring
              // `agentDiscovery` never blocks the "started" status).
              const extensionNames = await getExtensionNames(task);
              const filtered = filterUnresolvedRefs(res.unresolvedRefs, { extensionNames });
              const fragment = unresolvedWarningFragment(filtered);
              if (fragment) {
                setStatus(truncateText(`▸ started ${sid}${fragment}`, 120));
                return;
              }
            }
            setStatus(`▸ started ${sid}`);
          } catch (e) {
            setStatus(`! ${(e as Error).message}`);
          }
        })();
      } else if (ctrl === "stop") {
        setStatus("already running — press x to stop");
      } else {
        setStatus(`finished — continue with: agetor send ${sid}`);
      }
    }
    if (input === "x" && selected && selected.crewQueuedAt) {
      const sid = selected.id.slice(0, 8);
      void client
        .unqueueTask(selected.id)
        .then(() => setStatus(`■ ${sid} no longer waits`))
        .catch((e) => setStatus(`! ${(e as Error).message}`));
      return;
    }
    if (input === "x" && selected && selected.pipelineId) {
      // A pipeline parent never carries its own `runId` — stop it through
      // the pipeline cancel route, which stops every active step execution
      // (M-CLI2); a 409 ("pipeline is not running") surfaces verbatim.
      const sid = selected.id.slice(0, 8);
      void client
        .cancelPipeline(selected.id)
        .then(() => setStatus(`■ stopped pipeline ${sid}`))
        .catch((e) => setStatus(`! ${(e as Error).message}`));
      return;
    }
    if (input === "x" && selected) {
      const sid = selected.id.slice(0, 8);
      if (runControl(selected) === "stop" && selected.runId) {
        void client
          .cancelRun(selected.runId)
          .then(() => setStatus(`■ stopped ${sid}`))
          .catch((e) => setStatus(`! ${e.message}`));
      } else if (selected.fxRecovery?.autoResume) {
        // Not running (the branch above owns that case) but sitting on a
        // pending fx auto-resume timer — `x` calls it off without resuming
        // the paused response itself (`docs/plans/
        // fx-recovery-follow-ups.md` §3.4/T6).
        void client
          .cancelFxAutoResume(selected.id)
          .then(() => setStatus(`■ auto-resume cancelled ${sid}`))
          .catch((e) => setStatus(`! ${e.message}`));
      } else {
        setStatus("task is not running");
      }
    }
    // Continue an fx response the Vercel AI Gateway (or another recoverable
    // provider error) paused mid-turn — `docs/plans/
    // fix-fx-harness-rate-limit.md` §3.5/T6. No gate on the key itself (a
    // non-fx or non-paused task simply gets the server's `{error}` text back
    // via the `.catch` below, same posture as every other one-shot action
    // here) — the Detail header's "⚠ paused — press r to resume" hint is
    // what tells the user when this key actually does something.
    if (input === "r" && selected) {
      const sid = selected.id.slice(0, 8);
      void client
        .resumeFxRecovery(selected.id)
        .then((r) => setStatus(`▸ resuming ${sid} (run ${r.runId.slice(0, 8)})`))
        .catch((e) => setStatus(`! ${(e as Error).message}`));
      return;
    }
  }, { isActive: mode === "nav" });

  const rows = process.stdout.rows || 30;
  const cols = process.stdout.columns || 90;
  // Fixed character width (not a %) so the rows have a definite budget to
  // truncate against — percentage widths and double-width glyphs are what make
  // rows wrap unexpectedly in a real terminal.
  const listWidth = Math.max(26, Math.min(50, Math.floor(cols * 0.38)));
  const detailWidth = cols - listWidth - 4; // detail box minus list, borders, paddingX
  // fx's internal tool calls (`isHiddenToolEvent`, D19) are dropped BEFORE
  // the window is cut, so they never take a slot from a line that renders.
  const visible = events.filter((e) => !isHiddenToolEvent(e.stream, e.data)).slice(-Math.max(8, rows - 9));

  return (
    <Box flexDirection="column" height={rows}>
      <Header
        core={core}
        count={crew ? boardRows.filter((r) => r.depth === 0).length : tasks.length}
        project={crew && crews ? { name: crew.name, place: crews.indexOf(crew) + 1, of: crews.length } : null}
        waitingElsewhere={waitingElsewhere}
      />
      <Box flexGrow={1} minHeight={0}>
        <Box
          flexDirection="column"
          width={listWidth}
          flexShrink={0}
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
          overflow="hidden"
        >
          {hasLead ? <LeadRow lead={lead} active={onLead} frame={frame} /> : null}
          {sorted.length === 0 ? (
            <Text dimColor>{crews?.length === 0 ? "no projects — run 'agetor projects add'" : hasLead ? "no tasks yet" : "no tasks — run 'agetor add'"}</Text>
          ) : (
            boardRows.map((r, i) => (
              <TaskRow
                key={r.task.id}
                task={r.task}
                depth={r.depth}
                active={i + above === sel}
                frame={frame}
                now={now}
                width={listWidth}
              />
            ))
          )}
        </Box>
        <Box
          flexDirection="column"
          flexGrow={1}
          borderStyle="round"
          borderColor="gray"
          paddingX={1}
          overflow="hidden"
        >
          {onLead && crew && !lead ? (
            <NoWordYet crew={crew} />
          ) : selected ? (
            <Detail
              task={selected}
              events={visible}
              now={now}
              expanded={expandedParents.has(selected.id)}
              stacks={stacks}
              limitStates={limitStates}
              chat={onLead}
            />
          ) : (
            <Box flexDirection="column">
              <Logo maxWidth={detailWidth} />
              <Box marginTop={1}>
                <Text dimColor>select a task to watch its conversation</Text>
              </Box>
            </Box>
          )}
        </Box>
      </Box>
      {mode === "compose" && targetCrew ? (
        <Composer
          key={targetCrew.id}
          active
          width={cols}
          label={`→ ${escapeControlChars(truncateText(targetCrew.name, 20))}`}
          fileEntries={composeFileEntries}
          listingError={composeListingError}
          remoteSearch={composeRemoteSearch}
          onSubmit={(t) => sendToLead(targetCrew, t)}
          onCancel={() => setMode("nav")}
        />
      ) : null}
      {mode === "compose" && target ? (
        <Composer
          active
          width={cols}
          label={`→ ${target.id.slice(0, 8)}`}
          fileEntries={composeFileEntries}
          listingError={composeListingError}
          remoteSearch={composeRemoteSearch}
          onSubmit={(t) => sendMessage(target, t)}
          onCancel={() => setMode("nav")}
        />
      ) : null}
      {mode === "answer" && target ? (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} overflow="hidden">
          <AnswerOverlay
            client={client}
            taskId={target.id}
            onDone={answerDoneFor(answerSessionRef.current)}
            onCancel={() => setMode("nav")}
          />
        </Box>
      ) : null}
      <Footer
        status={status}
        toast={toast}
        mode={mode}
        pipelineSelected={Boolean(selected && (selected.pipelineId || selected.pipelineParentId))}
      />
    </Box>
  );
}

/** The orchestrator, above the tasks of its project. */
function LeadRow({ lead, active, frame }: { lead: Task | null; active: boolean; frame: string }) {
  const needs = lead?.pendingInteractionCount ?? 0;
  return (
    <Text wrap="truncate">
      <Text color="cyan">{active ? "▸ " : "  "}</Text>
      {lead?.column === "running" ? <Text color="cyan">{frame}</Text> : <Text color="magenta">◆</Text>}
      <Text bold={active}> Orchestrator</Text>
      {needs > 0 ? <Text color="yellow"> !{needs}</Text> : <Text dimColor> · o write to it</Text>}
    </Text>
  );
}

/** Beside the orchestrator's row while nothing was said to it. */
function NoWordYet({ crew }: { crew: Crew }) {
  return (
    <Box flexDirection="column">
      <Text bold>{escapeControlChars(crew.name)}</Text>
      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          {crew.folders.length === 0
            ? `This project has no folder yet: agetor projects edit ${crew.id.slice(0, 8)} --folder <path>`
            : "Press m and say what you want done. The orchestrator makes the tasks and picks who does each one."}
        </Text>
      </Box>
    </Box>
  );
}

function Header({ core, count, project, waitingElsewhere }: {
  core: CoreInfo;
  count: number;
  /** The open project and its place among the others. Null when tasks aren't shown by project. */
  project: { name: string; place: number; of: number } | null;
  /** Tasks and orchestrators of other projects that asked something. */
  waitingElsewhere: number;
}) {
  return (
    <Box justifyContent="space-between" paddingX={1}>
      <Text>
        <Text color="cyan" bold>
          Agetor
        </Text>
        {project ? (
          <Text>
            {" "}
            · <Text bold>{escapeControlChars(truncateText(project.name, 30))}</Text>
            {project.of > 1 ? <Text dimColor> {project.place}/{project.of} (tab)</Text> : null}
          </Text>
        ) : null}
        <Text dimColor> · {count} task{count === 1 ? "" : "s"}</Text>
        {waitingElsewhere > 0 ? <Text color="yellow"> · {waitingElsewhere} wait{waitingElsewhere === 1 ? "s" : ""} in other projects</Text> : null}
      </Text>
      <Text dimColor>
        {core.kind} · 127.0.0.1:{core.port} · v{core.version}
      </Text>
    </Box>
  );
}

/** Lead-in per row depth (see {@link DashboardRow}). */
const ROW_INDENT: Record<DashboardRow["depth"], string> = { 0: "", 1: "↳ ", 2: "  ↳ helper " };

const TaskRow = memo(function TaskRow({
  task,
  depth = 0,
  active,
  frame,
  now,
  width,
}: {
  task: Task;
  /** `1` for a pipeline step row shown under its expanded parent, `2` for a
   *  helper row under its step — each rendered with its `ROW_INDENT` lead-in
   *  (single-width cells, budgeted below). */
  depth?: DashboardRow["depth"];
  active: boolean;
  frame: string;
  now: number;
  width: number;
}) {
  const id = task.id.slice(0, 6);
  const indent = ROW_INDENT[depth];
  const needs = task.pendingInteractionCount;
  // fx-pause hint (`docs/plans/fx-recovery-follow-ups.md` §2/T6), same gate
  // as the board card badge and `agetor ls`'s "needs" column: `⏸ paused (r)`
  // with no timer pending, `⏸ auto-resume m:ss` while one counts down.
  const autoResume = task.fxRecovery?.autoResume;
  const pauseText = isTaskFxPaused(task)
    ? autoResume
      ? `⏸ auto-resume ${fxAutoResumeCountdownText(autoResume.at, now)}`
      : "⏸ paused (r)"
    : null;
  // Pipeline (parent) progress hint — docs/plans/pipelines.md D11/T7,
  // mirrors `agetor ls`'s "needs" column (`ls.ts`'s `needsCell`): `»
  // <completed>/<total> · <active step name>`. `»` (U+00BB, a single-width
  // ASCII-range glyph) is used instead of the plan's suggested "⛓" on
  // purpose — this row already carries the double-width-glyph accounting
  // documented above for `pauseText`'s "⏸", and a second double-width glyph
  // sharing the same budget arithmetic would either need its own `+1` or
  // risk the same one-cell truncation bug if a future edit forgot it; a
  // plain-width marker sidesteps the whole class of bug. Shown for any
  // pipeline task (not just a blocked one — unlike `ls.ts`'s "needs" cell,
  // which only surfaces on `blocked` to keep that shared cell uncluttered)
  // since this is this row's ONLY place pipeline progress renders at all.
  const pipelineText = task.pipelineId && task.pipelineRun ? `» ${escapeControlChars(pipelineStepProgress(task.pipelineRun).label)}` : null;
  // Budget the title so the row can never need to wrap, even if a glyph renders
  // a cell wider than measured in some terminal. The fixed prefix is the marker
  // (2) + glyph (1) + " <id> " (id length + 2); the badge is " !N"; the pause
  // hint (when present) is " · <pauseText>". `pauseText` always leads with a
  // single "⏸" (U+23F8 PAUSE SYMBOL) — code-review fix: most terminals render
  // it double-width, but `.length` (a UTF-16 code-unit count) counts it as 1,
  // so the budget below used to underestimate the hint's true on-screen width
  // by one column. Since `pauseText` is the LAST thing on the row and the row
  // is `wrap="truncate"`, that off-by-one let `titleMax` overrun by one cell,
  // and Ink's own (wcwidth-aware) truncation would then shear a column off
  // whatever renders last — the countdown text itself (e.g. "⏸ auto-resume
  // 1:5" missing its final digit) — rather than the title. The flat `+ 1`
  // below accounts for that one double-width glyph. `pipelineText` needs no
  // such `+1` (its "»" marker is single-width) and now sits between the
  // needs badge and the pause hint, so it must be budgeted too.
  const inner = width - 4; // border (2) + paddingX (2)
  const prefixW = 2 + indent.length + 1 + (id.length + 2);
  const badgeW = needs > 0 ? String(needs).length + 2 : 0;
  const pipelineW = pipelineText ? pipelineText.length + 3 : 0;
  const pauseW = pauseText ? pauseText.length + 3 + 1 : 0;
  const titleMax = Math.max(6, inner - prefixW - badgeW - pipelineW - pauseW);
  return (
    <Text wrap="truncate">
      <Text color="cyan">{active ? "▸ " : "  "}</Text>
      {indent ? <Text dimColor>{indent}</Text> : null}
      {columnGlyph(task, frame)}
      <Text dimColor> {id} </Text>
      <Text bold={active}>{escapeFreeText(truncateText(task.title, titleMax))}</Text>
      {needs > 0 ? <Text color="yellow"> !{needs}</Text> : null}
      {pipelineText ? <Text color="magenta"> · {pipelineText}</Text> : null}
      {pauseText ? <Text color="yellow"> · {pauseText}</Text> : null}
    </Text>
  );
});

function Detail({
  task,
  events,
  now,
  expanded,
  stacks,
  limitStates,
  chat = false,
}: {
  task: Task;
  events: RunEvent[];
  now: number;
  /** Whether this (pipeline parent) task's step and helper rows are shown. */
  expanded: boolean;
  /** Harness-account stacks for the active-account line (`label · 2/3`). */
  stacks: readonly HarnessStack[];
  /** Cooldown rows for the header's cooling marker. */
  limitStates: readonly HarnessLimitState[];
  /** The conversation with an orchestrator: read as a whole, so its text wraps and the newest line stays on the screen. */
  chat?: boolean;
}) {
  // One pass over the visible window pairs every `SendUserFile` tool_use
  // with its (possibly not-yet-arrived) tool_result and formats the result
  // as a PRIMITIVE per event — never a Map. `events` (the `visible` slice in
  // the parent) is a new array reference on every coalesced flush even when
  // its content is unchanged, so a Map computed from it and handed to every
  // `EventLine` as a prop would also be a new reference every flush,
  // defeating `EventLine`'s `memo` for the entire (up to 500-line) window and
  // re-running `tryParseJson` on every tool_use/tool_result each time
  // (review finding). A primitive (`string | null | undefined`) compares by
  // value, so an unrelated line's `sentLine` prop stays `undefined` across
  // flushes and `EventLine`'s shallow memo bails out for it.
  const sentLines = useMemo(() => buildSentFilesLines(events), [events]);
  // Same primitive-not-Map-lookup-in-render discipline as `sentLines` above
  // (see its own doc comment) — `buildFxRecoveryLines` returns the per-event
  // notice text (or `null`) already resolved, so `EventLine`'s memo isn't
  // defeated by handing it a Map reference that's fresh every flush.
  const recoveryLines = useMemo(() => buildFxRecoveryLines(events), [events]);
  // A hidden pipeline step or helper task (`pipelineParentId` set — the same
  // signal the CLI's `agetor logs` uses, formatted-handoff K10/D19) prints
  // its handoff
  // as a one-line digest and collapses the untrusted-handoff spans in its
  // prompt. Primitive per event / one boolean, for the same memo reasons as
  // `sentLines`.
  const isStepTask = task.pipelineParentId != null;
  const handoffLines = useMemo(() => buildHandoffLines(events, isStepTask), [events, isStepTask]);
  const supersededToolUses = useMemo(() => supersededToolUseIndexes(events), [events]);
  // "⚠ paused — press r to resume" header hint (`docs/plans/
  // fx-recovery-follow-ups.md` §2/T6): now driven by the server-managed
  // `task.fxRecovery` field (`isTaskFxPaused`) instead of rescanning this
  // window's events for the newest run's recovery sentinel — the field is
  // written by the SAME settlement path (`attachDoneHandler` →
  // `tasks.setFxRecovery`) that used to be reconstructed here, so this is a
  // read of the persisted result rather than a re-derivation, and it stays
  // correct even when the window (`visible`, capped by terminal rows) has
  // scrolled the relevant run's events out of view. `isTaskFxPaused` already
  // encodes the same "not `running`" guard the old `=== "ready"` check was
  // protecting.
  const showResumeHint = isTaskFxPaused(task);
  const autoResume = task.fxRecovery?.autoResume;
  const account = activeAccountLine(task, stacks);
  const markers = stackMarkers(
    task,
    stacks.find((st) => st.members.some((m) => m.harnessId === task.agent)),
    limitStates,
  );
  return (
    <Box flexDirection="column" flexGrow={chat ? 1 : 0} minHeight={0}>
      <Text wrap="truncate">
        <Text bold>{chat ? "Orchestrator" : escapeFreeText(task.title)}</Text>{" "}
        {chat ? (
          <Text dimColor>{escapeControlChars([task.agent, task.model, task.effort].filter(Boolean).join(" · "))}{task.column === "running" ? " · working" : ""}</Text>
        ) : (
          <>
            <Text dimColor>{task.id.slice(0, 8)}</Text> <Text color={columnColor(task.column)}>{task.column}</Text>
          </>
        )}
        {account ? <Text dimColor> · {escapeControlChars(account)}</Text> : null}
        {markers.exhausted ? <Text color="yellow"> · {markers.exhausted}</Text> : null}
        {markers.retrying ? <Text color="yellow"> · {markers.retrying}</Text> : null}
        {markers.cooling ? <Text color="yellow"> · ⏳ cooling</Text> : null}
        {markers.scheduledSwitch ? (
          <Text color="cyan"> · ⇄ switching to the next account at the end of this turn</Text>
        ) : null}
        {task.pendingInteractionCount > 0 ? (
          <Text color="yellow"> · ! press g to answer</Text>
        ) : null}
        {showResumeHint ? (
          autoResume ? (
            <Text color="yellow">
              {" "}
              · ⏸ auto-resume in {fxAutoResumeCountdownText(autoResume.at, now)} — r resumes now,
              x cancels
            </Text>
          ) : (
            <Text color="yellow"> · ⚠ paused — press r to resume</Text>
          )
        ) : null}
      </Text>
      <Box flexDirection="column" marginTop={1} {...(chat ? { flexGrow: 1, minHeight: 0, overflow: "hidden" as const, justifyContent: "flex-end" as const } : {})}>
        {task.pipelineId ? (
          // A pipeline parent never runs an agent of its own — its steps
          // and their helpers do — so instead of a silent "no events yet" pane, say where the
          // transcripts live (the TUI mirror of `agetor logs`'s
          // `pipelineLogsHint`, L-CLI10).
          <Text dimColor wrap="wrap">
            pipeline task — {task.pipelineRun ? `${escapeControlChars(pipelineStepProgress(task.pipelineRun).label)} · ` : ""}
            {expanded
              ? "select a ↳ step row below it (or a ↳ helper row) to watch that transcript (p hides them)"
              : "press p to list its step tasks (and their helpers), then select one to watch its transcript"}
          </Text>
        ) : events.length === 0 ? (
          <Text dimColor>no events yet</Text>
        ) : (
          events.map((e, i) => (
            supersededToolUses.has(i) ? null : (
            <EventLine
              key={eventKey(e)}
              e={e}
              sentLine={sentLines.get(eventKey(e))}
              recoveryLine={recoveryLines.get(eventKey(e))}
              handoffLine={handoffLines.get(eventKey(e))}
              collapseHandoff={isStepTask}
              chat={chat}
            />
            )
          ))
        )}
      </Box>
    </Box>
  );
}

/** Shape of a `tool_result` event's parsed JSON, minus `toolUseId` (added
 *  separately where the caller needs to key on it). */
interface RawToolResult {
  content?: unknown;
  isError?: boolean;
  attachments?: unknown;
}

/** Cheap literal substring every raw `SendUserFile` tool_use JSON blob
 *  contains — checked before `JSON.parse` so an unrelated tool_use event
 *  (`TodoWrite`, `Bash`, `Read`, …) never pays a parse here. */
const SEND_USER_FILE_MARKER = '"name":"SendUserFile"';

/** Extracts a `tool_result`'s `toolUseId` without a full `JSON.parse` — lets
 *  callers skip parsing a result that can't possibly pair with a known
 *  `SendUserFile` tool_use id. */
const TOOL_RESULT_ID_RE = /"toolUseId":"([^"]*)"/;

/** `toolUseId → { req, result }` for every `SendUserFile` tool_use visible in
 *  `events`, `result` being `null` until a matching `tool_result` arrives.
 *  Mirrors `agetor logs`' closure map (`src/cli/commands/logs.ts`) but as a
 *  pure one-shot pass over a fixed window rather than a streaming reducer —
 *  the dashboard re-derives it every time the visible window changes instead
 *  of mutating a map incrementally. Every event outside this pairing is
 *  skipped without a `JSON.parse`: a `tool_use` must contain
 *  {@link SEND_USER_FILE_MARKER} before it's parsed, and a `tool_result` is
 *  parsed only once its (regex-extracted) `toolUseId` matches one of the ids
 *  collected from the first pass — a `bash`/`Read`/`TodoWrite` tool line
 *  never reaches `JSON.parse` here. */
function buildSentFilesIndex(
  events: RunEvent[],
): Map<string, { req: SentFilesRequest; result: SentFilesResult | null }> {
  const reqById = new Map<string, SentFilesRequest>();
  for (const e of events) {
    if (e.stream !== "tool_use" || !e.data.includes(SEND_USER_FILE_MARKER)) continue;
    const t = tryParseJson(e.data) as { id?: string; name?: string; input?: unknown } | null;
    if (t?.id && t.name) {
      const req = parseSentFilesToolUse(t.name, t.input);
      if (req) reqById.set(t.id, req);
    }
  }
  if (reqById.size === 0) return new Map();

  const rawResultById = new Map<string, RawToolResult>();
  for (const e of events) {
    if (e.stream !== "tool_result") continue;
    const id = TOOL_RESULT_ID_RE.exec(e.data)?.[1];
    if (!id || !reqById.has(id)) continue;
    const t = tryParseJson(e.data) as (RawToolResult & { toolUseId?: string }) | null;
    if (t?.toolUseId) rawResultById.set(t.toolUseId, t);
  }

  const index = new Map<string, { req: SentFilesRequest; result: SentFilesResult | null }>();
  for (const [id, req] of reqById) {
    const raw = rawResultById.get(id);
    const result = raw
      ? parseSentFilesToolResult(raw.content, raw.isError, sanitizeToolResultAttachments(raw.attachments))
      : null;
    index.set(id, { req, result });
  }
  return index;
}

/** `eventKey(e) → already-formatted "📎 …" line` for a `SendUserFile`
 *  tool_use, `null` for its paired tool_result (renders nothing — the
 *  tool_use line already covers it), or simply ABSENT from the map for
 *  every unrelated event. That absence is what makes this safe to hand to
 *  `EventLine` as a prop: `Map.get` on a missing key always returns the same
 *  `undefined` primitive, so an unrelated line's prop is value-equal across
 *  flushes even though the Map itself is a fresh object every time —
 *  exported for the primitive-prop shape assertion in Dashboard.test.tsx. */
export function buildSentFilesLines(events: RunEvent[]): Map<string, string | null> {
  const index = buildSentFilesIndex(events);
  if (index.size === 0) return new Map();

  const lines = new Map<string, string | null>();
  for (const e of events) {
    if (e.stream === "tool_use") {
      if (!e.data.includes(SEND_USER_FILE_MARKER)) continue;
      const t = tryParseJson(e.data) as { id?: string } | null;
      const entry = t?.id ? index.get(t.id) : undefined;
      if (entry) lines.set(eventKey(e), `📎 ${sentFilesSummaryLine(entry.req, entry.result)}`);
    } else if (e.stream === "tool_result") {
      const id = TOOL_RESULT_ID_RE.exec(e.data)?.[1];
      if (id && index.has(id)) lines.set(eventKey(e), null);
    }
  }
  return lines;
}

/**
 * `eventKey(e) → notice text | null` pre-pass for fx's model-response-
 * recovery sentinel (`FX_RECOVERY_STATUS_PREFIX`, see `src/shared/
 * fx-recovery.ts` and `docs/plans/fix-fx-harness-rate-limit.md`), mirroring
 * `buildSentFilesLines` exactly — same primitive-per-event-key shape for
 * the same reason (a Map handed to a memoized `EventLine` must compare by
 * VALUE across flushes, not by a fresh-every-render Map reference). Every
 * recovery-sentinel event maps to `null` (nothing to show — the `status`
 * case already hides it via `isInternalStatusSentinel`, same as the
 * usage/provider/title sentinels) EXCEPT the LAST `state === "active"`
 * sentinel per `runId`, which maps to `fxRecoveryNoticeText(p)` — fx's own
 * live retry-progress line, rendered in place of that one row instead of
 * being suppressed. A payload with `replayed === true` is treated exactly
 * like `null` here — never eligible to become that run's "latest active"
 * line: on `session/resume` fx replays the prior turn's recovery updates
 * (including a terminal `active` one) onto the NEW run, and the driver
 * stamps every replayed sentinel with `replayed: true`. Without this check
 * a replayed `active` update would win the "last active sentinel" race for
 * a run that hasn't actually made a new attempt yet, showing stale retry
 * progress as if it were live. A row whose body fails to parse renders as
 * `null`. Absent entirely (`undefined` on `.get`) for every non-recovery
 * event, same convention as `buildSentFilesLines`.
 */
export function buildFxRecoveryLines(events: RunEvent[]): Map<string, string | null> {
  const lines = new Map<string, string | null>();
  // `runId → { key, text }` of the LAST live (non-replayed) active sentinel
  // seen so far for that run — array order is wire/event order, so the
  // final write per runId wins, matching `latestFxRecoveryByRun`'s "last
  // sentinel per run wins".
  const lastActiveByRun = new Map<string, { key: string; text: string }>();
  for (const e of events) {
    if (e.stream !== "status" || !e.data.startsWith(FX_RECOVERY_STATUS_PREFIX)) continue;
    const key = eventKey(e);
    lines.set(key, null);
    const payload = parseFxRecoveryPayload(e.data.slice(FX_RECOVERY_STATUS_PREFIX.length));
    if (payload?.state === "active" && !payload.replayed) {
      lastActiveByRun.set(e.runId, { key, text: fxRecoveryNoticeText(payload) });
    }
  }
  for (const { key, text } of lastActiveByRun.values()) lines.set(key, text);
  return lines;
}

/**
 * `eventKey(e) → one-line handoff digest` pre-pass for a hidden pipeline step
 * task (`enabled`; formatted-handoff K10/D19): an `assistant` event whose text
 * holds a real `<handoff>` block (the shared single-segment locator, so the
 * TUI can't disagree with the runner or `agetor logs`) maps to
 * `✓ done → Grilling · 7 artifacts · 10 questions`. Same primitive-per-event-key
 * shape as `buildSentFilesLines`, for the same reason — a value handed to the
 * memoized `EventLine` must compare by value across flushes. Every other event
 * (and every event when `enabled` is false) is simply ABSENT, so `.get` yields
 * the same `undefined` primitive and the line renders exactly as before.
 * Exported for the primitive-prop assertion in Dashboard.test.tsx.
 */
export function buildHandoffLines(events: RunEvent[], enabled: boolean): Map<string, string> {
  const lines = new Map<string, string>();
  if (!enabled) return lines;
  for (const e of events) {
    if (e.stream !== "assistant" || !mayContainHandoffOpenTag(e.data)) continue;
    const split = splitHandoffMessage(e.data);
    if (split.block !== null) lines.set(eventKey(e), handoffDigestLine(split));
  }
  return lines;
}

const EventLine = memo(function EventLine({
  e,
  sentLine,
  recoveryLine,
  handoffLine,
  collapseHandoff,
  chat = false,
}: {
  e: RunEvent;
  sentLine: string | null | undefined;
  recoveryLine: string | null | undefined;
  /** The one-line handoff digest for a step task's assistant event holding a
   *  real block (`buildHandoffLines`), `undefined` otherwise. */
  handoffLine?: string | undefined;
  /** Step task: collapse the prompt's untrusted-handoff spans on `you›` lines. */
  collapseHandoff?: boolean;
  chat?: boolean;
}) {
  switch (e.stream) {
    // `userMessageLines` (src/shared/user-message.ts) is the single source of
    // truth for rendering a raw user-turn string across all three surfaces —
    // the webview's transcript bubble, the CLI's `agetor logs`, and this
    // dashboard — so a tagged message (slash-command XML, local-command
    // output, a forked-skill launch, a shell escape, …) prints labeled lines
    // instead of raw `<tag>` text. Ordinary messages render one `you› ` line,
    // identical to today.
    case "user": {
      const lines = userMessageLines(e.data);
      // A hidden message (the harness-stack continuation) has no lines:
      // render nothing rather than an empty box.
      if (lines.length === 0) return null;
      return (
        <Box flexDirection="column">
          {lines.map((line, i) => (
            <UserPlainLine
              key={i}
              wrap={chat && line.label === "you›"}
              line={
                collapseHandoff === true && line.label === "you›"
                  ? { ...line, text: collapseHandoffPromptSpans(line.text, { oneLine: true }) }
                  : line
              }
            />
          ))}
        </Box>
      );
    }
    // Claude's context-compaction summary — one digest line (first line +
    // size), same as `agetor logs`, never the ~16 KB body.
    case "compaction_summary":
      return (
        <UserPlainLine
          line={{
            label: COMPACTION_SUMMARY_LABEL,
            text: escapeFreeText(compactionSummaryLine(e.data)),
            tone: "machine",
          }}
        />
      );
    case "assistant": {
      if (typeof handoffLine === "string") {
        // The prose around the handoff block stays (truncated as always); the
        // block itself becomes the one-line digest.
        const split = splitHandoffMessage(e.data);
        const before = split.before.trimEnd();
        const after = split.after.trimStart();
        return (
          <Box flexDirection="column">
            {before !== "" ? <Text wrap="truncate-end">{before}</Text> : null}
            <UserPlainLine
              line={{
                label: HANDOFF_DIGEST_LABEL,
                text: handoffLine,
                tone: handoffLine.startsWith("✗") ? "error" : "tag",
              }}
            />
            {after !== "" ? <Text wrap="truncate-end">{after}</Text> : null}
          </Box>
        );
      }
      return chat ? <Box flexShrink={0}><Text wrap="wrap">{e.data.trim()}</Text></Box> : <Text wrap="truncate-end">{e.data}</Text>;
    }
    case "thinking":
      return (
        <Text dimColor wrap="truncate-end">
          {e.data}
        </Text>
      );
    case "status": {
      // `recoveryLine` (from `buildFxRecoveryLines`, computed once per
      // window in `Detail`) is the already-formatted fx-recovery notice for
      // an "active" sentinel, `null` for every other recovery sentinel
      // (hidden), or simply `undefined` for a non-recovery status line —
      // fall through to today's rendering for that last case.
      if (typeof recoveryLine === "string") {
        return (
          <Text color="yellow" wrap="truncate-end">
            {recoveryLine}
          </Text>
        );
      }
      if (recoveryLine === null) return null;
      // Internal-only sentinel status chunks (permission-mode chip, fx/cursor usage
      // chip, …) are UI-plumbing, not transcript content — see
      // `isInternalStatusSentinel` in shared/types.ts, the one predicate every
      // raw-status renderer must consult. Skip rendering them.
      if (e.data.startsWith(HARNESS_SWAP_STATUS_PREFIX)) {
        const notice = parseHarnessSwapNotice(e.data);
        if (notice) {
          return (
            <Text color="cyan" wrap="truncate-end">
              ⇄ {formatHarnessSwapNotice(notice)}
            </Text>
          );
        }
        return null;
      }
      if (e.data.startsWith(CREW_TASK_STATUS_PREFIX)) {
        const notice = parseCrewTaskNotice(e.data);
        return notice && <Text color="cyan" wrap="truncate-end">{crewTaskNoticeText(notice)}</Text>;
      }
      const git = parseGitNotice(e.data);
      if (git) return <Text color="cyan" wrap="truncate-end">{gitNoticeLine(git)}</Text>;
      const shots = parseBrowserShots(e.data);
      if (shots) return <Text color="cyan" wrap="truncate-end">{browserShotsLine(shots)}</Text>;
      if (isInternalStatusSentinel(e.data)) return null;
      return (
        <Text dimColor wrap="truncate-end">
          • {escapeFreeText(e.data)}
        </Text>
      );
    }
    case "stderr":
      return (
        <Text color="red" wrap="truncate-end">
          {e.data}
        </Text>
      );
    case "tool_use": {
      // `sentLine` is the already-formatted "📎 …" text for a `SendUserFile`
      // call (computed once, above, in `buildSentFilesLines`) — `undefined`
      // for every other tool, in which case fall back to the generic
      // `▸ <name>` line (a fresh, but cheap, per-line parse just for the name).
      if (typeof sentLine === "string") {
        return (
          <Text color="magenta" wrap="truncate-end">
            {sentLine}
          </Text>
        );
      }
      const t = tryParseJson(e.data) as { name?: string } | null;
      const ask = cursorAskFromToolUse(t);
      if (ask) {
        const lines = cursorAskPlainLines(ask);
        return (
          <Box flexDirection="column">
            {lines.map((line, i) => (
              <Text key={i} color="magenta" wrap="truncate-end">{line}</Text>
            ))}
          </Box>
        );
      }
      return (
        <Text color="magenta" wrap="truncate-end">
          ▸ {t?.name ?? "tool"}
        </Text>
      );
    }
    case "tool_result": {
      // A `SendUserFile` result is folded into its paired tool_use line
      // above (once it arrives) — `sentLine === null` marks that pairing;
      // nothing to render here for it.
      if (sentLine === null) return null;
      // A retention-trimmed payload (`{"retention":{…},…}`, written by the
      // archived-history retention pass) says so, with its original size.
      const trimmed = trimmedResultNote(e.data);
      return <Text dimColor>  ↳ result{trimmed ? ` · ${trimmed}` : ""}</Text>;
    }
    case "interaction":
      return (
        <Text color="yellow" wrap="truncate-end">
          ! needs answer — press g
        </Text>
      );
    case "interaction_resolved":
      return <Text dimColor>✓ answered</Text>;
    default:
      return <Text wrap="truncate-end">{e.data}</Text>;
  }
});

/** One `PlainLine` from `userMessageLines`, rendered to match today's
 *  `<Text color="cyan">you› </Text>{data}` shape for the ordinary ("user")
 *  case: label colored, a space, then the text. An `error` line (shell
 *  stderr) colors the whole line red; `machine`/`tag` lines dim only the
 *  label so the text itself (shell stdout, a skill launch line, …) stays
 *  readable. */
function UserPlainLine({ line, wrap = false }: { line: PlainLine; wrap?: boolean }) {
  if (line.tone === "error") {
    return (
      <Text color="red" wrap="truncate-end">
        {line.label} {line.text}
      </Text>
    );
  }
  return (
    <Text wrap={wrap ? "wrap" : "truncate-end"}>
      <Text color={line.tone === "user" ? "cyan" : undefined} dimColor={line.tone !== "user"}>
        {line.label}{" "}
      </Text>
      {line.text}
    </Text>
  );
}

function Footer({
  status,
  toast,
  mode,
  pipelineSelected,
}: {
  status: string;
  toast: Toast | null;
  mode: Mode;
  /** The cursor sits on a pipeline parent or one of its step rows — the
   *  only rows where `p` does anything. The legend then swaps the fx-only
   *  `r resume` (meaningless on a pipeline row) for `p steps` rather than
   *  growing: the legend and the status line share one 100-column row in
   *  narrow terminals (and ink-testing-library's fake stdout), and a longer
   *  legend would push a short status onto a wrapped second line. */
  pipelineSelected: boolean;
}) {
  const hint =
    mode === "compose"
      ? "type a message · enter send · esc cancel"
      : mode === "answer"
        ? "↑/↓ move · space toggle · enter submit · esc cancel"
        : `↑/↓ select · s run · x stop · m msg · c commit · g answer · ${pipelineSelected ? "p steps" : "r resume"} · q quit`;
  return (
    <Box justifyContent="space-between" paddingX={1}>
      <Text dimColor wrap="truncate-end">{hint}</Text>
      {toast ? (
        <Text color={toast.color}>{escapeFreeText(toast.text)}</Text>
      ) : status ? (
        <Text color="cyan">{escapeFreeText(status) /* can quote a server error naming a stored name */}</Text>
      ) : (
        <Text> </Text>
      )}
    </Box>
  );
}

/** Ticks once per second, ONLY while `active` — the "decoupled from data,
 *  zero cost when idle" shape `useSpinner` already uses for `frame`, reused
 *  here so the `⏸ auto-resume m:ss` row/detail-pane countdowns
 *  (`docs/plans/fx-recovery-follow-ups.md` §2/T6) repaint live without
 *  spinning up a timer on a dashboard where nothing is currently paused
 *  with a pending timer. Returns the epoch ms read at the moment the tick
 *  fired, which is exactly what `fxAutoResumeCountdownText(at, now)` wants;
 *  every row/detail pane reads the SAME `now` value from one shared timer
 *  rather than each calling `Date.now()` independently, so they repaint in
 *  lockstep.
 *
 *  Code-review fix: `now`'s initial `useState` runs once, at Dashboard's own
 *  mount — which can be long before `active` ever flips true (nothing was
 *  paused yet when the dashboard opened). Without reseeding, the FIRST
 *  countdown paint after a task pauses used that stale mount-time `now`
 *  against a freshly-scheduled `at`, showing a wrong (too-long) duration for
 *  up to a second until the interval's first tick corrected it. Seeding
 *  `now` synchronously when `active` becomes true — before the interval is
 *  armed — closes that window. */
function useClockTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function columnGlyph(t: Task, frame: string) {
  if (t.column === "running") return <Text color="cyan">{frame}</Text>;
  if (t.column === "blocked") return <Text color="yellow">!</Text>;
  if (t.column === "review" || t.column === "done") return <Text color="green">✓</Text>;
  if (t.column === "ready") return <Text color="blue">○</Text>;
  return <Text dimColor>·</Text>;
}

function columnColor(col: string): string {
  if (col === "running") return "cyan";
  if (col === "blocked") return "yellow";
  if (col === "review" || col === "done") return "green";
  return "white";
}

/** `" · ⚠ N @ ref(s) won't resolve: ..."` fragment for a non-empty, already
 *  discovery-filtered list of raw unresolved `@`-tokens; `""` (nothing to
 *  append) for an empty list. Shared by the post-send and post-start status
 *  lines so the two surfaces can't drift in wording. */
function unresolvedWarningFragment(tokens: string[]): string {
  if (tokens.length === 0) return "";
  const n = tokens.length;
  const preview = tokens.slice(0, 2).join(", ");
  return ` · ⚠ ${n} @ ref${n === 1 ? "" : "s"} won't resolve: ${preview}`;
}

function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
