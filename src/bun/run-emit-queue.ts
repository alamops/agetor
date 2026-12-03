// Per-run ordered append-and-emit (docs/plans/non-blocking-core.md, T10a).
//
// With an async database an insert is a thread hop, so two flows appending to
// the same run could finish out of order and send their live SSE events out of id
// order. `appendAndEmit` chains each call on the previous one for the same run
// id: inserts run one at a time per run, and each emit happens right after its
// own insert resolves, in call order. Different runs never wait on each other.
//
// A failed insert rejects only its own call (and is logged); the chain moves on.
// A run's chain entry is deleted as soon as it settles, so the map stays empty
// when idle and a long-lived core does not leak one entry per run.

const tails = new Map<number | string, Promise<void>>();

interface PendingBatchEntry<Item = unknown, Row = unknown> {
  item: Item;
  emit: (row: Row) => void;
  resolve: (row: Row) => void;
  reject: (err: unknown) => void;
  insertSingleFallback?: (item: Item) => Promise<Row>;
}

interface PendingBatch {
  entries: PendingBatchEntry[];
}

const pendingBatches = new Map<number | string, PendingBatch>();

export function appendAndEmit<Row>(
  runId: number | string,
  insert: () => Promise<Row>,
  emit: (row: Row) => void,
): Promise<Row> {
  // Seal any open micro-batch ahead of this unbatched call so strict FIFO
  // ordering holds across mixed batched + unbatched appends on the same run.
  pendingBatches.delete(runId);
  const prev = tails.get(runId) ?? Promise.resolve();
  const result = prev.then(async () => {
    const row = await insert();
    try {
      emit(row);
    } catch (e) {
      // A throwing emitter must not lose the saved row or stall later calls.
      console.error(`[run-emit-queue] emit for run ${String(runId)} threw`, e);
    }
    return row;
  });
  const tail: Promise<void> = result.then(
    () => undefined,
    (e: unknown) => {
      console.error(`[run-emit-queue] insert for run ${String(runId)} failed`, e);
    },
  );
  tails.set(runId, tail);
  void tail.then(() => {
    // Only the latest call for the run clears the entry.
    if (tails.get(runId) === tail) tails.delete(runId);
  });
  return result;
}

/**
 * Group-commit micro-batching variant of {@link appendAndEmit}.
 *
 * All items queued synchronously in the same turn — and all items arriving
 * while the previous batch for `runId` is in flight on the DB worker —
 * coalesce into a single `insertBatch(items)` call (one `postMessage` hop and
 * one SQLite `BEGIN IMMEDIATE` transaction), then emit and resolve in strict
 * arrival order. Adds zero timer latency on a quiet run.
 */
export function appendAndEmitBatched<Item, Row>(
  runId: number | string,
  item: Item,
  insertBatch: (items: Item[]) => Promise<Row[]>,
  emit: (row: Row) => void,
  insertSingleFallback?: (item: Item) => Promise<Row>,
): Promise<Row> {
  return new Promise<Row>((resolve, reject) => {
    const entry: PendingBatchEntry<Item, Row> = { item, emit, resolve, reject, insertSingleFallback };
    const existing = pendingBatches.get(runId);
    if (existing) {
      existing.entries.push(entry as PendingBatchEntry);
      return;
    }
    const batch: PendingBatch = { entries: [entry as PendingBatchEntry] };
    pendingBatches.set(runId, batch);
    const prev = tails.get(runId) ?? Promise.resolve();
    const tail: Promise<void> = prev.then(async () => {
      // Detach before awaiting the DB hop so chunks arriving while this batch
      // writes automatically coalesce into the next batch.
      if (pendingBatches.get(runId) === batch) pendingBatches.delete(runId);
      const entries = batch.entries as Array<PendingBatchEntry<Item, Row>>;
      try {
        const rows = await insertBatch(entries.map((e) => e.item));
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i]!;
          const row = rows[i]!;
          try {
            e.emit(row);
          } catch (emitErr) {
            console.error(`[run-emit-queue] emit for run ${String(runId)} threw`, emitErr);
          }
          e.resolve(row);
        }
      } catch (batchErr) {
        if (entries.length > 1 && entries.some((e) => e.insertSingleFallback)) {
          // One bad row in a multi-row batch: retry individually so healthy
          // siblings still persist and emit in order.
          for (const e of entries) {
            if (!e.insertSingleFallback) {
              e.reject(batchErr);
              continue;
            }
            try {
              const row = await e.insertSingleFallback(e.item);
              try {
                e.emit(row);
              } catch (emitErr) {
                console.error(`[run-emit-queue] emit for run ${String(runId)} threw`, emitErr);
              }
              e.resolve(row);
            } catch (singleErr) {
              e.reject(singleErr);
            }
          }
        } else {
          for (const e of entries) e.reject(batchErr);
        }
      }
    });
    tails.set(runId, tail);
    void tail.then(() => {
      if (tails.get(runId) === tail) tails.delete(runId);
    });
  });
}

/** Number of runs with a call in flight (tests). */
export function pendingRunQueues(): number {
  return tails.size;
}
