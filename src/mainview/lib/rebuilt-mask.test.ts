import { describe, expect, test } from "bun:test";
import { arrivedPastRebuildBoundary, invalidatesRebuiltSnapshot, type RebuiltSnapshotMeta } from "./rebuilt-mask.ts";

const snapshot = (maxLiveEventIdAtSnapshot: number): RebuiltSnapshotMeta => ({
  maxLiveEventIdAtSnapshot,
});

describe("invalidatesRebuiltSnapshot", () => {
  test("a newer main-stream event for a masked run invalidates the snapshot", () => {
    const masked = new Set(["run-1"]);
    expect(
      invalidatesRebuiltSnapshot(snapshot(10), { id: 11, runId: "run-1" }, masked),
    ).toBe(true);
  });

  test("subagent events never invalidate, regardless of id or run", () => {
    const masked = new Set(["run-1"]);
    // Newer id, masked run, but tagged as a subagent event.
    expect(
      invalidatesRebuiltSnapshot(
        snapshot(10),
        { id: 999, runId: "run-1", subagentId: "sub-1" },
        masked,
      ),
    ).toBe(false);
  });

  test("subagent events don't invalidate even for an unmasked run at a huge id", () => {
    const masked = new Set(["run-1"]);
    expect(
      invalidatesRebuiltSnapshot(
        snapshot(0),
        { id: 100000, runId: "run-unrelated", subagentId: "sub-2" },
        masked,
      ),
    ).toBe(false);
  });

  test("events at or below the snapshot's max id never invalidate (SSE replay safety)", () => {
    const masked = new Set(["run-1"]);
    expect(
      invalidatesRebuiltSnapshot(snapshot(10), { id: 10, runId: "run-1" }, masked),
    ).toBe(false);
    expect(
      invalidatesRebuiltSnapshot(snapshot(10), { id: 1, runId: "run-1" }, masked),
    ).toBe(false);
  });

  test("a replay burst of old ids for the masked run does not re-trip the clear", () => {
    const masked = new Set(["run-1", "run-2"]);
    // Simulates SSE reconnect replaying the full history, including ids well
    // below the snapshot's watermark, for every run sharing the session.
    for (let id = 0; id <= 10; id++) {
      expect(
        invalidatesRebuiltSnapshot(snapshot(10), { id, runId: "run-1" }, masked),
      ).toBe(false);
    }
  });

  test("events for non-masked runs never invalidate, even when strictly newer", () => {
    const masked = new Set(["run-1"]);
    expect(
      invalidatesRebuiltSnapshot(snapshot(10), { id: 11, runId: "run-2" }, masked),
    ).toBe(false);
  });

  test("empty maskedRunIds set never invalidates", () => {
    const masked = new Set<string>();
    expect(
      invalidatesRebuiltSnapshot(snapshot(0), { id: 1, runId: "run-1" }, masked),
    ).toBe(false);
  });

  test("a main-stream event newer than the snapshot but for a different masked run in a multi-run snapshot is ignored", () => {
    const masked = new Set(["run-1", "run-2"]);
    expect(
      invalidatesRebuiltSnapshot(snapshot(5), { id: 6, runId: "run-3" }, masked),
    ).toBe(false);
    expect(
      invalidatesRebuiltSnapshot(snapshot(5), { id: 6, runId: "run-2" }, masked),
    ).toBe(true);
  });
});

describe("arrivedPastRebuildBoundary", () => {
  const masked = new Set(["run-1"]);
  test("a main-stream event of a masked run received after the request keeps the live stream", () => {
    expect(arrivedPastRebuildBoundary(snapshot(10), [{ id: 9, runId: "run-1" }, { id: 11, runId: "run-1" }], masked)).toBe(true);
  });
  test("events received before the request, subagent events and other runs' events do not", () => {
    expect(arrivedPastRebuildBoundary(snapshot(10), [
      { id: 10, runId: "run-1" },
      { id: 12, runId: "run-1", subagentId: "sub-1" },
      { id: 13, runId: "run-2" },
    ], masked)).toBe(false);
  });
});

describe("throughDbId: the replay of a long task still arriving during the rebuild", () => {
  const masked = new Set(["run-1"]);
  const meta = (maxLiveEventIdAtSnapshot: number, throughDbId: number | null): RebuiltSnapshotMeta => ({
    maxLiveEventIdAtSnapshot,
    throughDbId,
  });

  test("replayed rows received after the request but stored before it began are covered", () => {
    // The rebuild was asked for after 2 events arrived (boundary 1); 3000 more
    // replay rows, all stored before the core read the transcript, landed later.
    const received = Array.from({ length: 3000 }, (_, i) => ({ id: i + 2, runId: "run-1", dbId: 500 + i }));
    expect(arrivedPastRebuildBoundary(meta(1, 4000), received, masked)).toBe(false);
    expect(invalidatesRebuiltSnapshot(meta(1, 4000), { id: 9000, runId: "run-1", dbId: 3999 }, masked)).toBe(false);
  });

  test("a row stored after the rebuild began is new output", () => {
    expect(invalidatesRebuiltSnapshot(meta(1, 4000), { id: 9001, runId: "run-1", dbId: 4001 }, masked)).toBe(true);
    expect(arrivedPastRebuildBoundary(meta(1, 4000), [{ id: 2, runId: "run-1", dbId: 4001 }], masked)).toBe(true);
  });

  test("an unsaved live frame, or a core that sends no throughEventId, is judged by arrival as before", () => {
    expect(invalidatesRebuiltSnapshot(meta(10, 4000), { id: 11, runId: "run-1" }, masked)).toBe(true);
    expect(invalidatesRebuiltSnapshot(meta(10, 4000), { id: 10, runId: "run-1" }, masked)).toBe(false);
    expect(invalidatesRebuiltSnapshot(meta(10, null), { id: 11, runId: "run-1", dbId: 5 }, masked)).toBe(true);
  });

  test("subagent rows and other runs stay ignored", () => {
    expect(invalidatesRebuiltSnapshot(meta(1, 10), { id: 50, runId: "run-1", dbId: 99, subagentId: "s" }, masked)).toBe(false);
    expect(invalidatesRebuiltSnapshot(meta(1, 10), { id: 50, runId: "run-2", dbId: 99 }, masked)).toBe(false);
  });
});
