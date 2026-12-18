// Pure decision helper for RunPanel's "rebuild from session JSONL" snapshot.
//
// Background: once a run leaves `status: "running"`, RunPanel re-parses the
// claude session JSONL and stores it as `rebuilt` — `displayedEvents` then
// splices those events in place of the live ones for every run sharing the
// snapshot's `claudeSessionId` (see `rebuiltRunIds` in RunPanel.tsx). That
// splice is a point-in-time snapshot: claude legitimately keeps emitting into
// the SAME session after a run resolves (a post-`end_turn` background-agent
// continuation is the main case), and without this check those later events
// are silently swallowed — the log looks frozen even though data is still
// flowing server-side. This module answers "does this incoming live event
// mean the snapshot is now stale and should be dropped?" so RunPanel can fall
// back to the live stream the moment that happens. It has no React/DOM
// dependency so it's unit-testable on its own (see the paired test task).

/** The subset of `rebuilt` state this check needs. */
export interface RebuiltSnapshotMeta {
  /**
   * The highest client-assigned event id RunPanel had observed at the moment
   * the snapshot was captured. Events at or below this id were already
   * accounted for (either folded into the snapshot or superseded by it), so
   * they must never re-trigger invalidation — this is what makes the check
   * safe against a replay burst (the first-load window, a snapshot reset, or
   * an older core re-delivering history), which can carry old ids.
   */
  maxLiveEventIdAtSnapshot: number;
  /**
   * The highest `run_events.id` the core had assigned before it opened the
   * transcript for this rebuild (the route's `throughEventId`), or null from a
   * core that does not send it. A saved row at or below it was read from the
   * transcript before the core read the file, so the snapshot holds it, however
   * late the panel receives it: the first-load replay of a long task is still
   * arriving while the rebuild runs, and those rows are history, not new output.
   */
  throughDbId?: number | null;
}

/** The subset of a streamed event this check needs. `id` is the panel's own
 *  monotonic arrival counter (`nextEventIdRef` in RunPanel.tsx), not the wire's
 *  `run_events.id`: the snapshot watermark is taken in the same counter. */
export interface RebuiltMaskEvent {
  id: number;
  runId: string;
  /** Set when this event belongs to a background/sub agent's stream rather
   *  than the task's main agent stream. Mirrors `RunEvent.subagentId`. */
  subagentId?: string | null;
  /** The event's `run_events.id` when it is a saved row (`StreamEvent.dbId`). */
  dbId?: number | null;
}

/**
 * Does `event` invalidate the current rebuilt-from-JSONL snapshot?
 *
 * True only when ALL of:
 *  - the event is on the MAIN stream (no `subagentId`) — the rebuild splice
 *    only ever covers the main session transcript, and a subagent tab renders
 *    its own events directly (no rebuilt path applies there), so a subagent
 *    event can never make the main snapshot stale;
 *  - the event's `runId` is one the snapshot is currently standing in for
 *    (`maskedRunIds` — RunPanel's `rebuiltRunIds`, every run sharing the
 *    snapshot's `claudeSessionId`); an event for an unrelated run/session
 *    doesn't affect what the snapshot is displaying;
 *  - the event is strictly newer than everything the snapshot already
 *    accounts for (`id > maxLiveEventIdAtSnapshot`) — guards against the SSE
 *    replay burst (re-delivered history after a snapshot reset) re-tripping
 *    the clear on events that predate the snapshot.
 */
export function invalidatesRebuiltSnapshot(
  snapshot: RebuiltSnapshotMeta,
  event: RebuiltMaskEvent,
  maskedRunIds: ReadonlySet<string>,
): boolean {
  if (event.subagentId) return false;
  // A saved row is judged by its own id against the core's: it is new only
  // when the core stored it after it began reading the transcript. Judging it
  // by arrival would count the rest of a replay still arriving as new output.
  if (snapshot.throughDbId != null && typeof event.dbId === "number") {
    if (event.dbId <= snapshot.throughDbId) return false;
  } else if (event.id <= snapshot.maxLiveEventIdAtSnapshot) {
    return false;
  }
  return maskedRunIds.has(event.runId);
}

/**
 * Did output the snapshot may not cover arrive while the rebuild was being
 * made? The coverage boundary is the moment the panel asked for the rebuild:
 * an event the panel had received by then was already in the transcript when
 * the core measured it, so the snapshot holds it. An event received after it
 * may have been appended after the core measured the file, and the snapshot
 * would then hide it. A saved row is judged by `throughDbId` instead, when the
 * core sent one: the rows of a replay still arriving were stored before the
 * rebuild began, so they are covered whenever they land. So the snapshot is taken with `maxLiveEventIdAtSnapshot`
 * at that boundary, and is not installed when an event already received past
 * it would invalidate it: the live stream stays. (One still buffered is
 * checked when it is flushed, against the same boundary.)
 */
export function arrivedPastRebuildBoundary(
  snapshot: RebuiltSnapshotMeta,
  received: Iterable<RebuiltMaskEvent>,
  maskedRunIds: ReadonlySet<string>,
): boolean {
  for (const event of received) {
    if (invalidatesRebuiltSnapshot(snapshot, event, maskedRunIds)) return true;
  }
  return false;
}
