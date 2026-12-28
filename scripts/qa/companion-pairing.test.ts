// The pairing check itself (scripts/qa/companion-pairing.ts), with the fake key helper in place of the real one.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { preparePairingEnv, runPairingCheck, type PairingCheck } from "./companion-pairing.ts";

const SKIP = process.platform === "win32";
const envBefore = { AGETOR_DATA_DIR: process.env.AGETOR_DATA_DIR, AGETOR_API_PORT: process.env.AGETOR_API_PORT };
const dataDir = mkdtempSync(path.join(tmpdir(), "agt-companion-pairing-"));
if (!SKIP) await preparePairingEnv(process.env, dataDir);
const { FakeKeyHelper, fakeKeyHelperControl } = await import("../../src/bun/remote/key-helper-fake.ts");

afterEach(() => fakeKeyHelperControl.reset());
afterAll(async () => {
  if (SKIP) return;
  const { rmTestDataDir } = await import("../../src/bun/test-data-dir.ts");
  rmTestDataDir(dataDir);
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const failed = (checks: PairingCheck[]) => checks.filter((c) => !c.ok);

describe.skipIf(SKIP)("companion pairing check", () => {
  test("pairs, reads the board, and the revoke ends it", async () => {
    let asked = 0;
    const checks = await runPairingCheck({
      helper: new FakeKeyHelper(),
      onCode: (code) => {
        expect(code).toMatch(/^\d{6}$/);
        fakeKeyHelperControl.enterCode(code);
      },
      beforeRevoke: async () => void asked++,
    });
    expect(failed(checks)).toEqual([]);
    expect(checks.map((c) => c.name)).toEqual([
      "pair", "read the board", "connected until the revoke", "revoke ends the session", "a revoked phone can't come back", "the helper remembers the revoke",
    ]);
    expect(asked).toBe(1);
  }, 60_000);

  test("Touch ID refused: one failed check that says why, and no phone is added", async () => {
    const helper = new FakeKeyHelper();
    const checks = await runPairingCheck({
      helper,
      onCode: (code) => {
        fakeKeyHelperControl.deny();
        fakeKeyHelperControl.enterCode(code);
      },
      beforeRevoke: async () => {
        throw new Error("not reached");
      },
    });
    expect(checks).toEqual([{ name: "pair", ok: false, detail: "auth-failed" }]);
    const { remoteDevices } = await import("../../src/bun/db-async.ts");
    expect((await remoteDevices.list()).filter((d) => d.status !== "revoked")).toEqual([]);
  }, 60_000);
});
