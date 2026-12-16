/**
 * The trusted-repositories ops (migration 102, docs/plans/agent-host-claude-sdk.md
 * 7.3) over the real in-process db.ts singleton, through `db.ts` (synchronous)
 * and `db-async.ts` (Promises). The same ops through a real worker thread are
 * in queued-inputs-worker.test.ts.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rmTestDataDir, snapshotTestEnv } from "../../test-data-dir.ts";

// Top level, before any import that opens the database.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-trust-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR ??= DATA_DIR;

const { trust } = await import("../../db.ts");
const asyncDb = await import("../../db-async.ts");
const { trustOps } = await import("./trust.ts");

afterAll(() => {
  rmTestDataDir(DATA_DIR);
  restoreEnv();
});

const fresh = (name: string) => `/repos/${name}-${randomUUID()}`;

describe("trust.add, has, list, missing", () => {
  test("add trusts exact paths once, keeps the first source, and says which were new", () => {
    const [a, b] = [fresh("a"), fresh("b")];
    expect(trust.has(a)).toBe(false);
    expect(trust.add([a, b, a], "card")).toEqual([a, b]);
    expect(trust.has(a)).toBe(true);
    expect(trust.has(b)).toBe(true);
    // A second add changes nothing, and the first source stays.
    expect(trust.add([a], "other")).toEqual([]);
    const row = trust.list().find((r) => r.path === a)!;
    expect(row).toMatchObject({ path: a, source: "card" });
    expect(row.createdAt).toBeGreaterThan(1_000_000_000_000);
  });

  test("paths are matched exactly as given: no trimming, case folding or trailing-slash folding", () => {
    const p = fresh("exact");
    trust.add([p], "card");
    expect(trust.has(`${p}/`)).toBe(false);
    expect(trust.has(p.toUpperCase())).toBe(false);
    expect(trust.has(` ${p}`)).toBe(false);
  });

  test("add rejects a relative path, a `..` segment, a trailing separator, an empty or odd value and a bad source, and adds nothing", () => {
    const good = fresh("good");
    for (const bad of ["", "relative/repo", "./repo", `${good}/../x`, `/a/../b`, `${good}/`, "a\0b", 5 as never]) {
      expect(() => trust.add([good, bad], "card")).toThrow();
    }
    expect(() => trust.add([good], "")).toThrow();
    expect(trust.has(good)).toBe(false);
    // The root itself is a valid absolute path.
    expect(trust.add(["/"], "card")).toEqual(["/"]);
  });

  test("has and missing never throw on a bad path: it is not trusted", () => {
    for (const bad of ["", "relative", "a\0b", 5 as never, null as never, "x".repeat(5000)]) {
      expect(trust.has(bad)).toBe(false);
    }
    const known = fresh("known-bad");
    trust.add([known], "card");
    expect(trust.missing(["", known, "relative", "", "relative"])).toEqual(["", "relative"]);
  });

  test("an unknown path is not trusted even when the driver answers 'no row' with undefined", () => {
    const fakeConn = { query: () => ({ get: () => undefined }) };
    const ctx = { conn: fakeConn, modules: {} } as never;
    expect(trustOps["trust.has"].run(ctx, "/repos/x")).toBe(false);
    expect(trustOps["trust.missing"].run(ctx, ["/repos/x"])).toEqual(["/repos/x"]);
  });

  test("missing returns the untrusted paths in the order given, each once", () => {
    const [known, x, y] = [fresh("known"), fresh("x"), fresh("y")];
    trust.add([known], "card");
    expect(trust.missing([y, known, x, y])).toEqual([y, x]);
    expect(trust.missing([])).toEqual([]);
  });

  test("an unknown path is never trusted", () => {
    expect(trust.has("/never/added")).toBe(false);
    expect(trust.list().some((r) => r.path === "/never/added")).toBe(false);
  });
});

describe("the async facade", () => {
  test("resolves to what the synchronous ops return", async () => {
    const [a, b] = [fresh("async-a"), fresh("async-b")];
    expect(await asyncDb.trust.has(a)).toBe(false);
    expect(await asyncDb.trust.add([a], "card")).toEqual([a]);
    expect(await asyncDb.trust.missing([a, b])).toEqual([b]);
    expect((await asyncDb.trust.list()).some((r) => r.path === a && r.source === "card")).toBe(true);
    expect(trust.has(a)).toBe(true);
    await expect(asyncDb.trust.add([""], "card")).rejects.toThrow();
  });
});
