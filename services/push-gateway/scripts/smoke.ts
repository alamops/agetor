/**
 * `bun services/push-gateway/scripts/smoke.ts <gateway address>`: takes a made-up phone through a deployed gateway, once with each of
 * Apple's two services, and fails at the first answer that the contract doesn't allow. No phone gets anything: Apple has to refuse the
 * token, and the gateway answers `gone` only when Apple did, so the gateway does reach Apple.
 */
import { fromHex, randomBytes, toBase64, toBase64Url, toHex } from "../../../packages/remote-protocol/src/bytes.ts";
import { newStamp, pushRequest, replaceTokenRequest, unregisterRequest, type PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { SEALED_PUSH_BYTES } from "../../../packages/remote-protocol/src/push-payload.ts";

const [address] = process.argv.slice(2);
if (!address) throw new Error("which gateway?");
const url = address.replace(/\/+$/, "");

async function expectStatus(what: string, status: number, asked: Promise<Response>): Promise<Response> {
  const res = await asked;
  if (res.status !== status) throw new Error(`${what}: ${res.status} ${await res.text()}, not ${status}`);
  return res;
}

await expectStatus("the settings and the database", 200, fetch(url));

for (const environment of ["development", "production"] as const) {
  const newToken = (): PushTokenFields => ({ platform: "ios", environment, token: toHex(randomBytes(32)) });
  const register = async () => {
    const res = await expectStatus("a new registration", 201, fetch(`${url}/v1/register`, { method: "POST", body: JSON.stringify(newToken()) }));
    const { push_ref, send_key } = (await res.json()) as { push_ref: string; send_key: string };
    return { ref: push_ref, key: fromHex(send_key) };
  };

  const phone = await register();
  const stamp = newStamp();
  const replace = () => fetch(...replaceTokenRequest(url, phone.key, phone.ref, newToken(), stamp));
  await expectStatus("a new token", 204, replace());
  await expectStatus("a nonce used twice", 401, replace());
  await expectStatus("a request with another key", 401, fetch(...unregisterRequest(url, randomBytes(32), phone.ref)));
  const push = {
    push_ref: phone.ref,
    kind: "finished" as const,
    collapse: toBase64Url(randomBytes(32)),
    sealed: toBase64(randomBytes(SEALED_PUSH_BYTES)),
  };
  await expectStatus(`a push to a made-up token, which Apple (${environment}) has to refuse`, 410, fetch(...pushRequest(url, phone.key, push)));

  const other = await register();
  await expectStatus("a phone that leaves", 204, fetch(...unregisterRequest(url, other.key, other.ref)));
}
console.log("the gateway keeps its contract, and reaches both of Apple's services");
