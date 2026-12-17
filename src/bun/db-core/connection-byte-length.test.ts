// `sqlByteLength` (docs/architecture/persistence.md): the run_events byte
// budgets read each body's length from its record header. Pins that the
// expression it picks counts UTF-8 bytes exactly like the old
// `LENGTH(CAST(… AS BLOB))`, for ASCII, multi-byte text, a value that spills
// onto overflow pages, and NULL.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sqlByteLength } from "./connection.ts";

describe("sqlByteLength", () => {
  test("uses octet_length on this SQLite and counts the same bytes as the cast", () => {
    const conn = new Database(":memory:");
    conn.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, data TEXT)");
    const values = ["", "plain ascii", "é — ✓ 日本 🙂", "x".repeat(300_000) + "é", null];
    const insert = conn.query("INSERT INTO t (data) VALUES (?)");
    for (const v of values) insert.run(v);
    const expr = sqlByteLength(conn, "data");
    expect(expr).toBe("octet_length(data)");
    const rows = conn
      .query<{ fast: number | null; cast: number | null; data: string | null }, []>(
        `SELECT ${expr} AS fast, LENGTH(CAST(data AS BLOB)) AS cast, data FROM t ORDER BY id`,
      )
      .all();
    for (const r of rows) {
      expect(r.fast).toBe(r.cast);
      expect(r.fast).toBe(r.data === null ? null : Buffer.byteLength(r.data, "utf8"));
    }
    conn.close();
  });

  test("falls back to the cast when octet_length is missing, and decides once per connection", () => {
    let probes = 0;
    const fake = {
      query: (sql: string) => {
        probes++;
        if (sql.includes("octet_length")) throw new Error("no such function: octet_length");
        return { get: () => null };
      },
    } as unknown as Database;
    expect(sqlByteLength(fake, "run_events.data")).toBe("LENGTH(CAST(run_events.data AS BLOB))");
    expect(sqlByteLength(fake, "data")).toBe("LENGTH(CAST(data AS BLOB))");
    expect(probes).toBe(1);
  });
});
