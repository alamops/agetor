/**
 * The signed address file (`https://www.agetor.dev/.well-known/agetor-remote.json`): which relay and push gateway the core and the phone
 * apps use. Nothing else names one, so whoever controls the website or the network can't send them elsewhere without the offline key.
 *
 * `{"config": {"kind":"agetor-remote-config","v":1,"version":…,"issuedAt":ms,"relayUrl":…,"pushUrl":…,"previous":[{"relayUrl":…,"until":ms}]},
 *   "sig": hex64}`; the signature is ES256 over the canonical JSON of `config`. `vectors/agetor-remote-config.json` pins it for the apps.
 */
import { fromHex, fromUtf8, toHex } from "./bytes.ts";
import { canonicalBytes, parseJsonStrict } from "./canonical-json.ts";
import { signEs256, verifyEs256 } from "./es256.ts";
import { ParseError, parseValue, type Spec } from "./messages.ts";

export const REMOTE_CONFIG_MAX_BYTES = 8 * 1024;
export const REMOTE_CONFIG_MAX_PREVIOUS = 4;

export interface RemoteConfig {
  kind: "agetor-remote-config";
  v: 1;
  /** Only ever goes up. A reader keeps the one it has unless this is higher. */
  version: number;
  issuedAt: number;
  relayUrl: string;
  pushUrl: string;
  /** Relays that are still in use, each until a time. */
  previous: Array<{ relayUrl: string; until: number }>;
}

/** `format`: not such a file. `signature`: signed by none of the keys. `version`: not newer than the one already held. */
export class RemoteConfigError extends Error {
  constructor(readonly code: "size" | "format" | "signature" | "version", message: string) {
    super(message);
    this.name = "RemoteConfigError";
  }
}

// One spelling per address, because the app compares the one in a pairing code with these as text: a lower-case host, no user name,
// query or fragment, and no slash at the end.
const REST = String.raw`(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~-]+)*$`;
const HOST = String.raw`[a-z0-9-]+(?:\.[a-z0-9-]+)*`;
const LOOPBACK = String.raw`(?:localhost|127\.0\.0\.1)`;

function address(scheme: "ws" | "http", allowLoopback: boolean): Spec {
  const secure = `${scheme}s://${HOST}`;
  const pattern = new RegExp(`^(?:${allowLoopback ? `${secure}|${scheme}://${LOOPBACK}` : secure})${REST}`);
  return { t: "str", min: 8, max: 512, pattern, patternHint: `a plain ${scheme}s:// address` };
}

function spec(allowLoopback: boolean): Spec {
  const ms: Spec = { t: "int", min: 0, max: 253402300799999 };
  const relayUrl = address("ws", allowLoopback);
  return {
    t: "object",
    fields: {
      config: {
        t: "object",
        fields: {
          kind: { t: "lit", value: "agetor-remote-config" },
          v: { t: "lit", value: 1 },
          version: { t: "int", min: 1, max: Number.MAX_SAFE_INTEGER },
          issuedAt: ms,
          relayUrl,
          pushUrl: address("http", allowLoopback),
          previous: { t: "array", max: REMOTE_CONFIG_MAX_PREVIOUS, of: { t: "object", fields: { relayUrl, until: ms } } },
        },
      },
      sig: { t: "hex", bytes: 64 },
    },
  };
}

export interface ReadRemoteConfigOptions {
  /** The keys built into this program, uncompressed: the current one and the backup. Staging builds have their own. */
  publicKeys: readonly Uint8Array[];
  /** The version already held. An equal one is not newer. */
  newerThan?: number;
  /** Also take `ws://` and `http://` on this machine. For tests only. */
  allowLoopback?: boolean;
}

/** Read and check a file. Throws `RemoteConfigError`. */
export function readRemoteConfig(file: Uint8Array, opts: ReadRemoteConfigOptions): RemoteConfig {
  if (file.length > REMOTE_CONFIG_MAX_BYTES) throw new RemoteConfigError("size", "the file is over 8 KB");
  let parsed: { config: RemoteConfig; sig: string };
  try {
    parsed = parseValue(spec(opts.allowLoopback === true), parseJsonStrict(fromUtf8(file)));
  } catch (e) {
    throw new RemoteConfigError("format", e instanceof ParseError ? e.message : "not valid JSON");
  }
  const signed = canonicalBytes(parsed.config);
  if (!opts.publicKeys.some((key) => verifyEs256(key, signed, fromHex(parsed.sig)))) {
    throw new RemoteConfigError("signature", "none of the built-in keys signed this");
  }
  if (opts.newerThan !== undefined && parsed.config.version <= opts.newerThan) {
    throw new RemoteConfigError("version", `version ${parsed.config.version} is not newer than ${opts.newerThan}`);
  }
  return parsed.config;
}

/** The bytes to publish. Throws `ParseError` for a config that a reader would refuse. */
export function signRemoteConfig(config: RemoteConfig, secretKey: Uint8Array, opts: { allowLoopback?: boolean } = {}): Uint8Array {
  const file = { config, sig: toHex(signEs256(secretKey, canonicalBytes(config))) };
  parseValue(spec(opts.allowLoopback === true), file);
  return canonicalBytes(file);
}
