import { opencodeQuotaHint } from "../shared/opencode.ts";
import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import {
  addOpencodeTokens,
  isRec,
  mapOpencodePart,
  opencodeErrorMessage,
  opencodeUsagePayload,
  str,
  type OpencodeChunk,
  type OpencodeSubagentNotice,
  type OpencodeUsageTotals,
} from "./opencode-map-helpers.ts";

/**
 * The mapper of one `opencode run --format json` line (OpenCode 1.x, and the fake driver), with no driver, tmux or
 * database in it (docs/architecture/harness-opencode.md, docs/plans/agent-host-claude-sdk.md T70). It moved here from
 * `opencode-tmux.ts`; the callers are the one-shot runner (`opencode-run.ts`), the fake driver (`agents.ts`) and the
 * old-task follower (`legacy-tmux/logs.ts`). The helpers it builds on live in `opencode-map-helpers.ts`.
 */

/** Awaited before a turn's `done` resolves (D-11 turn-end subagent refresh). */
export type OpencodeBeforeSettle = (info: { code: number; sessionId: string | null }) => Promise<void>;


/* ────────────────────────────────────────────────────────────────────────── *
 * Event mapping (`opencode run --format json` line → agetor RunEvent chunks).
 * Pure; reads both OpenCode lines (field paths: spike §2a).
 * ────────────────────────────────────────────────────────────────────────── */

export interface OpencodeLineResult {
  failed: boolean;
  lastError: string | null;
  sessionId: string | null;
  resumeNotFound: boolean;
}

/** Mutable per-turn state the mapper accumulates across lines. */
export interface OpencodeMapCtx {
  major: 1 | 2;
  /** The turn's `provider/model` id (null: unknown, e.g. the OpenCode default or a reattach), for the quota hint. */
  model: string | null;
  sessionId: string | null;
  usage: OpencodeUsageTotals;
  stepStarts: number;
  stepFinishes: number;
  failed: boolean;
  lastError: string | null;
  resumeNotFound: boolean;
  /** Set right after a non-JSON `Error: Unexpected error` line: v1 prints
   *  the real reason on the next non-blank line (live W4 smoke). */
  awaitingErrorDetail: boolean;
}

export function createOpencodeMapCtx(major: 1 | 2, model: string | null = null): OpencodeMapCtx {
  return {
    major,
    model,
    sessionId: null,
    usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    stepStarts: 0,
    stepFinishes: 0,
    failed: false,
    lastError: null,
    resumeNotFound: false,
    awaitingErrorDetail: false,
  };
}

export interface OpencodeMapResult {
  chunks: OpencodeChunk[];
  sessionId?: string;
  subagent?: OpencodeSubagentNotice;
  failed?: boolean;
  resumeNotFound?: boolean;
}

/** Line type the driver itself appends to the log before the D-9 fresh
 *  relaunch. Both attempts share one log (appended, never truncated), so a
 *  reattach replay from offset 0 keeps every line index — and so every
 *  `opencode:error:<lineIndex>` uuid — stable; the marker resets the
 *  per-attempt failure state so attempt 1's error can't fail attempt 2. */
export const OPENCODE_ATTEMPT_MARKER_TYPE = "agetor_attempt";

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, "");
}

/** OpenCode's own failure line once ANSI is stripped (spike §2b). */
const ERROR_LINE_RE = /^Error:\s*(.+)$/;
/** v1's generic wrapper for an unhandled failure; the cause follows on the
 *  next non-blank stderr line, e.g. `Error: Unexpected error` then `Database
 *  is not empty and has no session table` (a v2-created `opencode.db` in the
 *  same data dir — live W4 smoke). */
const GENERIC_ERROR_MSG_RE = /^Unexpected error\.?$/i;
/** v1 resume of an unknown id (spike §2b, A5). No id in the text. */
const RESUME_NOT_FOUND_RE = /^Error:\s*Session not found\s*$/;
/** Same message once it arrived as a JSON `error` event's text. */
const RESUME_NOT_FOUND_MSG_RE = /^Session not found\s*$/;


/**
 * Map one raw log line (D-8 table, amended by A4). Non-JSON lines are
 * skipped, except an ANSI-stripped `Error: …` line, which is OpenCode's
 * failure message (v1 pre-session errors and v1 resume-not-found, A4g).
 */
export function mapOpencodeEvent(line: string, ctx: OpencodeMapCtx, lineIndex: number): OpencodeMapResult {
  const trimmed = line.trim();
  if (!trimmed) return { chunks: [] };
  let evt: unknown;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    evt = undefined;
  }
  if (!isRec(evt)) {
    const stripped = stripAnsi(trimmed).trim();
    const m = ERROR_LINE_RE.exec(stripped);
    if (!m) {
      if (!ctx.awaitingErrorDetail || !stripped) return { chunks: [] };
      ctx.awaitingErrorDetail = false;
      ctx.lastError = `${ctx.lastError ?? "Unexpected error"}: ${stripped}`;
      return { chunks: [{ stream: "status", data: `opencode: ${stripped}`, lineUuid: `opencode:error:${lineIndex}` }] };
    }
    const msg = m[1]!.trim();
    ctx.failed = true;
    ctx.lastError = msg;
    ctx.awaitingErrorDetail = GENERIC_ERROR_MSG_RE.test(msg);
    const res: OpencodeMapResult = {
      chunks: [{ stream: "status", data: `opencode: ${msg}`, lineUuid: `opencode:error:${lineIndex}` }],
      failed: true,
    };
    if (RESUME_NOT_FOUND_RE.test(stripped) && !ctx.sessionId) {
      ctx.resumeNotFound = true;
      res.resumeNotFound = true;
    }
    return res;
  }

  ctx.awaitingErrorDetail = false;
  const type = evt.type;
  if (type === OPENCODE_ATTEMPT_MARKER_TYPE) {
    ctx.failed = false;
    ctx.lastError = null;
    ctx.resumeNotFound = false;
    return { chunks: [] };
  }

  const res: OpencodeMapResult = { chunks: [] };
  const sid = str(evt.sessionID);
  if (sid && !ctx.sessionId) {
    ctx.sessionId = sid;
    res.sessionId = sid;
  }

  switch (type) {
    case "step_start":
      ctx.stepStarts++;
      return res;
    case "text":
    case "reasoning":
    case "tool_use": {
      const mapped = mapOpencodePart(evt.part);
      res.chunks = mapped.chunks;
      if (mapped.subagent) res.subagent = mapped.subagent;
      return res;
    }
    case "step_finish": {
      ctx.stepFinishes++;
      const part = isRec(evt.part) ? evt.part : {};
      addOpencodeTokens(ctx.usage, part.tokens, part.cost);
      const key = str(part.id) ?? String(lineIndex);
      res.chunks = [{
        stream: "status",
        data: FX_USAGE_STATUS_PREFIX + JSON.stringify(opencodeUsagePayload(ctx.usage)),
        lineUuid: `opencode:usage:${key}`,
      }];
      return res;
    }
    case "error": {
      const msg = opencodeErrorMessage(evt.error);
      ctx.failed = true;
      ctx.lastError = msg;
      res.failed = true;
      const hint = opencodeQuotaHint(evt.error, msg, ctx.model);
      res.chunks = [{ stream: "status", data: `opencode: ${msg}${hint ? ` — ${hint}` : ""}`, lineUuid: `opencode:error:${lineIndex}` }];
      if (RESUME_NOT_FOUND_MSG_RE.test(msg) && !ctx.sessionId) {
        ctx.resumeNotFound = true;
        res.resumeNotFound = true;
      }
      return res;
    }
    default:
      return res;
  }
}

/** One processor per turn; used by the real tailer AND the fake driver so
 *  both go through `mapOpencodeEvent`. Dedupes by line uuid (reattach replay
 *  from offset 0), reports the session id once, each child session once. */
export function createOpencodeLineProcessor(opts: {
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  onSubagent?: (n: OpencodeSubagentNotice) => void;
  seenLineUuids?: Set<string>;
  major: 1 | 2;
  /** The turn's `provider/model` id; it decides whether a 402 gets the Zen hint ({@link opencodeQuotaHint}). */
  model?: string | null;
}): {
  feed(line: string): void;
  result(): OpencodeLineResult;
  /** Step counts and running usage — the driver's v2 usage reconciliation reads them. */
  stats(): { stepStarts: number; stepFinishes: number; usage: OpencodeUsageTotals };
} {
  const ctx = createOpencodeMapCtx(opts.major, opts.model ?? null);
  const seen = opts.seenLineUuids ?? new Set<string>();
  const notified = new Set<string>();
  let lineIndex = 0;
  let sessionSent = false;
  return {
    feed(line: string): void {
      if (!line.trim()) return;
      const res = mapOpencodeEvent(line, ctx, lineIndex++);
      for (const c of res.chunks) {
        if (c.lineUuid) {
          if (seen.has(c.lineUuid)) continue;
          seen.add(c.lineUuid);
        }
        opts.onChunk(c.stream, c.data, c.lineUuid);
      }
      if (res.sessionId && !sessionSent) {
        sessionSent = true;
        try { opts.onSessionId?.(res.sessionId); } catch { /* noop */ }
      }
      if (res.subagent && !notified.has(res.subagent.childSessionId)) {
        notified.add(res.subagent.childSessionId);
        try { opts.onSubagent?.(res.subagent); } catch (e) {
          console.error("[opencode-run-events] onSubagent failed:", e);
        }
      }
    },
    result(): OpencodeLineResult {
      return { failed: ctx.failed, lastError: ctx.lastError, sessionId: ctx.sessionId, resumeNotFound: ctx.resumeNotFound };
    },
    stats() {
      return { stepStarts: ctx.stepStarts, stepFinishes: ctx.stepFinishes, usage: { ...ctx.usage } };
    },
  };
}
