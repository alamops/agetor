import { expect, test } from "bun:test";
import { fromBase64Url, fromUtf8, utf8 } from "../../../packages/remote-protocol/src/bytes.ts";
import { apnsKeyPair } from "../test/start.ts";
import { ApnsKey } from "./apns-key.ts";

const MINUTE = 60_000;

test("two gateways sign the same token, for 40 minutes, and Apple can check it", async () => {
  const { p8, publicKey } = await apnsKeyPair();
  const [here, there] = [await ApnsKey.read("TEAM", "KEY", p8), await ApnsKey.read("TEAM", "KEY", p8)];
  const start = 40 * MINUTE * 700_000;
  const token = here.token(start);
  expect(there.token(start + 39 * MINUTE)).toBe(token);
  expect(here.token(start + 40 * MINUTE)).not.toBe(token);

  const [header, claims, signature] = token.split(".") as [string, string, string];
  expect(JSON.parse(fromUtf8(fromBase64Url(header)))).toEqual({ alg: "ES256", kid: "KEY" });
  expect(JSON.parse(fromUtf8(fromBase64Url(claims)))).toEqual({ iss: "TEAM", iat: start / 1000 });
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, new Uint8Array(fromBase64Url(signature)), new Uint8Array(utf8(`${header}.${claims}`)));
  expect(ok).toBe(true);
});
