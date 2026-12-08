// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type CoreCreds,
  CORE_CREDS_FILENAME,
  coreCredsPath,
  writeCoreCreds,
  readCoreCreds,
  removeCoreCreds,
  isPidAlive,
} from "./core-creds.ts";

let dir: string;

const sample = (): CoreCreds => ({
  port: 4317,
  token: "deadbeef".repeat(8),
  pid: process.pid,
  kind: "cli-daemon",
  version: "0.0.16",
  startedAt: 1733740000000,
});

if (!AGETOR_WINDOWS_SKIP) beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agetor-creds-"));
});
if (!AGETOR_WINDOWS_SKIP) afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("core-creds", () => {
  it.skipIf(AGETOR_WINDOWS_SKIP)("round-trips every field through write → read", () => {
    const creds = sample();
    writeCoreCreds(creds, dir);
    expect(readCoreCreds(dir)).toEqual(creds);
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("writes the file at mode 0600", () => {
    writeCoreCreds(sample(), dir);
    const mode = statSync(coreCredsPath(dir)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("places the file at <dataDir>/agetor-core.json", () => {
    expect(coreCredsPath(dir)).toBe(path.join(dir, CORE_CREDS_FILENAME));
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("returns null when the file is missing", () => {
    expect(readCoreCreds(dir)).toBeNull();
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("returns null for corrupt JSON", () => {
    writeFileSync(coreCredsPath(dir), "{ not json");
    expect(readCoreCreds(dir)).toBeNull();
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("returns null for a wrong-shaped object (missing token)", () => {
    writeFileSync(
      coreCredsPath(dir),
      JSON.stringify({ port: 4317, pid: 1, kind: "app", version: "x", startedAt: 1 }),
    );
    expect(readCoreCreds(dir)).toBeNull();
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("returns null for an unknown kind", () => {
    writeFileSync(
      coreCredsPath(dir),
      JSON.stringify({ ...sample(), kind: "rogue" }),
    );
    expect(readCoreCreds(dir)).toBeNull();
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("removeCoreCreds deletes the file and is idempotent", () => {
    writeCoreCreds(sample(), dir);
    expect(readCoreCreds(dir)).not.toBeNull();
    removeCoreCreds(dir);
    expect(readCoreCreds(dir)).toBeNull();
    expect(() => removeCoreCreds(dir)).not.toThrow();
  });

  it.skipIf(AGETOR_WINDOWS_SKIP)("isPidAlive is true for our own pid, false for a free high pid", () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(2_147_483_646)).toBe(false);
  });
});
