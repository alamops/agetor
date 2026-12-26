import { useEffect, useRef, useState } from "react";
import { streamSse } from "../sse.ts";
import type { GlobalEvent } from "../../shared/types.ts";
import { eventPipelineParentId } from "../notify.ts";
import { LEAD_FAILED, LEAD_REPLIED } from "../../shared/crew-lead.ts";
import { escapeFreeText } from "../../shared/terminal-text.ts";

export interface Toast {
  text: string;
  color: string;
}

const TOAST_MS = 4000;

/**
 * Subscribe to the global event stream (`GET /events`) and surface the latest
 * noteworthy transition as a transient toast — the dashboard equivalent of the
 * app's success/fail/needs-you notifications. Auto-clears after a few seconds.
 *
 * `hiddenTaskIds` — a pipeline's hidden step tasks (`pipelineParentId` set),
 * same set the dashboard already filters out of its board (D11,
 * `docs/plans/pipelines.md`) — is threaded through to {@link toastFor} so a
 * step task's own run-status/blocked events never surface a toast naming a
 * task id the user can't find on the board; the pipeline parent's own
 * `column`/`pipeline`-run events cover the same information at the level the
 * user actually sees.
 */
export function useGlobalEvents(
  dataDir?: string,
  hiddenTaskIds?: ReadonlySet<string>,
  /** Every event, before toast filtering: the dashboard's one stream also
   *  carries `tasks-changed`, which `useTasks` answers with an early fetch. */
  onEvent?: (e: GlobalEvent) => void,
  /** The task of each project's orchestrator, with the project's name. */
  leadNames?: ReadonlyMap<string, string>,
): Toast | null {
  const [toast, setToast] = useState<Toast | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Read via a ref inside the subscription callback so a `tasks` poll tick
  // (which recomputes the caller's Set) never has to tear down and
  // re-establish the SSE connection.
  const hiddenRef = useRef(hiddenTaskIds);
  hiddenRef.current = hiddenTaskIds;
  const leadsRef = useRef(leadNames);
  leadsRef.current = leadNames;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    const handle = streamSse<GlobalEvent>(
      "/events",
      (e) => {
        onEventRef.current?.(e);
        const t = toastFor(e, hiddenRef.current, leadsRef.current);
        if (!t) return;
        setToast(t);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setToast(null), TOAST_MS);
      },
      { dataDir },
    );
    return () => {
      handle.close();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [dataDir]);

  return toast;
}

export function toastFor(e: GlobalEvent, hiddenTaskIds?: ReadonlySet<string>, leadNames?: ReadonlyMap<string, string>): Toast | null {
  // An orchestrator's turn is a reply, not a task that succeeded.
  const project = "taskId" in e && e.taskId ? leadNames?.get(e.taskId) : undefined;
  if (project !== undefined) {
    if (e.kind === "run-status" && e.reason !== "harness-swap" && e.reason !== "harness-exhausted" && e.reason !== "held") {
      if (e.status === "succeeded") return { text: `◆ ${LEAD_REPLIED} · ${project}`, color: "green" };
      if (e.status === "failed") return { text: `✗ ${LEAD_FAILED} · ${project}`, color: "red" };
    }
    if (e.kind === "column" && e.column === "blocked") return { text: `! the orchestrator needs you · ${project}`, color: "yellow" };
    return null;
  }
  const short = (id: string) => id.slice(0, 8);
  // Hidden pipeline step task — the parent's own events cover it. The
  // event's own `pipelineParentId` stamp is consulted FIRST so a step that
  // settles before the dashboard ever polled its row is still hidden; the
  // `hiddenTaskIds` lookup is the fallback for an older core.
  const hidden = (taskId: string) => eventPipelineParentId(e) !== null || hiddenTaskIds?.has(taskId) === true;
  if (e.kind === "run-status") {
    if (hidden(e.taskId)) return null;
    // A failover's old run is recorded failed while the task keeps running;
    // the `harness-swap` event carries the good news, and the blocked-column
    // toast owns the all-exhausted case. Never paint "failed" for either.
    if (e.reason === "harness-swap" || e.reason === "harness-exhausted") return null;
    // The turn ended while the agent host still runs the task's background work: the end of the work says "succeeded".
    if (e.reason === "held") return null;
    if (e.status === "succeeded") return { text: `✓ ${short(e.taskId)} succeeded`, color: "green" };
    if (e.status === "failed") return { text: `✗ ${short(e.taskId)} failed`, color: "red" };
    if (e.status === "orphaned") return { text: `… ${short(e.taskId)} orphaned`, color: "yellow" };
    return null; // cancelled — no toast (the user did it)
  }
  if (e.kind === "harness-swap") {
    if (hidden(e.taskId)) return null;
    // The label is stored as typed: escape it before it reaches the terminal.
    return {
      // No `(1/1)` for a one-member stack's same-account retry (review N1).
      text: `⇄ ${short(e.taskId)} switched to ${escapeFreeText(e.toLabel)}${e.count < 2 ? "" : ` (${e.position}/${e.count})`}`,
      color: "cyan",
    };
  }
  if (e.kind === "column" && e.column === "blocked") {
    if (hidden(e.taskId)) return null;
    const why = e.reason === "api-error"
      ? " (API error)"
      : e.reason === "harness-exhausted"
        ? " (stack out of quota)"
        : e.reason === "harness-swap-failed"
          ? " (no usable backup account)"
          : "";
    return { text: `! ${short(e.taskId)} needs you${why}`, color: "yellow" };
  }
  // A send the app answered `pending: true` (session still launching) failed
  // after the fact — the message was re-stashed into the task's backlog when
  // `savedToBacklog` says so. Live-only; the dashboard has no persistent
  // surface for it, so a one-line toast is all it gets.
  if (e.kind === "send-failed") {
    if (hidden(e.taskId)) return null;
    return {
      text: `! ${short(e.taskId)} message not delivered${e.savedToBacklog ? " — saved to its backlog" : ""}`,
      color: "yellow",
    };
  }
  return null;
}
