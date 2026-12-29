import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromHex } from "@agetor/remote-protocol/bytes";
import { readRemoteConfig } from "@agetor/remote-protocol/remote-config";
import { newKey, sign } from "./companion-address.ts";

const dir = mkdtempSync(join(tmpdir(), "agt-address-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const T0 = Date.UTC(2027, 0, 10);
const DAY = 24 * 3600_000;
const [ONE, TWO, THREE] = ["wss://one.example.test", "wss://two.example.test", "wss://three.example.test"] as const;
const PUSH = "https://push.example.test";

const keyFile = join(dir, "current.p8");
const publicKey = newKey(keyFile);
const backupFile = join(dir, "backup.p8");
const files = {
  production: { name: "agetor-remote.json", publicKeys: [publicKey, newKey(backupFile)] },
  staging: { name: "agetor-remote-staging.json", publicKeys: [] },
};

test("a new key is for its owner only, and never replaces one", () => {
  expect(publicKey).toMatch(/^04[0-9a-f]{128}$/);
  if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  expect(() => newKey(keyFile)).toThrow();
});

test("each signature goes on from the file that is there, and keeps an old relay for a week", () => {
  const file = join(dir, "agetor-remote.json");
  expect(sign(keyFile, file, ONE, PUSH, files, T0)).toMatchObject({ version: 1, relayUrl: ONE, previous: [] });
  expect(sign(keyFile, file, TWO, PUSH, files, T0)).toMatchObject({ version: 2, relayUrl: TWO, previous: [{ relayUrl: ONE, until: T0 + 7 * DAY }] });
  // Another move two days later, with the backup key.
  expect(sign(backupFile, file, THREE, PUSH, files, T0 + 2 * DAY).previous).toEqual([{ relayUrl: TWO, until: T0 + 9 * DAY }, { relayUrl: ONE, until: T0 + 7 * DAY }]);
  // Back to one that was left, after the other's time.
  expect(sign(keyFile, file, TWO, PUSH, files, T0 + 8 * DAY)).toMatchObject({ version: 4, relayUrl: TWO, previous: [{ relayUrl: THREE, until: T0 + 15 * DAY }] });
  expect(readRemoteConfig(readFileSync(file), { publicKeys: [fromHex(publicKey)] }).version).toBe(4);
});

test("a key or an address that no build accepts signs nothing", () => {
  const stranger = join(dir, "stranger.p8");
  newKey(stranger);
  const file = join(dir, "agetor-remote.json");
  const before = readFileSync(file, "utf8");
  expect(() => sign(stranger, file, ONE, PUSH, files, T0)).toThrow("no build accepts this key");
  expect(() => sign(keyFile, join(dir, "agetor-remote-staging.json"), ONE, PUSH, files, T0)).toThrow("no build accepts this key");
  expect(() => sign(keyFile, join(dir, "other.json"), ONE, PUSH, files, T0)).toThrow("the file must be named");
  expect(() => sign(keyFile, file, "ws://127.0.0.1:1", PUSH, files, T0)).toThrow();
  expect(() => sign(keyFile, file, `${ONE}/`, PUSH, files, T0)).toThrow();
  expect(readFileSync(file, "utf8")).toBe(before);
});
