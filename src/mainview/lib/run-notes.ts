/**
 * What the run panel says about the run itself, beside its transcript (docs/plans/agent-host-claude-sdk.md §7.4,
 * §7.5; docs/specs/session-survival.md). Three notes, each derived from data the core already sends:
 *
 *   legacy note   `Run.legacyNote`: a run an earlier build started that this core still follows from its process
 *                 ("Started before the update. If it looks stuck, press Stop; your next message continues it.").
 *   reconnecting  the run's agent host cannot be told apart from gone: the run keeps going, nothing is failed, and the
 *                 panel says it is reconnecting. The driver writes a `status` line; a line that is the last thing the
 *                 run said, and says "reconnecting", is the state.
 *   sign in       the run's turn failed because the account is signed out (`claude-sign-in:` status line). The panel
 *                 offers "Sign in", which opens a terminal for the task's harness.
 */
import {
  isReconnectingStatusText,
  parseClaudeSignInStatus,
  type ClaudeSignInStatus,
  type Run,
  type RunEvent,
} from "../../shared/types.ts";

/** The spec's words for the note under a run that started before the update (§7.5). The core sends the same text as `Run.legacyNote`. */
export const LEGACY_RUN_NOTE =
  "Started before the update. If it looks stuck, press Stop; your next message continues it.";

/** What the panel shows while the host is unknown. */
export const RECONNECTING_TEXT = "Reconnecting to the agent host. The task keeps running and nothing is lost.";

/** The label of the sign-in button. */
export const SIGN_IN_LABEL = "Sign in";

/** The newest running run that carries a legacy note, and its text; `null` when none does. */
export function legacyRunNote(runs: readonly Pick<Run, "id" | "status" | "legacyNote">[]): { runId: string; text: string } | null {
  for (const r of runs) {
    if (r.status === "running" && typeof r.legacyNote === "string" && r.legacyNote.trim() !== "") {
      return { runId: r.id, text: r.legacyNote };
    }
  }
  return null;
}

/** A driver's `status` line that says the host is being reconnected to ("reconnecting to the agent host", "the agent host is still starting — reconnecting"). */
export function isReconnectingStatus(data: string): boolean {
  return isReconnectingStatusText(data);
}

/** A failed answer or send that says the host is being reconnected to (the 503 of the card and Stop routes). */
export function isReconnectingMessage(message: string): boolean {
  return /\breconnecting\b/i.test(message);
}

/**
 * True while the run is still running and the last thing it said, in any stream, is that it is reconnecting: any later
 * event (the host answered) clears the state. Events of other runs are ignored.
 */
export function runIsReconnecting(events: readonly Pick<RunEvent, "runId" | "stream" | "data">[], run: Pick<Run, "id" | "status"> | null): boolean {
  if (!run || run.status !== "running") return false;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.runId !== run.id) continue;
    return e.stream === "status" && isReconnectingStatus(e.data);
  }
  return false;
}

/** The sign-in state the run's driver reported (the newest `claude-sign-in:` line of that run), or `null`. */
export function runSignInStatus(events: readonly Pick<RunEvent, "runId" | "stream" | "data">[], run: Pick<Run, "id"> | null): ClaudeSignInStatus | null {
  if (!run) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.runId !== run.id || e.stream !== "status") continue;
    const parsed = parseClaudeSignInStatus(e.data);
    if (parsed) return parsed;
  }
  return null;
}
