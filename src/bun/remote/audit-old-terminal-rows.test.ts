// The phone terminal is gone (docs/plans/agent-host-claude-sdk.md, P16, T71), but the audit log is append-only and hash-chained: the rows an
// earlier version wrote when a phone attached to a task's terminal stay in it. They must still display in the log page and the chain over
// them must still verify, with new rows written after them. Real database, real chain.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "../test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agt-audit-old-terminal-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = mkdtempSync(path.join(tmpdir(), "agt-audit-old-terminal-home-"));
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(path.join(tmpdir(), "agt-audit-old-terminal-claude-"));
process.env.CODEX_HOME = mkdtempSync(path.join(tmpdir(), "agt-audit-old-terminal-codex-"));

let db: typeof import("../db.ts").db;
let asyncDb: typeof import("../db-async.ts");
let createAudit: typeof import("./audit.ts").createAudit;
let readLog: typeof import("./remote-status.ts").readLog;

const DEVICE = "ab".repeat(16);
const SESSION = "cd".repeat(32);
const T0 = 1_800_000_000_000;

beforeAll(async () => {
  ({ db } = await import("../db.ts"));
  asyncDb = await import("../db-async.ts");
  ({ createAudit } = await import("./audit.ts"));
  ({ readLog } = await import("./remote-status.ts"));
});
afterAll(() => {
  rmTestDataDir(DATA_DIR);
  restoreEnv();
});
afterEach(() => {
  db.run(`DROP TRIGGER IF EXISTS remote_audit_no_update`);
  db.run(`DROP TRIGGER IF EXISTS remote_audit_no_delete`);
  db.run(`DELETE FROM remote_audit`);
  db.run(`DELETE FROM sqlite_sequence WHERE name = 'remote_audit'`);
  db.run(`CREATE TRIGGER remote_audit_no_update BEFORE UPDATE ON remote_audit BEGIN SELECT RAISE(ABORT, 'remote_audit is append-only'); END`);
  db.run(`CREATE TRIGGER remote_audit_no_delete BEFORE DELETE ON remote_audit BEGIN SELECT RAISE(ABORT, 'remote_audit is append-only'); END`);
});

/** The rows the removed terminal.ts wrote (same fields as `git show HEAD:src/bun/remote/terminal.ts` lines 156 and 207). */
async function writeOldRows(): Promise<void> {
  await asyncDb.op("remote.auditAppend", [{ ts: T0, action: "session-open", deviceId: DEVICE, sessionHash: SESSION }]);
  await asyncDb.op("remote.auditAppend", [{ ts: T0 + 1, action: "terminal-attach", deviceId: DEVICE, sessionHash: SESSION, target: { taskId: "t1" } }]);
  await asyncDb.op("remote.auditAppend", [{ ts: T0 + 2, action: "terminal-detach", deviceId: DEVICE, target: { taskId: "t1" }, resultCode: "peer-left" }]);
  await asyncDb.op("remote.auditAppend", [{ ts: T0 + 3, action: "refusal", deviceId: DEVICE, resultCode: "signature", target: { taskId: "t1", op: "terminal-attach" } }]);
}

describe("old terminal-attach rows", () => {
  test("they display in the log page, with their target and result, and the chain over them verifies", async () => {
    await writeOldRows();
    const page = await readLog({ limit: 50 });
    expect(page.chain).toEqual({ ok: true, firstBadSeq: null });
    const byAction = Object.fromEntries(page.rows.map((r) => [r.action, r]));
    expect(byAction["terminal-attach"]).toMatchObject({ deviceId: DEVICE, sessionHash: SESSION, kind: "entry" });
    expect(JSON.parse(byAction["terminal-attach"]!.targetJson!)).toEqual({ taskId: "t1" });
    expect(byAction["terminal-detach"]).toMatchObject({ deviceId: DEVICE, resultCode: "peer-left" });
    expect(page.rows.map((r) => r.action).reverse()).toEqual(["session-open", "terminal-attach", "terminal-detach", "refusal"]);
  });

  test("new rows chain onto them and the whole chain still verifies; a changed old row is still caught", async () => {
    await writeOldRows();
    const audit = createAudit();
    await audit.event("session-open", { deviceId: DEVICE, sessionHash: SESSION });
    const attempt = await audit.attempt({ deviceId: DEVICE, sessionHash: SESSION, route: "GET /tasks" });
    await audit.result(attempt, "200", { deviceId: DEVICE });
    expect(await asyncDb.op("remote.auditVerify", [])).toEqual({ ok: true, firstBadSeq: null, rows: 7 });
    expect((await audit.page({ limit: 50 })).chain).toEqual({ ok: true, firstBadSeq: null });

    // The old row's content is covered by the hash: tampering with it (past the append-only triggers) breaks the chain at that row.
    db.run(`DROP TRIGGER remote_audit_no_update`);
    db.run(`UPDATE remote_audit SET target_json = '{"taskId":"other"}' WHERE action = 'terminal-attach'`);
    expect(await asyncDb.op("remote.auditVerify", [])).toMatchObject({ ok: false, firstBadSeq: 2 });
  });
});
