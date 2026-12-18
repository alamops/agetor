import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { forgetTodoRows, hasTodoRows, mergeTodoRows, refreshTodoRows, TODO_ROWS_CACHE_MAX, todoRowsEntry } from "./todo-rows-cache.ts";

const row = (id: number) => ({ id, stream: "tool_use", data: `{"id":"t${id}","name":"TodoWrite"}` });

test("rows merge in id order and an overlapping read adds nothing twice", () => {
  const e = todoRowsEntry("todo-cache-merge");
  mergeTodoRows(e, [row(3), row(5)]);
  // A read that started before the first merged (same `afterId`) returns them again, plus a newer one.
  mergeTodoRows(e, [row(3), row(5), row(9)]);
  // A slower read that saw fewer rows arrives last.
  mergeTodoRows(e, [row(3)]);
  expect(e.lastId).toBe(9);
  expect(e.rows.map((r) => r.data)).toEqual([row(3).data, row(5).data, row(9).data]);
  expect(e.rows[0]).toEqual({ stream: "tool_use", data: row(3).data });
  forgetTodoRows("todo-cache-merge");
});

test("the entry is kept across calls and dropped by forgetTodoRows", () => {
  const e = todoRowsEntry("todo-cache-keep");
  mergeTodoRows(e, [row(1)]);
  expect(todoRowsEntry("todo-cache-keep")).toBe(e);
  forgetTodoRows("todo-cache-keep");
  expect(hasTodoRows("todo-cache-keep")).toBe(false);
  const fresh = todoRowsEntry("todo-cache-keep");
  expect(fresh).not.toBe(e);
  expect(fresh).toEqual({ lastId: 0, rows: [] });
  forgetTodoRows("todo-cache-keep");
});

test("past the cap the least recently used task is dropped", () => {
  const ids = Array.from({ length: TODO_ROWS_CACHE_MAX }, (_, i) => `todo-cache-lru-${i}`);
  for (const id of ids) todoRowsEntry(id);
  todoRowsEntry(ids[0]!); // used again: now the most recent
  todoRowsEntry("todo-cache-lru-extra");
  expect(hasTodoRows(ids[0]!)).toBe(true);
  expect(hasTodoRows(ids[1]!)).toBe(false);
  expect(hasTodoRows("todo-cache-lru-extra")).toBe(true);
  for (const id of [...ids, "todo-cache-lru-extra"]) forgetTodoRows(id);
});

describe("refreshTodoRows", () => {
  /** A task's rows as the database holds them, and what was asked of it. */
  function table(taskId: string, ids: number[]) {
    const rows = ids.map(row);
    const asked: number[] = [];
    const read = async (afterId: number) => {
      asked.push(afterId);
      return rows.filter((r) => r.id > afterId).map((r) => ({ ...r }));
    };
    const data = async () => (await refreshTodoRows(taskId, read)).map((r) => r.data);
    return { rows, asked, read, data, all: () => rows.map((r) => r.data) };
  }

  test("only the rows after the last one read are asked for", async () => {
    const t = table("todo-refresh-delta", [3, 5]);
    expect(await t.data()).toEqual(t.all());
    t.rows.push(row(9));
    expect(await t.data()).toEqual(t.all());
    expect(await t.data()).toEqual(t.all());
    expect(t.asked).toEqual([0, 5, 9]);
    forgetTodoRows("todo-refresh-delta");
  });

  test("a row rewritten while a partial read is in flight is read again, in full, once", async () => {
    const id = "todo-refresh-race";
    const t = table(id, [3, 5]);
    await t.data();
    t.rows.push(row(9));
    // The rewrite was made before this read and its reply, which drops the entry, arrives first.
    t.rows[0]!.data = "rewritten";
    let first = true;
    const rows = await refreshTodoRows(id, async (afterId) => {
      if (first) { first = false; forgetTodoRows(id); }
      return t.read(afterId);
    });
    expect(rows.map((r) => r.data)).toEqual(t.all());
    expect(t.asked).toEqual([0, 5, 0]);
    expect(await t.data()).toEqual(t.all());
    expect(t.asked.at(-1)).toBe(9); // and the new entry is kept
    forgetTodoRows(id);
  });

  test("a full read is not repeated, however often the rows are rewritten meanwhile", async () => {
    const id = "todo-refresh-full";
    const t = table(id, [3]);
    await refreshTodoRows(id, async (afterId) => { forgetTodoRows(id); return t.read(afterId); });
    expect(t.asked).toEqual([0]);
    expect(hasTodoRows(id)).toBe(false); // what it read may be old by now: the next one reads in full
  });

  test("two first reads at once: the later one's copy of a rewritten row wins", async () => {
    const id = "todo-refresh-two";
    const t = table(id, [3, 5]);
    const releases: Array<() => void> = [];
    const queued = (afterId: number) => {
      const answer = t.read(afterId); // what the database holds when its turn comes
      return new Promise<void>((r) => releases.push(r)).then(() => answer);
    };
    const one = refreshTodoRows(id, queued);
    t.rows[0]!.data = "rewritten";
    const two = refreshTodoRows(id, queued);
    releases[0]!();
    await one;
    forgetTodoRows(id); // the rewrite's reply
    releases[1]!();
    expect((await two).map((r) => r.data)).toEqual(["rewritten", row(5).data]);
  });
});

test("every in-place rewrite of a main event drops the task's cached todo rows", () => {
  const dir = import.meta.dir;
  let sites = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const lines = readFileSync(path.join(dir, name), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!line.includes("runs.replaceMainEventDataByLineUuid(")) return;
      sites++;
      expect(`${name}: ${lines.slice(i, i + 5).join("\n")}`).toContain("forgetTodoRows(");
    });
  }
  expect(sites).toBeGreaterThanOrEqual(3);
});
