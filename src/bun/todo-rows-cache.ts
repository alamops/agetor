import type { TodoProgressEvent } from "../shared/todo-progress.ts";

/**
 * Each task's todo-family rows (what `runs.todoRelevantEventsForTask` returns)
 * and the id of the last one read, so a todo chunk asks the database only for
 * the rows after it. The full query's LIKE filters read every tool row of the
 * task: 506 ms cold on a 56 MB task, on the database worker, for every
 * TodoWrite / TaskCreate / TaskUpdate chunk.
 *
 * An entry is only valid while no row it holds changes. A row that is
 * rewritten in place (`runs.replaceMainEventDataByLineUuid`: Cursor's and
 * Antigravity's growing tool calls, OpenCode's tool name learned late) may be
 * a todo row, or may become one with an id below `lastId`, so each rewrite
 * drops its task's entry (`forgetTodoRows`) and the next todo chunk reads the
 * task in full, as it did before this cache. Archive and delete drop it too.
 */
export interface TodoRowsEntry {
  lastId: number;
  rows: TodoProgressEvent[];
}

/** Tasks kept; past it the least recently used one is dropped. */
export const TODO_ROWS_CACHE_MAX = 64;

const cache = new Map<string, TodoRowsEntry>();

/** The task's entry (a new, empty one when absent), made the most recently used. */
export function todoRowsEntry(taskId: string): TodoRowsEntry {
  let entry = cache.get(taskId);
  if (entry) cache.delete(taskId); // re-inserted below: the Map's order is its use order
  else entry = { lastId: 0, rows: [] };
  cache.set(taskId, entry);
  if (cache.size > TODO_ROWS_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return entry;
}

/** Add rows read after `entry.lastId`, in id order. Two reads for one task can
 *  overlap, so only rows past what the entry already holds are added: none
 *  twice, and the order stays by id. */
export function mergeTodoRows(entry: TodoRowsEntry, fresh: ReadonlyArray<{ id: number; stream: string; data: string }>): void {
  for (const row of fresh) {
    if (row.id <= entry.lastId) continue;
    entry.rows.push({ stream: row.stream, data: row.data });
    entry.lastId = row.id;
  }
}

/** Drop the task's rows: the next todo chunk reads them all again. */
export function forgetTodoRows(taskId: string): void {
  cache.delete(taskId);
}

/**
 * Bring the task's rows up to date with `read` (the rows after an id) and
 * return them all. An entry dropped while `read` was in flight may hold a row
 * that has been rewritten since, so the task is then read again: in full,
 * because the next entry is a new one. A full read is never repeated: the
 * database answers in order, so it holds every rewrite made before it was
 * asked. It replaces the rows, where a partial one adds to them.
 */
export async function refreshTodoRows(
  taskId: string,
  read: (afterId: number) => Promise<ReadonlyArray<{ id: number; stream: string; data: string }>>,
): Promise<TodoProgressEvent[]> {
  for (;;) {
    const entry = todoRowsEntry(taskId);
    const full = entry.lastId === 0;
    const fresh = await read(entry.lastId);
    if (full && (fresh.at(-1)?.id ?? 0) >= entry.lastId) {
      // Another first read may have filled the entry meanwhile, before a rewrite this one saw.
      entry.rows = [];
      entry.lastId = 0;
    }
    mergeTodoRows(entry, fresh);
    if (full || cache.get(taskId) === entry) return entry.rows;
  }
}

/** Tests: whether the task has an entry. */
export function hasTodoRows(taskId: string): boolean {
  return cache.has(taskId);
}
