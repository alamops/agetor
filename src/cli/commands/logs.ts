import { getClient, type Flags } from "../context.ts";
import { resolveTask } from "../resolve.ts";
import { streamSse, type SseHandle } from "../sse.ts";
import { c, out, errln } from "../output.ts";
import { usageError } from "../usage.ts";
import { notifyFor, osNotify } from "../notify.ts";
import type { AgetorClient } from "../api-client.ts";
import { escapeFreeText } from "../../shared/terminal-text.ts";
import {
  LOGS_STREAM_GAP_NOTICE,
  classifyReplayMeta,
  createIdHighWater,
  parseReplayMeta,
} from "../../shared/task-stream-resume.ts";
import type { RunEvent, GlobalEvent, Task } from "../../shared/types.ts";
import { CREW_TASK_STATUS_PREFIX, parseCrewTaskNotice } from "../../shared/crew-lead.ts";
import { crewTaskNoticeText, browserShotsLine, gitNoticeLine } from "../chat-notices.ts";
import { parseBrowserShots } from "../../shared/browser-tools.ts";
import { parseGitNotice } from "../../shared/crew-git.ts";
import { FX_RECOVERY_STATUS_PREFIX, HARNESS_SWAP_STATUS_PREFIX, isInternalStatusSentinel, retentionTrimNote } from "../../shared/types.ts";
import { formatHarnessSwapNotice, parseHarnessSwapNotice } from "../../shared/harness-stack.ts";
import { fxRecoveryNoticeText, parseFxRecoveryPayload } from "../../shared/fx-recovery.ts";
import { isHiddenToolEvent } from "../../shared/tool-visibility.ts";
import { userMessageLines, type PlainLine } from "../../shared/user-message.ts";
import { splitHandoffMessage } from "../../shared/pipeline.ts";
import { mayContainHandoffOpenTag } from "../../shared/handoff-locator.ts";
import { collapseHandoffPromptSpans, handoffDigestLines } from "../../shared/handoff-digest.ts";
import { COMPACTION_SUMMARY_LABEL, compactionSummaryLine } from "../../shared/compaction.ts";
import {
  parseSentFilesToolUse,
  parseSentFilesToolResult,
  sanitizeToolResultAttachments,
  sentFilesSummaryLine,
  type SentFilesRequest,
} from "../../shared/sent-files.ts";
import { cursorAskFromToolUse, cursorAskPlainLines } from "../../shared/cursor-ask.ts";

/** The `trimmed by retention (original …)` note for a `tool_result` payload's
 *  `retention` marker (`trimToolResultData` writes it as the payload's first
 *  key, `docs/plans/non-blocking-session-restore.md` §2.2), or `null` when the
 *  value isn't a well-formed marker. Shared with the TUI dashboard so both
 *  terminal surfaces word a trimmed result identically. */
export function retentionNoteFor(retention: unknown): string | null {
  if (!retention || typeof retention !== "object") return null;
  const r = retention as { trimmed?: unknown; originalBytes?: unknown; trimmedAt?: unknown };
  if (r.trimmed !== true || typeof r.originalBytes !== "number" || !Number.isFinite(r.originalBytes)) return null;
  return retentionTrimNote({
    trimmed: true,
    originalBytes: r.originalBytes,
    trimmedAt: typeof r.trimmedAt === "number" ? r.trimmedAt : 0,
  });
}

/** Cheap prefilter + parse for a raw `tool_result` event body: a trimmed
 *  payload always BEGINS with `{"retention":` (that's what the retention SQL's
 *  prefilter keys on too), so an ordinary — usually large — result never pays
 *  a `JSON.parse` just to look for the marker. */
export function trimmedResultNote(data: string): string | null {
  if (!data.startsWith('{"retention":')) return null;
  return retentionNoteFor((tryJson(data) as { retention?: unknown } | null)?.retention);
}

export async function cmdLogs(args: string[], flags: Flags): Promise<void> {
  const ref = args.find((a) => !a.startsWith("-"));
  const noFollow = args.includes("--no-follow");
  const notify = args.includes("--notify");
  const rebuild = args.includes("--rebuild");
  if (!ref) throw usageError("logs");
  const client = await getClient(flags);
  const task = await resolveTask(client, ref);
  const hidden = task.pipelineParentId != null;
  const formatEvent = createEventFormatter({ handoffDigest: hidden });
  const renderLine = createLineRenderer(formatEvent, flags.json);

  // A pipeline (parent) task never runs an agent of its own — only its
  // hidden step tasks do, one at a time — so `/tasks/:id/events` yields
  // nothing for it and `agetor logs <parent>` used to follow a stream that
  // stays silent forever. Print the hint pointing at the step tasks (to
  // stderr under --json, so stdout stays machine-readable) and RETURN —
  // unless `--notify` was asked for, the one thing that still does
  // something useful on a parent: the parent's own column transitions
  // (blocked / done via the `pipeline` reason) ride the global event
  // stream the --notify branch below subscribes to (L-CLI6).
  if (task.pipelineId) {
    const hint = await pipelineLogsHint(client, task);
    if (flags.json) errln(hint);
    else out(hint);
    if (!notify || noFollow) return;
  }

  // --rebuild: reconstruct the latest run's events from the on-disk claude
  // JSONL (recovery when the live stream truncated) — a one-shot snapshot.
  if (rebuild) {
    const run = (await client.getRuns(task.id))[0];
    if (!run) {
      out(c.dim("no runs to rebuild"));
      return;
    }
    const { events, reason } = await client.rebuildEvents(run.id);
    if (reason) errln(c.dim(reason));
    for (const e of events) {
      const line = renderLine(e);
      if (line !== null) out(line);
    }
    return;
  }

  await new Promise<void>((resolve) => {
    let handle: SseHandle | undefined;
    let notifyHandle: SseHandle | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      handle?.close();
      notifyHandle?.close();
      if (quiet) clearTimeout(quiet);
      resolve();
    };
    // Never reset: a reconnect re-delivers the tail of the window (or a whole
    // fresh snapshot), and nothing older than a row already printed may print
    // again — in human and `--json` output alike (P7).
    const printed = createIdHighWater();
    const onEvent = (e: RunEvent) => {
      if (!printed.accept(e.id)) return;
      const line = renderLine(e);
      if (line !== null) out(line);
      if (noFollow) {
        // Close once the replay burst goes quiet for a beat.
        if (quiet) clearTimeout(quiet);
        quiet = setTimeout(finish, 700);
      }
    };
    handle = streamSse<RunEvent>(`/tasks/${task.id}/events`, onEvent, {
      dataDir: flags.dataDir,
      onReconnect: () => {
        if (!flags.json && !noFollow) errln(c.dim("…reconnecting"));
      },
      // A snapshot meta means the server couldn't replay the gap; the rows that
      // follow are the latest window, of which the high-water mark drops what
      // was already printed. Stderr, so `--json` stdout stays clean.
      onNamedEvent: (event, data) => {
        if (event !== "replay_meta") return;
        const meta = parseReplayMeta(data);
        if (meta && classifyReplayMeta(meta) === "snapshot") errln(c.dim(LOGS_STREAM_GAP_NOTICE));
      },
    });
    // --notify (only while following): a desktop notification + bell when this
    // task changes to a terminal status or starts waiting on you.
    if (notify && !noFollow) {
      notifyHandle = streamSse<GlobalEvent>(
        "/events",
        (e) => {
          const n = notifyFor(e, task.id, { hidden });
          if (n) {
            void osNotify(
              { title: n.title, body: n.body, taskId: task.id, kind: n.kind },
              { notifyCore: (input) => client.notifyOS(input) },
            );
          }
        },
        { dataDir: flags.dataDir },
      );
    }
    process.on("SIGINT", () => {
      finish();
      process.exit(0);
    });
    // Safety: with --no-follow and zero events, don't hang forever.
    if (noFollow) quiet = setTimeout(finish, 2500);
  });
}

// Internal-only sentinel status chunks (permission-mode chip, fx/cursor usage chip,
// …) are UI-plumbing, not transcript content — see `isInternalStatusSentinel`
// in shared/types.ts, the one predicate every raw-status renderer must
// consult so a new sentinel can't leak verbatim into one surface while
// another suppresses it. fx's internal tool calls (a `tool_use`/`tool_result`
// stamped `"internal": true`, `isHiddenToolEvent`) are skipped the same way —
// the rows stay persisted, hidden only where a transcript is rendered (D19).
// `--json` still emits the raw event for programmatic consumers; only the
// human-readable render skips it.
function shouldSkipEvent(e: RunEvent): boolean {
  if (e.stream === "status") return isInternalStatusSentinel(e.data);
  return isHiddenToolEvent(e.stream, e.data);
}

/**
 * Builds the per-event `RunEvent → string | null` renderer both the
 * `--rebuild` loop and the streaming path share — `null` means "print
 * nothing for this event". `--json` always wins (the raw event, unskipped,
 * exactly as before this task's change) and short-circuits everything else.
 *
 * For the human-readable path, an `fx-recovery:` status sentinel is handled
 * BEFORE the generic `shouldSkipEvent`/`isInternalStatusSentinel` check that
 * would otherwise hide it unconditionally like every other internal fx
 * sentinel (usage/provider/title): a `state === "active"` payload is fx's
 * own live retry-progress line (e.g. "⚠ Rate limited · HTTP 429 · … ·
 * retrying request in 8s · attempt 5/10") — the whole point of surfacing
 * the Gateway rate-limit storm in `agetor logs` as it happens — so it
 * prints in yellow via `fxRecoveryNoticeText`. Every other state
 * (`paused`/`recovered`/`failed`/`cleared`) — or a body that fails to parse — prints
 * NOTHING here: the driver already emits a separate, persisted PLAIN status
 * line at those terminal transitions (`fxRecoverySummaryLine`, see
 * fx-acp.ts), and rendering this sentinel too would double it. A payload
 * with `replayed === true` also prints NOTHING regardless of `state`: on
 * `session/resume` fx replays the prior turn's recovery updates (including
 * a terminal `active` one) onto the NEW run, and the driver stamps every
 * replayed sentinel with `replayed: true` — printing that progress line
 * again would read as live retry activity happening on a run that in fact
 * hasn't made a single new attempt yet. Any other event falls through to
 * the pre-existing `shouldSkipEvent` skip + `formatEvent` render, unchanged.
 */
function createLineRenderer(
  formatEvent: (e: RunEvent) => string | null,
  json: boolean,
): (e: RunEvent) => string | null {
  return (e: RunEvent): string | null => {
    if (json) return JSON.stringify(e);
    if (e.stream === "status" && e.data.startsWith(HARNESS_SWAP_STATUS_PREFIX)) {
      const notice = parseHarnessSwapNotice(e.data);
      return notice ? c.cyan(formatHarnessSwapNotice(notice)) : null;
    }
    if (e.stream === "status" && e.data.startsWith(CREW_TASK_STATUS_PREFIX)) {
      const notice = parseCrewTaskNotice(e.data);
      return notice ? c.cyan(crewTaskNoticeText(notice)) : null;
    }
    const git = e.stream === "status" ? parseGitNotice(e.data) : null;
    if (git) return c.cyan(gitNoticeLine(git));
    const shots = e.stream === "status" ? parseBrowserShots(e.data) : null;
    if (shots) return c.cyan(browserShotsLine(shots));
    if (e.stream === "status" && e.data.startsWith(FX_RECOVERY_STATUS_PREFIX)) {
      const payload = parseFxRecoveryPayload(e.data.slice(FX_RECOVERY_STATUS_PREFIX.length));
      return payload && payload.state === "active" && !payload.replayed
        ? c.yellow(fxRecoveryNoticeText(payload))
        : null;
    }
    if (shouldSkipEvent(e)) return null;
    return formatEvent(e);
  };
}

/**
 * Builds a `formatEvent` renderer with its own private `toolUseId → request`
 * map for pairing a `SendUserFile` tool_use with its later tool_result — see
 * the `tool_use`/`tool_result` cases below. One instance per `cmdLogs`
 * invocation (never a module-level singleton): `--rebuild` and the
 * streaming/`--follow` path are mutually exclusive within a single call, so
 * one map safely covers whichever branch runs, and a fresh map per call
 * means no state leaks between unrelated invocations (or test cases).
 */
function createEventFormatter(
  opts: { handoffDigest?: boolean } = {},
): (e: RunEvent) => string | null {
  // `handoffDigest` is on for hidden pipeline step and helper tasks only
  // (`task.pipelineParentId != null`, formatted-handoff K10/D19): their
  // assistant text ends in a `<handoff>` JSON block, which prints as a
  // `handoff›` digest instead, and their prompt carries the previous steps'
  // untrusted-handoff spans, which collapse the same way. Every other task
  // prints exactly what it always did.
  const handoffDigest = opts.handoffDigest === true;
  const pendingSentFiles = new Map<string, SentFilesRequest>();
  /** Last line printed for a tool id. A later `tool_use` with the same id
   *  is a grown payload. Reprint it when the line changed (an ask body
   *  that arrived after a partial). An identical name line stays quiet. */
  const printedToolLines = new Map<string, string>();

  return function formatEvent(e: RunEvent): string | null {
    switch (e.stream) {
      // `userMessageLines` (src/shared/user-message.ts) is the single source
      // of truth for rendering a raw user-turn string across all three
      // surfaces — the webview's transcript bubble, this CLI render, and the
      // TUI dashboard — so a tagged message (slash-command XML,
      // local-command output, a forked-skill launch, a shell escape, …)
      // prints labeled lines here instead of raw `<tag>` text. `--json`
      // output is unaffected: it emits the raw event, never routing through
      // this formatter.
      case "user": {
        const lines = userMessageLines(e.data);
        // A hidden message (the harness-stack continuation) renders no lines
        // at all; null keeps it from printing an empty row.
        if (lines.length === 0) return null;
        return lines
          .map((line) => {
            const text = handoffDigest && line.label === "you›" ? collapseHandoffPromptSpans(line.text) : line.text;
            return `${colorLabel(line)} ${text}`;
          })
          .join("\n");
      }
      // Claude's context-compaction summary (~16 KB of its own markdown) —
      // one digest line (first line + size), never the whole body. The
      // digest is model-written text on one terminal line, so it goes
      // through `escapeFreeText` like any other free text printed here.
      case "compaction_summary": {
        const line: PlainLine = {
          label: COMPACTION_SUMMARY_LABEL,
          text: escapeFreeText(compactionSummaryLine(e.data)),
          tone: "machine",
        };
        return `${colorLabel(line)} ${line.text}`;
      }
      case "assistant": {
        if (!handoffDigest || !mayContainHandoffOpenTag(e.data)) return e.data;
        const split = splitHandoffMessage(e.data);
        if (split.block === null) return e.data;
        // Prose before, the digest, prose after — only the JSON block itself
        // is replaced.
        const before = split.before.trimEnd();
        const after = split.after.trimStart();
        return [
          ...(before === "" ? [] : [before]),
          ...handoffDigestLines(split).map((line) => `${colorLabel(line)} ${line.text}`),
          ...(after === "" ? [] : [after]),
        ].join("\n");
      }
      case "thinking":
        return c.dim(e.data);
      case "status":
        // Status lines are internally generated but may interpolate a stored
        // harness label (a stack switch/continue line). The route stores a
        // label as typed, so escape it here before it reaches the terminal —
        // otherwise ESC/ANSI or a line break in a label can repaint the log.
        return c.dim(`• ${escapeFreeText(e.data)}`);
      case "stderr":
        return c.red(e.data);
      case "stdout":
        return e.data;
      case "tool_use": {
        const t = tryJson(e.data) as { id?: string; name?: string; input?: unknown } | null;
        let line: string;
        const sent = t?.id && t.name ? parseSentFilesToolUse(t.name, t.input) : null;
        if (sent && t?.id) {
          pendingSentFiles.set(t.id, sent);
          line = c.magenta(`📎 ${sentFilesSummaryLine(sent, null)}`);
        } else {
          const ask = cursorAskFromToolUse(t);
          line = ask
            ? cursorAskPlainLines(ask).map((row) => c.magenta(row)).join("\n")
            : c.magenta(`▸ ${t?.name ?? "tool"}`);
        }
        if (typeof t?.id === "string" && t.id.length > 0) {
          if (printedToolLines.get(t.id) === line) return null;
          printedToolLines.set(t.id, line);
        }
        return line;
      }
      case "tool_result": {
        const t = tryJson(e.data) as
          | { toolUseId?: string; content?: unknown; isError?: boolean; attachments?: unknown; retention?: unknown }
          | null;
        const req = t?.toolUseId ? pendingSentFiles.get(t.toolUseId) : undefined;
        if (req && t) {
          pendingSentFiles.delete(t.toolUseId!);
          const result = parseSentFilesToolResult(
            t.content,
            t.isError,
            sanitizeToolResultAttachments(t.attachments),
          );
          return c.magenta(`📎 ${sentFilesSummaryLine(req, result)}`);
        }
        const trimmed = retentionNoteFor(t?.retention);
        return c.dim(`  ↳ ${t?.isError ? "error" : "result"}${trimmed ? ` · ${trimmed}` : ""}`);
      }
      case "interaction": {
        const r = tryJson(e.data) as { kind?: string } | null;
        if (r?.kind === "fx_permission") {
          return c.yellow(`! fx is requesting permission — agetor answer ${e.taskId.slice(0, 8)}`);
        }
        return c.yellow(
          `! needs answer (${r?.kind ?? "?"}) — agetor answer ${e.taskId.slice(0, 8)}`,
        );
      }
      case "interaction_resolved":
        return c.dim("✓ interaction answered");
      default:
        return e.data;
    }
  };
}

/** Color a `PlainLine`'s label by its tone — `user` cyan (matches today's
 *  "you›"), `machine`/`tag` dim, `error` red. */
function colorLabel(line: PlainLine): string {
  switch (line.tone) {
    case "user":
      return c.cyan(line.label);
    case "error":
      return c.red(line.label);
    case "machine":
    case "tag":
      return c.dim(line.label);
  }
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * One dim hint line for `agetor logs <pipeline-parent-task>` — the parent
 * never runs an agent of its own, so its `/tasks/:id/events` stream is
 * always silent; this points the user at whichever hidden task they actually
 * want to watch. Lists every step task launched so far (id + its
 * `"<pipeline> · <step>"` title, per `pipeline-runner.ts`'s `launchStep`) or
 * "none yet" before the first Run, then — apart from the steps — the helper
 * tasks they delegated to, if any. Degrades to a plain "use a step task id"
 * line — never throws — if `GET /tasks/:id/pipeline` itself fails, mirroring
 * `show.ts`'s `pipelineStepOfText` swallow-and-degrade treatment of the same
 * route.
 */
export async function pipelineLogsHint(client: AgetorClient, task: Task): Promise<string> {
  const base = "pipeline task — use `agetor logs <stepTaskId>` for a step";
  const named = (list: Task[]) => list.map((s) => `${escapeFreeText(s.title)} (${s.id.slice(0, 8)})`).join(", ");
  try {
    // `steps` carries the helper tasks too; they are not steps.
    const hidden = (await client.getPipelineRun(task.id)).steps;
    const steps = hidden.filter((s) => !s.helperOfTaskId);
    const helpers = hidden.filter((s) => s.helperOfTaskId);
    const helperList = helpers.length > 0 ? `; helpers: ${named(helpers)}` : "";
    return c.dim(`${base}; steps: ${steps.length > 0 ? named(steps) : "none yet"}${helperList}`);
  } catch {
    return c.dim(base);
  }
}
