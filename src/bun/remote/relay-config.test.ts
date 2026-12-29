import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createPublicKey } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { toHex } from "@agetor/remote-protocol/bytes";
import { generateP256 } from "@agetor/remote-protocol/es256";
import { signRemoteConfig, type RemoteConfig } from "@agetor/remote-protocol/remote-config";
import { ADDRESS_FILES } from "./address-keys.ts";

// The module names a file in the data folder: pin a throwaway one before it loads.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agt-relay-config-"));
const { FRESH_MS, RETRY_MS, UNREACHED_MS, createRemoteAddresses, remoteAddresses } = await import("./relay-config.ts");

const seam = { NODE_ENV: "test" };
const NEVER = { unreachedSince: null };

test("the built-in keys are real ones, and the iPhone app has the same", () => {
  const { production, staging } = ADDRESS_FILES;
  expect([production.publicKeys.length, staging.publicKeys.length, new Set([...production.publicKeys, ...staging.publicKeys]).size]).toEqual([2, 1, 3]);
  for (const hex of [...production.publicKeys, ...staging.publicKeys]) {
    const [x, y] = [hex.slice(2, 66), hex.slice(66)].map((h) => Buffer.from(h, "hex").toString("base64url"));
    expect(hex).toMatch(/^04[0-9a-f]{128}$/);
    expect(() => createPublicKey({ key: { kty: "EC", crv: "P-256", x, y }, format: "jwk" })).not.toThrow();
  }
  const swift = readFileSync(path.join(import.meta.dir, "../../../apps/ios/App/Services.swift"), "utf8").split("enum AddressKeys")[1]!;
  const [forTests, forReleases] = swift.split("#else").map((part) => [...part.matchAll(/[0-9a-f]{130}/g)].map(String));
  expect(swift).toContain("#if STAGING || DEBUG");
  expect(forTests).toEqual([...staging.publicKeys]);
  expect(forReleases).toEqual([...production.publicKeys]);
});

describe("the addresses of a test", () => {
  test("may be a loopback relay or a wss:// one, and need the seam", () => {
    const relays = (url: string, env: Record<string, string> = seam) => remoteAddresses({ ...env, AGETOR_REMOTE_RELAY_URL: url }).relays();
    for (const ok of ["ws://127.0.0.1:8787", "ws://localhost:1", "wss://relay.example.test/v1"]) expect(relays(ok)).toEqual([ok]);
    expect(relays("ws://127.0.0.1:2", { AGETOR_E2E_HARNESS_SEAMS: "1" })).toEqual(["ws://127.0.0.1:2"]);
    for (const bad of ["ws://evil.example.test", "http://127.0.0.1:1", "ftp://x", "127.0.0.1:1", "ws://127.0.0.1.evil.test"]) expect(relays(bad)).toEqual([]);
    expect(relays("ws://127.0.0.1:8787", {})).toEqual([]);
    expect(relays("wss://x.example.test", { NODE_ENV: "production" })).toEqual([]);
  });

  test("the push gateway may be loopback http or https", () => {
    const push = (url: string, env: Record<string, string> = seam) => remoteAddresses({ ...env, AGETOR_REMOTE_PUSH_URL: url }).pushUrl();
    expect(push("http://127.0.0.1:9")).toBe("http://127.0.0.1:9");
    expect(push("https://push.example.test")).toBe("https://push.example.test");
    expect(push("http://evil.example.test")).toBeNull();
    expect(push("http://127.0.0.1:9", {})).toBeNull();
  });

  test("without them a test has no relay, and asks no website, whatever keys are built in", async () => {
    const asked = spyOn(globalThis, "fetch").mockImplementation((() => Promise.reject(new Error("offline"))) as unknown as typeof fetch);
    const staging = ADDRESS_FILES.staging;
    ADDRESS_FILES.staging = { ...staging, publicKeys: [toHex(generateP256().publicKey)] };
    try {
      remoteAddresses({}).relays(); // as a core without the seams would, in this same process
      const none = remoteAddresses(seam);
      expect([none.relayUrl(), none.pushUrl(), await none.refresh({ unreachedSince: null, force: true })]).toEqual([null, null, null]);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      ADDRESS_FILES.staging = staging;
      asked.mockRestore();
    }
  });
});

describe("the signed address file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agt-addresses-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const key = generateP256();
  const backup = generateP256();
  const T0 = Date.UTC(2027, 0, 10);

  const config = (version: number, relay = "one", previous: RemoteConfig["previous"] = []): RemoteConfig => ({
    kind: "agetor-remote-config", v: 1, version, issuedAt: T0, relayUrl: `wss://${relay}.example.test`, pushUrl: "https://push.example.test", previous,
  });
  const signed = (c: RemoteConfig, secret = key.secretKey) => new Response(Buffer.from(signRemoteConfig(c, secret)));

  let n = 0;
  function site(copyPath = path.join(dir, `${n++}.json`)) {
    const s = {
      copyPath, clock: T0, asked: [] as RequestInit[], logs: [] as string[],
      answer: (): Response | Promise<Response> => signed(config(1)),
      reader: () =>
        createRemoteAddresses({
          copyPath, url: "https://www.example.test/file.json", publicKeys: [key, backup].map((k) => toHex(k.publicKey)), now: () => s.clock,
          log: (m) => void s.logs.push(m), fetch: async (_url, init) => (s.asked.push(init), await s.answer()),
        }),
    };
    return s;
  }

  test("is read, kept in a file of the user's own, and read back without the website", async () => {
    const s = site();
    const first = s.reader();
    expect(first.relayUrl()).toBeNull();
    expect(await first.refresh(NEVER)).toBeNull(); // the first address is no move
    expect([first.relayUrl(), first.pushUrl()]).toEqual(["wss://one.example.test", "https://push.example.test"]);
    const again = s.reader();
    expect(again.relays()).toEqual(["wss://one.example.test"]);
    await again.refresh(NEVER);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toMatchObject({ redirect: "manual" });
  });

  test("may be signed with the backup key, and with no other", async () => {
    const s = site();
    s.answer = () => signed(config(1), backup.secretKey);
    const a = s.reader();
    await a.refresh(NEVER);
    expect(a.relayUrl()).toBe("wss://one.example.test");
    const t = site();
    t.answer = () => signed(config(1), generateP256().secretKey);
    const b = t.reader();
    await b.refresh(NEVER);
    expect(b.relayUrl()).toBeNull();
    expect(existsSync(t.copyPath)).toBe(false);
    expect(t.logs).toHaveLength(1);
  });

  test("is asked for again after a day, or when the relay is out of reach for two minutes, at most every ten minutes", async () => {
    const s = site();
    const a = s.reader();
    const asked = async (why: Parameters<typeof a.refresh>[0]) => {
      const before = s.asked.length;
      await a.refresh(why);
      return s.asked.length > before;
    };
    expect(await asked(NEVER)).toBe(true);
    s.clock += RETRY_MS;
    expect(await asked({ unreachedSince: s.clock - UNREACHED_MS + 1 })).toBe(false);
    expect(await asked({ unreachedSince: s.clock - UNREACHED_MS })).toBe(true);
    s.clock += RETRY_MS - 1;
    expect(await asked({ unreachedSince: 0 })).toBe(false);
    s.clock += 1;
    expect(await asked({ unreachedSince: 0 })).toBe(true);
    s.clock += FRESH_MS - 1;
    expect(await asked(NEVER)).toBe(false);
    s.clock += 1;
    expect(await asked(NEVER)).toBe(true); // the same file again counts as an answer: its day starts anew
    s.clock += FRESH_MS - 1;
    expect(await asked(NEVER)).toBe(false);
    s.clock = T0 - FRESH_MS; // the clock was set back
    expect(await asked(NEVER)).toBe(true);
  });

  test("a newer one moves the relay, and the old one counts until its date", async () => {
    const s = site();
    const a = s.reader();
    await a.refresh(NEVER);
    s.clock += FRESH_MS;
    s.answer = () => signed(config(2, "two", [{ relayUrl: "wss://one.example.test", until: s.clock + 1000 }]));
    // Whoever joins a request that is under way hears of no move, or it would be told twice.
    expect(await Promise.all([a.refresh(NEVER), a.refresh(NEVER)])).toEqual([{ from: "wss://one.example.test", to: "wss://two.example.test" }, null]);
    expect(a.relays()).toEqual(["wss://two.example.test", "wss://one.example.test"]);
    s.clock += 1000;
    expect(a.relays()).toEqual(["wss://two.example.test"]);
  });

  test("an older one, a redirect, a failure or a huge answer changes nothing", async () => {
    const s = site();
    s.answer = () => signed(config(5, "five"));
    const a = s.reader();
    await a.refresh(NEVER);
    const answers: Array<() => Response | Promise<Response>> = [
      () => signed(config(4, "four")),
      () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example.test/" } }),
      () => new Response("no", { status: 500 }),
      () => Promise.reject(new Error("offline")),
      () => new Response("{}"),
      () => new Response(null),
      () => new Response(" ".repeat(9000)),
    ];
    for (const answer of answers) {
      s.clock += FRESH_MS;
      s.answer = answer;
      expect(await a.refresh(NEVER)).toBeNull();
      expect(a.relayUrl()).toBe("wss://five.example.test");
    }
    expect(s.asked).toHaveLength(answers.length + 1);
    expect(s.logs).toHaveLength(answers.length);
  });

  test("a kept file that somebody changed is not used", async () => {
    const s = site();
    await s.reader().refresh(NEVER);
    writeFileSync(s.copyPath, readFileSync(s.copyPath, "utf8").replace("one.example", "evil.example"));
    expect(s.reader().relayUrl()).toBeNull();
  });

  test("somebody who waits for an address gets an answer now, and two of them share one", async () => {
    const s = site();
    s.answer = () => Promise.reject(new Error("offline"));
    const a = s.reader();
    await a.refresh(NEVER);
    s.answer = () => signed(config(1));
    await Promise.all([a.refresh({ ...NEVER, force: true }), a.refresh({ ...NEVER, force: true })]);
    expect(s.asked).toHaveLength(2);
    expect(a.relayUrl()).toBe("wss://one.example.test");
  });
});
