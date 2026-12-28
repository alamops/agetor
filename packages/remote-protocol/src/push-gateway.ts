/**
 * Requests to the push gateway (docs/specs/push-gateway-contract.md). The core and the phones make them, the gateway checks them, and
 * `vectors/agetor-push-gateway.json` has examples.
 */
import { randomBytes, toHex } from "./bytes.ts";
import { canonicalBytes, canonicalize } from "./canonical-json.ts";
import { pushRequestMac } from "./derive.ts";

export type PushKind = "needs-you" | "finished" | "alert";

export interface PushTokenFields {
  platform: "ios";
  /** Which of Apple's two services the token is for: the app's `aps-environment` entitlement. */
  environment: "development" | "production";
  /** The device token in lower-case hex. */
  token: string;
}

/** What makes a signed request good for one use. */
export interface RequestStamp {
  ts: number;
  nonce: string;
}

/** `POST /v1/push` */
export interface PushBody extends RequestStamp {
  push_ref: string;
  kind: PushKind;
  collapse: string;
  sealed: string;
}

/** `PUT /v1/register/{push_ref}` */
export interface ReplaceTokenBody extends PushTokenFields, RequestStamp {
  push_ref: string;
}

/** `DELETE /v1/register/{push_ref}` */
export interface UnregisterBody extends RequestStamp {
  push_ref: string;
}

export const REQUEST_MAC_HEADER = "x-agetor-mac";

export const newStamp = (ts = Date.now()): RequestStamp => ({ ts, nonce: toHex(randomBytes(16)) });

function signedRequest(method: string, body: PushBody | ReplaceTokenBody | UnregisterBody, sendKey: Uint8Array) {
  return {
    method,
    headers: { "content-type": "application/json", [REQUEST_MAC_HEADER]: toHex(pushRequestMac(sendKey, canonicalBytes(body))) },
    body: canonicalize(body),
  };
}

const at = (gateway: string, path: string) => gateway.replace(/\/+$/, "") + path;

/** The address and the `fetch` options of a push. */
export function pushRequest(gateway: string, sendKey: Uint8Array, push: Omit<PushBody, keyof RequestStamp>, stamp = newStamp()) {
  return [at(gateway, "/v1/push"), signedRequest("POST", { ...push, ...stamp }, sendKey)] as const;
}

export function replaceTokenRequest(gateway: string, sendKey: Uint8Array, pushRef: string, token: PushTokenFields, stamp = newStamp()) {
  return [at(gateway, `/v1/register/${pushRef}`), signedRequest("PUT", { push_ref: pushRef, ...token, ...stamp }, sendKey)] as const;
}

export function unregisterRequest(gateway: string, sendKey: Uint8Array, pushRef: string, stamp = newStamp()) {
  // A push address is whatever a phone gave its Mac, so it is encoded: it must never lead to another path.
  return [at(gateway, `/v1/register/${encodeURIComponent(pushRef)}`), signedRequest("DELETE", { push_ref: pushRef, ...stamp }, sendKey)] as const;
}
