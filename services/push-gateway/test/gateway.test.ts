/** The gateway as it runs on Cloudflare, with a stand-in for Apple. The contract is docs/specs/push-gateway-contract.md. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromBase64Url, fromHex, fromUtf8, randomBytes, toBase64, toBase64Url, toHex, utf8 } from "../../../packages/remote-protocol/src/bytes.ts";
import { newStamp, pushRequest, replaceTokenRequest, unregisterRequest, type PushBody, type PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { SEALED_PUSH_BYTES } from "../../../packages/remote-protocol/src/push-payload.ts";
import { KEY_IDS, newTokenKey, startGateway, TEAM_ID, TOPIC, type LocalGateway, type Settings } from "./start.ts";

const MINUTE = 60_000;
const today = () => Math.floor(Date.now() / (24 * 60 * MINUTE));

interface Phone {
  token: PushTokenFields;
  ref: string;
  key: Uint8Array;
}

const newToken = (): PushTokenFields => ({ platform: "ios", environment: "production", token: toHex(randomBytes(32)) });
const askToRegister = (g: LocalGateway, body: unknown) => fetch(`${g.url}/v1/register`, { method: "POST", body: JSON.stringify(body) });

async function register(g: LocalGateway, token = newToken()): Promise<Phone> {
  const res = await askToRegister(g, token);
  expect(res.status).toBe(201);
  const { push_ref, send_key } = (await res.json()) as { push_ref: string; send_key: string };
  return { token, ref: push_ref, key: fromHex(send_key) };
}

const aPush = (p: Phone, over: Partial<PushBody> = {}) => ({
  push_ref: p.ref,
  kind: "needs-you" as const,
  collapse: toBase64Url(randomBytes(32)),
  sealed: toBase64(randomBytes(SEALED_PUSH_BYTES)),
  ...over,
});
const push = (g: LocalGateway, p: Phone, over?: Partial<PushBody>, stamp = newStamp()) => fetch(...pushRequest(g.url, p.key, aPush(p, over), stamp));
const replaceToken = (g: LocalGateway, p: Phone, token: PushTokenFields) => fetch(...replaceTokenRequest(g.url, p.key, p.ref, token));
const unregister = (g: LocalGateway, p: Phone) => fetch(...unregisterRequest(g.url, p.key, p.ref));
const refs = async (g: LocalGateway) => (await g.sql<{ push_ref: string }>("SELECT push_ref FROM registrations")).map((r) => r.push_ref);
const answer = async (res: Response) => [res.status, res.status < 400 ? null : ((await res.json()) as { code: string }).code];

describe("with the usual settings", () => {
  let g: LocalGateway;
  beforeAll(async () => {
    g = await startGateway();
  }, 30_000);
  afterAll(() => g.stop());
  beforeEach(() => {
    g.pushes.length = 0;
    g.answers.length = 0;
  });

  test("a push reaches Apple with a fixed text, the sealed part untouched and a token Apple can check", async () => {
    const phone = await register(g);
    const sent = aPush(phone);
    const before = Math.floor(Date.now() / 1000);
    expect((await fetch(...pushRequest(g.url, phone.key, sent))).status).toBe(202);
    const [got] = g.pushes;
    expect(got).toMatchObject({ host: "api.push.apple.com", path: `/3/device/${phone.token.token}` });
    expect(got!.body).toEqual({
      aps: { alert: { title: "A task needs you" }, "mutable-content": 1, "interruption-level": "time-sensitive", "thread-id": sent.collapse, sound: "default" },
      sealed: sent.sealed,
    });
    expect(got!.headers).toMatchObject({ "apns-topic": TOPIC, "apns-push-type": "alert", "apns-priority": "10", "apns-collapse-id": sent.collapse });
    const expires = Number(got!.headers["apns-expiration"]) - before;
    expect(expires).toBeGreaterThanOrEqual(3600);
    expect(expires).toBeLessThan(3610);

    const [header, claims, signature] = got!.headers.authorization!.replace(/^bearer /, "").split(".") as [string, string, string];
    expect(JSON.parse(fromUtf8(fromBase64Url(header)))).toEqual({ alg: "ES256", kid: KEY_IDS.production });
    const { iss, iat } = JSON.parse(fromUtf8(fromBase64Url(claims))) as { iss: string; iat: number };
    expect(iss).toBe(TEAM_ID);
    expect(before - iat).toBeLessThan(41 * 60);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, g.applePublicKeys.production, new Uint8Array(fromBase64Url(signature)), new Uint8Array(utf8(`${header}.${claims}`)))).toBe(true);
  });

  test("a development token goes to Apple's sandbox, signed with that key", async () => {
    const phone = await register(g, { ...newToken(), environment: "development" });
    expect((await push(g, phone)).status).toBe(202);
    expect(g.pushes[0]!.host).toBe("api.sandbox.push.apple.com");
    const header = g.pushes[0]!.headers.authorization!.replace(/^bearer /, "").split(".")[0]!;
    expect(JSON.parse(fromUtf8(fromBase64Url(header)))).toEqual({ alg: "ES256", kid: KEY_IDS.development });
  });

  test("each kind has its own text and urgency", async () => {
    const phone = await register(g);
    for (const kind of ["finished", "alert"] as const) expect((await push(g, phone, { kind })).status).toBe(202);
    expect(g.pushes.map((p) => [p.body.aps.alert.title, p.body.aps["interruption-level"], p.headers["apns-priority"], p.body.aps.sound])).toEqual([
      ["A task finished", "active", "5", undefined],
      ["Your paired devices changed", "active", "10", "default"],
    ]);
  });

  test("a registration body with any other field, type or value is refused", async () => {
    const { token, ...rest } = newToken();
    for (const body of [
      null,
      [],
      "text",
      {},
      rest,
      { ...rest, token, title: "Hello" },
      { ...rest, token: token.toUpperCase().replace(/^../, "AB") },
      { ...rest, token: "ab".repeat(15) },
      { ...rest, token: `${token}/../x` },
      { ...rest, token: 5 },
      { ...rest, token, platform: "android" },
      { ...rest, token, environment: "sandbox" },
    ]) {
      expect([body, ...(await answer(await askToRegister(g, body)))]).toEqual([body, 400, "malformed"]);
    }
    for (const raw of ["", "{", `{"platform":"ios","platform":"ios","environment":"production","token":"${token}"}`, JSON.stringify({ ...rest, token }) + " ".repeat(5000)]) {
      expect((await fetch(`${g.url}/v1/register`, { method: "POST", body: raw })).status).toBe(400);
    }
  });

  test("a push with free text, another size, an unknown kind or a bad field is refused, though it is signed", async () => {
    const phone = await register(g);
    const refused: Array<Record<string, unknown>> = [
      { title: "You won a prize" },
      { kind: "marketing" },
      { kind: "constructor" },
      { collapse: "short" },
      { collapse: "a b".repeat(8) },
      { collapse: "a".repeat(65) },
      { sealed: toBase64(randomBytes(SEALED_PUSH_BYTES - 1)) },
      { sealed: toBase64(randomBytes(SEALED_PUSH_BYTES + 1)) },
      { sealed: toBase64(randomBytes(SEALED_PUSH_BYTES)).replace("==", "") },
      { sealed: "!".repeat(1432) },
      { push_ref: phone.ref.toUpperCase() + "0" },
    ];
    for (const over of refused) expect([over, ...(await answer(await push(g, phone, over)))]).toEqual([over, 400, "malformed"]);
    for (const stamp of [{ ts: 1.5, nonce: "ab".repeat(16) }, { ts: Date.now(), nonce: "ab" }, { ts: "now", nonce: "ab".repeat(16) }]) {
      expect((await push(g, phone, {}, stamp as ReturnType<typeof newStamp>)).status).toBe(400);
    }
    expect(g.pushes).toHaveLength(0);
  });

  test("a request with the wrong key, no proof, or a body changed on the way is refused", async () => {
    const phone = await register(g);
    const other = await register(g);
    expect(await answer(await push(g, { ...phone, key: other.key }))).toEqual([401, "bad-proof"]);
    expect(await answer(await unregister(g, { ...phone, key: other.key }))).toEqual([401, "bad-proof"]);
    expect(await answer(await replaceToken(g, { ...phone, key: other.key }, newToken()))).toEqual([401, "bad-proof"]);
    const [url, request] = pushRequest(g.url, phone.key, aPush(phone));
    expect(await answer(await fetch(url, { ...request, body: request.body.replace("needs-you", "finished") }))).toEqual([401, "bad-proof"]);
    expect(await answer(await fetch(url, { method: "POST", body: request.body }))).toEqual([401, "bad-proof"]);
    expect(await answer(await fetch(url, { ...request, headers: { "x-agetor-mac": "zz".repeat(32) } }))).toEqual([401, "bad-proof"]);
    expect(g.pushes).toHaveLength(0);
    expect((await fetch(url, request)).status).toBe(202); // none of that used up its nonce
  });

  test("a request works once, and only within five minutes of its time", async () => {
    const phone = await register(g);
    const once = pushRequest(g.url, phone.key, aPush(phone));
    expect((await fetch(...once)).status).toBe(202);
    expect(await answer(await fetch(...once))).toEqual([401, "bad-proof"]);
    for (const off of [-6 * MINUTE, 6 * MINUTE]) expect(await answer(await push(g, phone, {}, newStamp(Date.now() + off)))).toEqual([401, "bad-proof"]);
    for (const off of [-4 * MINUTE, 4 * MINUTE]) expect((await push(g, phone, {}, newStamp(Date.now() + off))).status).toBe(202);
  });

  test("of the same request sent ten times at once, one works", async () => {
    const phone = await register(g);
    const [url, request] = pushRequest(g.url, phone.key, aPush(phone));
    const answers = await Promise.all(Array.from({ length: 10 }, () => fetch(url, request).then((r) => r.status)));
    expect(answers.sort()).toEqual([202, ...Array<number>(9).fill(401)]);
    expect(g.pushes).toHaveLength(1);
  });

  test("a new token takes the place of the old one, with the same reference and key", async () => {
    const phone = await register(g);
    const token: PushTokenFields = { ...newToken(), environment: "development" };
    expect((await replaceToken(g, phone, token)).status).toBe(204);
    expect((await push(g, phone)).status).toBe(202);
    expect(g.pushes[0]).toMatchObject({ host: "api.sandbox.push.apple.com", path: `/3/device/${token.token}` });
  });

  test("a deleted registration is gone, for its owner too, and the others stay", async () => {
    const [phone, other] = [await register(g), await register(g)];
    expect((await unregister(g, phone)).status).toBe(204);
    for (const again of [await push(g, phone), await unregister(g, phone), await replaceToken(g, phone, newToken())]) expect(await answer(again)).toEqual([410, "gone"]);
    expect((await push(g, other)).status).toBe(202);
  });

  test("the reference in the address and in the body must be the same", async () => {
    const [phone, other] = [await register(g), await register(g)];
    const [url, request] = unregisterRequest(g.url, phone.key, phone.ref);
    expect((await fetch(url.replace(phone.ref, other.ref), request)).status).toBe(400);
    expect(await refs(g)).toContain(other.ref);
  });

  test("a token that Apple calls dead is deleted, and the Mac is told", async () => {
    for (const dead of [{ status: 410, reason: "Unregistered" }, { status: 410, reason: "ExpiredToken" }, { status: 400, reason: "BadDeviceToken" }]) {
      const phone = await register(g);
      g.answers.push(dead);
      expect(await answer(await push(g, phone))).toEqual([410, "gone"]);
      expect(await refs(g)).not.toContain(phone.ref);
    }
  });

  test("a phone that replaced its token while Apple refused the old one keeps its registration", async () => {
    const phone = await register(g);
    g.answers.push({ status: 410, reason: "Unregistered", before: () => replaceToken(g, phone, newToken()) });
    expect(await answer(await push(g, phone))).toEqual([502, "not-delivered"]);
    expect((await push(g, phone)).status).toBe(202);
  });

  test("any other refusal drops the push and keeps the registration", async () => {
    const phone = await register(g);
    for (const refusal of [
      { status: 400, reason: "DeviceTokenNotForTopic" },
      { status: 403, reason: "InvalidProviderToken" },
      { status: 429, reason: "TooManyRequests" },
    ]) {
      g.answers.push(refusal);
      expect(await answer(await push(g, phone))).toEqual([502, "not-delivered"]);
    }
    expect(g.pushes).toHaveLength(3);
    expect((await push(g, phone)).status).toBe(202);
  });

  test("a push is tried once more when Apple has a problem, and then dropped", async () => {
    const phone = await register(g);
    g.answers.push({ status: 503, reason: "Shutdown" });
    expect((await push(g, phone)).status).toBe(202);
    expect(g.pushes).toHaveLength(2);
    g.answers.push({ status: 500 }, { status: 503 });
    expect(await answer(await push(g, phone))).toEqual([502, "not-delivered"]);
    expect(g.pushes).toHaveLength(4);
  });

  test("the check for a deployed gateway passes when Apple refuses its made-up tokens, and fails when Apple gives another answer", async () => {
    const smoke = () => Bun.spawn(["bun", join(import.meta.dir, "../scripts/smoke.ts"), g.url], { stdout: "ignore", stderr: "ignore" }).exited;
    const refusal = { status: 400, reason: "BadDeviceToken" };
    g.answers.push(refusal, refusal);
    expect(await smoke()).toBe(0);
    expect(g.pushes.map((p) => p.host)).toEqual(["api.sandbox.push.apple.com", "api.push.apple.com"]);
    g.answers.push(refusal, { status: 403, reason: "InvalidProviderToken" });
    expect(await smoke()).not.toBe(0);
  });

  test("nothing else is served", async () => {
    expect(await (await fetch(g.url)).text()).toBe("Agetor push gateway");
    for (const [method, path] of [["GET", "/v1/push"], ["GET", "/v1/register"], ["GET", `/v1/register/${"0".repeat(32)}`], ["DELETE", "/v1/register/abc"], ["POST", "/v2/push"], ["GET", "/favicon.ico"]] as const) {
      const res = await fetch(g.url + path, { method });
      expect([method, path, res.status, await res.text()]).toEqual([method, path, 404, ""]);
    }
  });

  test("the schedule deletes old nonces and registrations unused for 90 days, and nothing else", async () => {
    const [old, recent] = [await register(g), await register(g)];
    await push(g, recent);
    await g.sql("UPDATE registrations SET used_on = ? WHERE push_ref = ?", today() - 91, old.ref);
    await g.sql("UPDATE registrations SET used_on = ? WHERE push_ref = ?", today() - 90, recent.ref);
    await g.sql("INSERT INTO nonces VALUES ('x', 'old', ?)", Date.now() - 1);
    await g.runSchedule();
    expect(await refs(g)).toContain(recent.ref);
    expect(await refs(g)).not.toContain(old.ref);
    const nonces = await g.sql<{ push_ref: string }>("SELECT push_ref FROM nonces");
    expect(nonces.map((n) => n.push_ref)).toContain(recent.ref);
    expect(nonces.map((n) => n.push_ref)).not.toContain("x");
  });

  test("a push or a new token counts as use", async () => {
    const [pushed, replaced] = [await register(g), await register(g)];
    await g.sql("UPDATE registrations SET used_on = 1");
    await push(g, pushed);
    await replaceToken(g, replaced, newToken());
    expect(await g.sql("SELECT count(*) AS n FROM registrations WHERE used_on = ?", today())).toEqual([{ n: 2 }]);
  });
});

describe("with other settings", () => {
  const running: LocalGateway[] = [];
  const dirs: string[] = [];
  const start = async (settings?: Settings) => {
    const g = await startGateway(settings);
    running.push(g);
    return g;
  };
  afterEach(async () => {
    await Promise.all(running.splice(0).map((g) => g.stop()));
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const dataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "agetor-push-data-"));
    dirs.push(dir);
    return dir;
  };

  /** The counts start anew with each minute and hour of the clock. */
  const earlyInTheMinute = async () => {
    const left = MINUTE - (Date.now() % MINUTE);
    if (left < 5000) await Bun.sleep(left);
  };

  test("one registration gets so many pushes a minute and so many an hour", async () => {
    const g = await start({ limits: { pushesPerMinute: 3, pushesPerHour: 5 } });
    const [phone, other] = [await register(g), await register(g)];
    await earlyInTheMinute();
    const statuses = async (n: number) => {
      const all: number[] = [];
      for (let i = 0; i < n; i++) all.push((await push(g, phone)).status);
      return all;
    };
    expect(await statuses(4)).toEqual([202, 202, 202, 429]);
    expect((await push(g, other)).status).toBe(202);
    await g.sql("UPDATE registrations SET minute_count = 0"); // as in the next minute
    expect(await statuses(3)).toEqual([202, 202, 429]);
    await g.sql("UPDATE registrations SET minute = minute - 60"); // as in the next hour
    expect(await statuses(1)).toEqual([202]);
  }, 30_000);

  test("one address registers and asks only so often", async () => {
    const g = await start({ registrationsPerMinute: 2, requestsPerMinute: 4 });
    await earlyInTheMinute();
    const all: unknown[] = [];
    for (let i = 0; i < 5; i++) all.push((await askToRegister(g, newToken())).status);
    expect(all).toEqual([201, 201, 429, 429, 429]);
    expect((await fetch(g.url)).status).toBe(429);
  }, 30_000);

  test("a token with too many registrations loses the one unused for longest", async () => {
    const g = await start({ limits: { registrationsPerToken: 3 } });
    const other = await register(g);
    const token = newToken();
    const [a, b, c] = [await register(g, token), await register(g, token), await register(g, token)];
    await g.sql("UPDATE registrations SET used_on = used_on - 1 WHERE push_ref != ?", a.ref);
    const d = await register(g, token);
    expect((await refs(g)).sort()).toEqual([a.ref, c.ref, d.ref, other.ref].sort());
    expect((await push(g, b)).status).toBe(410);
    // A new token on an older registration counts too, and that one stays.
    expect((await replaceToken(g, other, token)).status).toBe(204);
    expect(await refs(g)).toHaveLength(3);
    expect(await refs(g)).toContain(other.ref);
  }, 30_000);

  test("registrations and pushes can be paused apart, and a phone can still leave", async () => {
    const dir = dataDir();
    const tokenKeys = { TOKEN_KEY_1: newTokenKey() };
    const before = await start({ dataDir: dir, tokenKeys });
    const phone = await register(before);
    await running.pop()!.stop();
    const g = await start({ dataDir: dir, tokenKeys, switches: { pausePushes: true, pauseRegistrations: true } });
    expect(await answer(await push(g, phone))).toEqual([503, "paused"]);
    expect(await answer(await askToRegister(g, newToken()))).toEqual([503, "paused"]);
    expect((await unregister(g, phone)).status).toBe(204);
    expect(g.pushes).toHaveLength(0);
  }, 30_000);

  test("a blocked range gets nothing until its time is up", async () => {
    const everyone = ["0.0.0.0/0", "::/0"];
    const until = (ms: number) => ({ blocked: everyone.map((range) => ({ range, until: new Date(Date.now() + ms).toISOString() })) });
    const [blocked, over] = await Promise.all([start({ switches: until(60 * MINUTE) }), start({ switches: until(-1) })]);
    expect(await answer(await askToRegister(blocked, newToken()))).toEqual([403, "blocked"]);
    expect((await askToRegister(over, newToken())).status).toBe(201);
  }, 30_000);

  test("after a new token key is added, old registrations work, are encrypted anew, and then the old key can go", async () => {
    const dir = dataDir();
    const [first, second] = [newTokenKey(), newTokenKey()];
    const token = newToken();
    const g1 = await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_1: first } });
    const phone = await register(g1, token);
    await running.pop()!.stop();

    const g2 = await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_1: first, TOKEN_KEY_2: second }, limits: { registrationsPerToken: 1 } });
    expect((await push(g2, phone)).status).toBe(202);
    await g2.runSchedule();
    expect(await g2.sql("SELECT key_version FROM registrations")).toEqual([{ key_version: 2 }]);
    await running.pop()!.stop();

    const g3 = await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_2: second } });
    expect((await push(g3, phone)).status).toBe(202);
    expect(g3.pushes[0]!.path).toBe(`/3/device/${token.token}`);
  }, 40_000);

  test("the registrations of a token are counted together across an old and a new token key", async () => {
    const dir = dataDir();
    const [first, second] = [newTokenKey(), newTokenKey()];
    const token = newToken();
    await register(await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_1: first } }), token);
    await running.pop()!.stop();
    const g = await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_1: first, TOKEN_KEY_2: second }, limits: { registrationsPerToken: 1 } });
    const newer = await register(g, token);
    expect(await refs(g)).toEqual([newer.ref]);
  }, 30_000);

  test("without its token key a registration is an error, not a dead one: the phones must not be told to give up", async () => {
    const dir = dataDir();
    const first = newTokenKey();
    const phone = await register(await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_1: first } }));
    await running.pop()!.stop();
    const g = await start({ dataDir: dir, tokenKeys: { TOKEN_KEY_2: newTokenKey() } });
    const res = await push(g, phone);
    expect([res.status, await res.text()]).toEqual([500, ""]);
    expect(await refs(g)).toEqual([phone.ref]);
  }, 30_000);

  test("a missing setting stops everything and is named", async () => {
    const g = await start({ env: { APNS_TOPIC: undefined } });
    for (const res of [await fetch(g.url), await askToRegister(g, newToken())]) expect([res.status, await res.text()]).toEqual([500, "APNS_TOPIC is missing"]);
  }, 30_000);

  test("a database without its tables is noticed at the front door", async () => {
    const g = await start();
    await g.sql("DROP TABLE nonces");
    const res = await fetch(g.url);
    expect([res.status, await res.text()]).toEqual([500, "the database has no tables: apply the migrations"]);
  }, 30_000);

  test("neither a token nor a send key can be read in the database's files", async () => {
    const dir = dataDir();
    const g = await start({ dataDir: dir });
    const phones = [await register(g), await register(g)];
    const newer = newToken();
    await replaceToken(g, phones[0]!, newer);
    await push(g, phones[0]!);
    await running.pop()!.stop();
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    const disk = Buffer.concat(files.map((f) => readFileSync(join(f.parentPath, f.name))));
    const found = (secret: Uint8Array) => [Buffer.from(secret), toHex(secret), toBase64(secret).replace(/=+$/, "")].some((form) => disk.includes(form));
    expect(disk.includes(phones[0]!.ref)).toBe(true); // it is the right place to look
    for (const secret of [...phones.flatMap((p) => [p.key, fromHex(p.token.token)]), fromHex(newer.token)]) expect(found(secret)).toBe(false);
  }, 30_000);
});

test("the gateway's code logs nothing", () => {
  const src = join(import.meta.dir, "../src");
  const files = readdirSync(src).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  expect(files.length).toBeGreaterThan(5);
  for (const f of files) expect([f, /\bconsole\b/.test(readFileSync(join(src, f), "utf8"))]).toEqual([f, false]);
});
