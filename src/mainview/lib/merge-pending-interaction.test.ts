import { expect, test } from "bun:test";
import { bootstrapPendingInteractions, mergePendingInteraction, mergePendingInteractionSnapshot } from "./merge-pending-interaction.ts";

test("mergePendingInteraction appends a new id and keeps the previous list's other cards", () => {
  const current = [{ id: "a", delivery: "live" }];
  const next = mergePendingInteraction(current, { id: "b", delivery: "live" });
  expect(next).toEqual([
    { id: "a", delivery: "live" },
    { id: "b", delivery: "live" },
  ]);
  expect(current).toEqual([{ id: "a", delivery: "live" }]);
});

test("mergePendingInteraction replaces a same-id card when delivery changes", () => {
  const current = [{ id: "ask-1", delivery: "live", title: "Pick" }];
  const incoming = { id: "ask-1", delivery: "restart-followup", title: "Pick" };
  const next = mergePendingInteraction(current, incoming);
  expect(next).toHaveLength(1);
  expect(next[0]).toEqual(incoming);
  expect(next[0]).not.toBe(current[0]);
});

test("mergePendingInteraction returns the same array when the payload is unchanged", () => {
  const current = [{ id: "ask-1", delivery: "live" }];
  expect(mergePendingInteraction(current, { id: "ask-1", delivery: "live" })).toBe(current);
});

test("mergePendingInteractionSnapshot fills an empty list from the bootstrap", () => {
  const snapshot = [{ id: "ask-1", delivery: "live" }];
  expect(mergePendingInteractionSnapshot([], snapshot, new Set())).toEqual(snapshot);
});

test("mergePendingInteractionSnapshot keeps a stream update over an older snapshot of the same id", () => {
  const current = [{ id: "ask-1", delivery: "restart-followup" }];
  const snapshot = [{ id: "ask-1", delivery: "live" }];
  expect(mergePendingInteractionSnapshot(current, snapshot, new Set())).toBe(current);
});

test("mergePendingInteractionSnapshot does not resurrect an id the stream already resolved", () => {
  const current = [{ id: "keep", delivery: "live" }];
  const snapshot = [
    { id: "keep", delivery: "live" },
    { id: "gone", delivery: "live" },
  ];
  expect(mergePendingInteractionSnapshot(current, snapshot, new Set(["gone"]))).toBe(current);
});

test("mergePendingInteractionSnapshot appends a bootstrap card the stream has not seen", () => {
  const current = [{ id: "live", delivery: "restart-followup" }];
  const snapshot = [
    { id: "live", delivery: "live" },
    { id: "earlier", delivery: "live" },
  ];
  expect(mergePendingInteractionSnapshot(current, snapshot, new Set())).toEqual([
    { id: "live", delivery: "restart-followup" },
    { id: "earlier", delivery: "live" },
  ]);
});

// ── bootstrapPendingInteractions ─────────────────────────────────────────

function manualTimers() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  return {
    pending,
    timers: {
      setTimer: (fn: () => void, ms: number) => { pending.set(++next, { fn, ms }); return next; },
      clearTimer: (handle: unknown) => { pending.delete(handle as number); },
    },
    /** Fire the one scheduled retry and let its fetch settle. */
    async fire() {
      expect(pending.size).toBe(1);
      const [id, t] = [...pending.entries()][0]!;
      pending.delete(id);
      t.fn();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

test("bootstrapPendingInteractions applies the snapshot after a failed first fetch", async () => {
  const t = manualTimers();
  const results: Array<() => Promise<string[]>> = [
    () => Promise.reject(new Error("Could not connect to the server.")),
    () => Promise.resolve(["card-1"]),
  ];
  let calls = 0;
  const applied: string[][] = [];
  bootstrapPendingInteractions(() => results[calls++]!(), (v) => applied.push(v), { delaysMs: [500, 1000], timers: t.timers });
  await flush();
  expect(applied).toEqual([]);
  expect([...t.pending.values()].map((p) => p.ms)).toEqual([500]);
  await t.fire();
  expect(calls).toBe(2);
  expect(applied).toEqual([["card-1"]]);
  expect(t.pending.size).toBe(0);
});

test("bootstrapPendingInteractions stops after the last wait and fetches once when the first succeeds", async () => {
  const t = manualTimers();
  let calls = 0;
  bootstrapPendingInteractions(() => { calls++; return Promise.reject(new Error("down")); }, () => {}, { delaysMs: [500, 1000], timers: t.timers });
  await flush();
  await t.fire();
  expect([...t.pending.values()].map((p) => p.ms)).toEqual([1000]);
  await t.fire();
  expect(calls).toBe(3);
  expect(t.pending.size).toBe(0);

  const ok = manualTimers();
  let okCalls = 0;
  const applied: number[] = [];
  bootstrapPendingInteractions(() => { okCalls++; return Promise.resolve(7); }, (v) => applied.push(v), { timers: ok.timers });
  await flush();
  expect(okCalls).toBe(1);
  expect(applied).toEqual([7]);
  expect(ok.pending.size).toBe(0);
});

test("bootstrapPendingInteractions applies nothing and retries nothing once stopped", async () => {
  // Stopped while the fetch is in flight (a task switch): its answer is dropped.
  const t = manualTimers();
  let resolve!: (v: string[]) => void;
  const applied: string[][] = [];
  const stop = bootstrapPendingInteractions(() => new Promise<string[]>((r) => { resolve = r; }), (v) => applied.push(v), { timers: t.timers });
  stop();
  resolve(["stale"]);
  await flush();
  expect(applied).toEqual([]);

  // Stopped while a retry waits: the timer is cleared and never fires.
  const u = manualTimers();
  let calls = 0;
  const stopU = bootstrapPendingInteractions(() => { calls++; return Promise.reject(new Error("down")); }, () => {}, { timers: u.timers });
  await flush();
  expect(u.pending.size).toBe(1);
  stopU();
  expect(u.pending.size).toBe(0);
  expect(calls).toBe(1);
});
