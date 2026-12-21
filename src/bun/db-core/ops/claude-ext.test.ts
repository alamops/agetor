/**
 * The Claude extensions ops (migrations 106 and 107, docs/plans/claude-mcp-plugins-parity.md
 * 3.16) through `db-async.ts`, in both database modes: on the in-process `db.ts`
 * singleton, and on a real worker thread with its own temp database, the way
 * production runs them.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rmTestDataDir, snapshotTestEnv } from "../../test-data-dir.ts";
import { createCoreWorker } from "../../worker-entry.ts";
import type { ClaudeMcpApproval } from "./claude-ext.ts";

// Top level, before any import that opens the database.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-ext-ops-"));
// `bun test` shares one process: every pin below is put back in `afterAll`.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_CORE_WORKER_ENTRY"]);
process.env.AGETOR_DATA_DIR ??= DATA_DIR;
process.env.AGETOR_CORE_WORKER_ENTRY = path.join(import.meta.dir, "../../core-worker.ts");

const syncDb = await import("../../db.ts");
const { createDbRpc, createDbAsync } = await import("../../db-async.ts");
const { claudeExtCensusKey, claudeExtOps } = await import("./claude-ext.ts");
const workerDir = mkdtempSync(path.join(tmpdir(), "agetor-claude-ext-worker-"));

afterAll(() => {
  rmTestDataDir(DATA_DIR);
  rmSync(workerDir, { recursive: true, force: true });
  restoreEnv();
});

const fresh = (name: string) => `${name}-${randomUUID()}`;

function approval(over: Partial<ClaudeMcpApproval> = {}): ClaudeMcpApproval {
  return {
    fileKey: fresh("/repos/a"),
    serverName: "docs",
    fingerprint: "fp-1",
    decision: "approved",
    source: "agetor",
    decidedAt: 1_000,
    ...over,
  };
}

test("an op that runs more than one statement is a transaction", () => {
  const tx = Object.fromEntries(Object.entries(claudeExtOps).map(([name, def]) => [name, def.tx]));
  expect(tx).toEqual({
    "claudeExt.approvalsFor": false,
    "claudeExt.setApproval": false,
    "claudeExt.adoptTerminalApproval": true,
    "claudeExt.seen": false,
    "claudeExt.markSeen": true,
    "claudeExt.forgetHarness": true,
  });
});

test("db.ts exposes the same methods synchronously", () => {
  const row = approval();
  syncDb.claudeExt.setApproval(row);
  expect(syncDb.claudeExt.approvalsFor([row.fileKey])).toEqual([row]);
});

// Windows runs its cross-platform core suites via `bun run test:win`; the worker
// half skips explicitly there, like queued-inputs-worker.test.ts.
for (const mode of ["inprocess", "worker"] as const) {
  describe.skipIf(mode === "worker" && process.platform === "win32")(`claudeExt ops, ${mode}`, () => {
    let rpc: ReturnType<typeof createDbRpc>;
    let db: ReturnType<typeof createDbAsync>;

    beforeAll(async () => {
      rpc = mode === "inprocess"
        ? createDbRpc({ mode })
        : createDbRpc({ mode, dbPath: path.join(workerDir, "agetor.sqlite"), workerFactory: (p) => createCoreWorker("db", { dbPath: p }) });
      await rpc.dbReady();
      db = createDbAsync(() => rpc);
    });
    afterAll(async () => {
      // Closing an in-process client would close the singleton every other file uses.
      if (mode === "worker") await rpc.closeDb({ timeoutMs: 1000 }).catch(() => {});
    });

    test("setApproval replaces every field of an earlier answer about the same definition", async () => {
      const first = approval({ source: "terminal" });
      await db.claudeExt.setApproval(first);
      expect(await db.claudeExt.approvalsFor([first.fileKey])).toEqual([first]);
      const second = approval({ fileKey: first.fileKey, decision: "rejected", source: "agetor", decidedAt: 2_000 });
      await db.claudeExt.setApproval(second);
      expect(await db.claudeExt.approvalsFor([first.fileKey])).toEqual([second]);
    });

    test("an answer about one definition leaves the answers about the server's other definitions", async () => {
      // Two worktrees of one repository share the key and may each run another definition.
      const v1 = approval({ fingerprint: "fp-1" });
      await db.claudeExt.setApproval(v1);
      const v2 = approval({ fileKey: v1.fileKey, fingerprint: "fp-2", decision: "rejected", decidedAt: 2_000 });
      await db.claudeExt.setApproval(v2);
      expect(await db.claudeExt.approvalsFor([v1.fileKey])).toEqual([v1, v2]);
      const v2Approved = { ...v2, decision: "approved", decidedAt: 3_000 } as const;
      await db.claudeExt.setApproval(v2Approved);
      expect(await db.claudeExt.approvalsFor([v1.fileKey])).toEqual([v1, v2Approved]);
    });

    test("approvalsFor returns only the asked files, by file, name and definition, for any number of keys", async () => {
      const [a, b, other] = [fresh("/repos/a"), fresh("/repos/b"), fresh("/repos/other")];
      const rows = [
        approval({ fileKey: a, serverName: "x" }), approval({ fileKey: a, serverName: "x", fingerprint: "fp-2" }),
        approval({ fileKey: a, serverName: "y" }), approval({ fileKey: b, serverName: "x" }),
      ];
      for (const row of [rows[3]!, rows[1]!, rows[2]!, approval({ fileKey: other }), rows[0]!]) await db.claudeExt.setApproval(row);
      expect(await db.claudeExt.approvalsFor([b, a, a])).toEqual(rows);
      // More keys than SQLite allows placeholders (32 766).
      const many = Array.from({ length: 40_000 }, (_, i) => `/none/${i}`);
      expect(await db.claudeExt.approvalsFor([...many, b])).toEqual([rows[3]!]);
      expect(await db.claudeExt.approvalsFor([])).toEqual([]);
      expect(await db.claudeExt.approvalsFor(["", "a\0b", fresh("/repos/none")])).toEqual([]);
    });

    test("keys and names are matched exactly, quotes and non-ASCII characters included", async () => {
      const row = approval({ fileKey: `${fresh("/repos/o'ddé \"日本\\")}\n%_`, serverName: `it's "x" \\ é` });
      await db.claudeExt.setApproval(row);
      expect(await db.claudeExt.approvalsFor([row.fileKey])).toEqual([row]);
      expect(await db.claudeExt.approvalsFor([row.fileKey.toUpperCase(), `${row.fileKey}/`])).toEqual([]);
    });

    test("adoptTerminalApproval inserts an approval only when the file and name have no answer at all", async () => {
      const row = { fileKey: fresh("/repos/adopt"), serverName: "docs", fingerprint: "fp-1", decidedAt: 5 };
      const stored = { ...row, decision: "approved", source: "terminal" } as const;
      expect(await db.claudeExt.adoptTerminalApproval(row)).toEqual([stored]);
      // The same name in another file, and another name in the same file, are separate.
      const sibling = { ...row, serverName: "other", fingerprint: "fp-9" };
      expect(await db.claudeExt.adoptTerminalApproval(sibling)).toMatchObject([{ serverName: "other", fingerprint: "fp-9" }]);
      // Claude's record names no definition, so once any answer exists for the name it adds nothing.
      expect(await db.claudeExt.adoptTerminalApproval({ ...row, fingerprint: "fp-2", decidedAt: 6 })).toEqual([stored]);
      expect(await db.claudeExt.approvalsFor([row.fileKey])).toEqual([stored, { ...sibling, decision: "approved", source: "terminal" }]);
    });

    test("adoptTerminalApproval never overturns a rejection, of this definition or another, and returns every answer", async () => {
      const rejected = approval({ decision: "rejected" });
      await db.claudeExt.setApproval(rejected);
      const { fileKey, serverName, fingerprint } = rejected;
      expect(await db.claudeExt.adoptTerminalApproval({ fileKey, serverName, fingerprint, decidedAt: 9_999 })).toEqual([rejected]);
      expect(await db.claudeExt.adoptTerminalApproval({ fileKey, serverName, fingerprint: "fp-other", decidedAt: 9_999 })).toEqual([rejected]);
      expect(await db.claudeExt.approvalsFor([fileKey])).toEqual([rejected]);
      const approvedV2 = approval({ fileKey, fingerprint: "fp-2" });
      await db.claudeExt.setApproval(approvedV2);
      expect(await db.claudeExt.adoptTerminalApproval({ fileKey, serverName, fingerprint: "fp-3", decidedAt: 1 })).toEqual([rejected, approvedV2]);
    });

    test("two concurrent adoptions leave one row, and both callers get it", async () => {
      const row = { fileKey: fresh("/repos/race"), serverName: "docs", decidedAt: 1 };
      const [a, b] = await Promise.all([
        db.claudeExt.adoptTerminalApproval({ ...row, fingerprint: "fp-a" }),
        db.claudeExt.adoptTerminalApproval({ ...row, fingerprint: "fp-b" }),
      ]);
      expect(a).toEqual(b);
      expect(a).toHaveLength(1);
      expect(await db.claudeExt.approvalsFor([row.fileKey])).toEqual(a);
    });

    test("an approval with a bad field is refused and writes nothing", async () => {
      const good = approval();
      const bad: Partial<Record<keyof ClaudeMcpApproval, unknown>>[] = [
        { fileKey: "" }, { serverName: "" }, { serverName: "a\0b" }, { serverName: "x".repeat(4097) }, { fingerprint: "" },
        { decision: "maybe" }, { source: "api" }, { decidedAt: 1.5 }, { decidedAt: -1 },
      ];
      for (const over of bad) await expect(db.claudeExt.setApproval({ ...good, ...over } as ClaudeMcpApproval)).rejects.toThrow();
      await expect(db.claudeExt.adoptTerminalApproval({ ...good, fingerprint: "" })).rejects.toThrow();
      expect(await db.claudeExt.approvalsFor([good.fileKey])).toEqual([]);
      await db.claudeExt.setApproval(good);
      expect(await db.claudeExt.approvalsFor([good.fileKey])).toEqual([good]);
    });

    test("markSeen records each name once per scope, and an empty scope is its own scope", async () => {
      const h = fresh("claude");
      await db.claudeExt.markSeen(h, "/repos/a", ["docs", "db", "docs"], 100);
      await db.claudeExt.markSeen(h, "", ["docs"], 200);
      await db.claudeExt.markSeen(h, "/repos/b", [], 300);
      const outside = { scopeKey: "", serverName: "docs", lastConnectedAt: 200 };
      const inRepo = [{ scopeKey: "/repos/a", serverName: "db", lastConnectedAt: 100 }, { scopeKey: "/repos/a", serverName: "docs", lastConnectedAt: 100 }];
      expect(await db.claudeExt.seen(h)).toEqual([outside, ...inRepo]);
      expect(await db.claudeExt.seen(h, "")).toEqual([outside]);
      expect(await db.claudeExt.seen(h, "/repos/a")).toEqual(inRepo);
      expect(await db.claudeExt.seen(h, "/repos/b")).toEqual([]);
      expect(await db.claudeExt.seen(fresh("claude"))).toEqual([]);
    });

    test("markSeen moves a time forward and never back", async () => {
      const h = fresh("claude");
      for (const [at, expected] of [[100, 100], [300, 300], [200, 300]] as const) {
        await db.claudeExt.markSeen(h, "", ["docs"], at);
        expect((await db.claudeExt.seen(h)).map((r) => r.lastConnectedAt)).toEqual([expected]);
      }
    });

    test("markSeen leaves out a name it cannot store and keeps the others; a bad account, scope or time is refused", async () => {
      const h = fresh("claude");
      await db.claudeExt.markSeen(h, "", ["", "docs", "a\0b", "x".repeat(4097)], 1);
      expect((await db.claudeExt.seen(h)).map((r) => r.serverName)).toEqual(["docs"]);
      await expect(db.claudeExt.markSeen("", "", ["docs"], 1)).rejects.toThrow();
      await expect(db.claudeExt.markSeen(h, "a\0b", ["late"], 1)).rejects.toThrow();
      await expect(db.claudeExt.markSeen(h, "", ["late"], Number.NaN)).rejects.toThrow();
      expect((await db.claudeExt.seen(h)).map((r) => r.serverName)).toEqual(["docs"]);
    });

    test("forgetHarness drops that account's seen servers and census, and nothing else", async () => {
      const [gone, kept] = [fresh("claude"), fresh("claude")];
      const row = approval();
      await db.claudeExt.setApproval(row);
      for (const h of [gone, kept]) {
        await db.claudeExt.markSeen(h, "", ["docs"], 1);
        await db.claudeExt.markSeen(h, "/repos/a", ["docs"], 1);
        await db.preferences.set(claudeExtCensusKey(h), "{}");
      }
      expect(await db.claudeExt.forgetHarness(gone)).toBe(2);
      expect(await db.claudeExt.seen(gone)).toEqual([]);
      expect(await db.preferences.get(claudeExtCensusKey(gone))).toBeNull();
      expect(await db.claudeExt.seen(kept)).toHaveLength(2);
      expect(await db.preferences.get(claudeExtCensusKey(kept))).toBe("{}");
      expect(await db.claudeExt.approvalsFor([row.fileKey])).toEqual([row]);
      expect(await db.claudeExt.forgetHarness(gone)).toBe(0);
    });
  });
}
