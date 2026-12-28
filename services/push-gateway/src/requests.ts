/** Reads a request body strictly: any other field, type or size is refused, which also keeps one kind of signed request from passing as another. */
import { fromUtf8 } from "../../../packages/remote-protocol/src/bytes.ts";
import { parseJsonStrict } from "../../../packages/remote-protocol/src/canonical-json.ts";
import type { PushBody, PushTokenFields, ReplaceTokenBody, UnregisterBody } from "../../../packages/remote-protocol/src/push-gateway.ts";
import { SEALED_PUSH_BYTES } from "../../../packages/remote-protocol/src/push-payload.ts";

const MAX_BODY_BYTES = 4096;

type Check = (value: unknown) => boolean;
const text = (pattern: RegExp): Check => (v) => typeof v === "string" && pattern.test(v);
const oneOf = (...allowed: string[]): Check => (v) => allowed.includes(v as string);

/** The base64 of exactly `SEALED_PUSH_BYTES`: one byte is left over after the last whole group of three. */
const SEALED = new RegExp(`^[A-Za-z0-9+/]{${Math.floor(SEALED_PUSH_BYTES / 3) * 4 + 1}}[AQgw]==$`);

const stamp = { ts: Number.isSafeInteger as Check, nonce: text(/^[0-9a-f]{32}$/) };
const pushRef = { push_ref: text(/^[0-9a-f]{32}$/) };
const token = {
  platform: oneOf("ios"),
  environment: oneOf("development", "production"),
  // Apple says not to count on a size.
  token: text(/^(?:[0-9a-f]{2}){16,256}$/),
};

const reader =
  <T>(fields: { [K in keyof T]-?: Check }) =>
  async (request: Request): Promise<T | null> => {
    const body = await readJson(request);
    if (typeof body !== "object" || body === null || Object.keys(body).length !== Object.keys(fields).length) return null;
    const ok = Object.entries<Check>(fields).every(([name, check]) => Object.hasOwn(body, name) && check((body as Record<string, unknown>)[name]));
    return ok ? (body as T) : null;
  };

export const readRegister = reader<PushTokenFields>(token);
export const readReplaceToken = reader<ReplaceTokenBody>({ ...pushRef, ...token, ...stamp });
export const readUnregister = reader<UnregisterBody>({ ...pushRef, ...stamp });
export const readPush = reader<PushBody>({
  ...pushRef,
  kind: oneOf("needs-you", "finished", "alert"),
  // It becomes Apple's collapse id, which holds 64 bytes.
  collapse: text(/^[A-Za-z0-9_-]{16,64}$/),
  sealed: text(SEALED),
  ...stamp,
});

async function readJson(request: Request): Promise<unknown> {
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;
  for await (const chunk of request.body ?? []) {
    if (length + chunk.length > MAX_BODY_BYTES) return null;
    bytes.set(chunk, length);
    length += chunk.length;
  }
  try {
    return parseJsonStrict(fromUtf8(bytes.subarray(0, length)));
  } catch {
    return null;
  }
}
