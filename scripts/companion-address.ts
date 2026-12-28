/**
 * The keys and the signature of the file that says where the Companion's relay and push gateway are
 * (docs/architecture/remote-gateway.md, "The addresses"). The owner runs this by hand, and the keys stay with them, offline.
 *
 *   bun scripts/companion-address.ts new-key <key file>
 *   bun scripts/companion-address.ts sign <key file> <agetor-remote.json> <relay address> <push gateway address>
 *
 * `sign` goes on from the file that is there: one version higher, and when the relay is another one, the old one stays listed for 7 days so
 * that phones and Macs can follow. It must keep running for that long. `agetor-remote-staging.json` takes the staging key.
 */
import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fromBase64Url, fromHex, toHex } from "@agetor/remote-protocol/bytes";
import { p256PublicFromSecret } from "@agetor/remote-protocol/es256";
import { readRemoteConfig, signRemoteConfig, type RemoteConfig } from "@agetor/remote-protocol/remote-config";
import { ADDRESS_FILES } from "../src/bun/remote/address-keys.ts";

const OLD_RELAY_MS = 7 * 24 * 3600_000;

const secretOf = (key: KeyObject): Uint8Array => fromBase64Url(key.export({ format: "jwk" }).d!);

/** Makes a P-256 key as a `.p8` file that only its owner can read, never over an existing one. Returns the public half in hex. */
export function newKey(file: string): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  return toHex(p256PublicFromSecret(secretOf(privateKey)));
}

/** The config that follows `last`. */
export function nextConfig(last: RemoteConfig | null, relayUrl: string, pushUrl: string, now: number): RemoteConfig {
  const previous = (last?.previous ?? []).filter((p) => p.until > now && p.relayUrl !== relayUrl);
  if (last && last.relayUrl !== relayUrl) previous.unshift({ relayUrl: last.relayUrl, until: now + OLD_RELAY_MS });
  return { kind: "agetor-remote-config", v: 1, version: (last?.version ?? 0) + 1, issuedAt: now, relayUrl, pushUrl, previous };
}

export function sign(keyFile: string, file: string, relayUrl: string, pushUrl: string, files = ADDRESS_FILES, now = Date.now()): RemoteConfig {
  const which = Object.values(files).find((f) => f.name === path.basename(file));
  if (!which) throw new Error(`the file must be named ${Object.values(files).map((f) => f.name).join(" or ")}`);
  const secret = secretOf(createPrivateKey(readFileSync(keyFile)));
  if (!which.publicKeys.includes(toHex(p256PublicFromSecret(secret)))) {
    throw new Error(`no build accepts this key for ${which.name}: its public half is not in src/bun/remote/address-keys.ts`);
  }
  const publicKeys = which.publicKeys.map(fromHex);
  const last = existsSync(file) ? readRemoteConfig(readFileSync(file), { publicKeys }) : null;
  const signed = signRemoteConfig(nextConfig(last, relayUrl, pushUrl, now), secret);
  const config = readRemoteConfig(signed, { publicKeys });
  writeFileSync(file, signed);
  return config;
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "new-key" && args.length === 1) {
      console.log(`The public half, for the builds:\n${newKey(args[0]!)}`);
    } else if (command === "sign" && args.length === 4) {
      const c = sign(args[0]!, args[1]!, args[2]!, args[3]!);
      console.log(`Version ${c.version}\nRelay: ${c.relayUrl}\nPush gateway: ${c.pushUrl}`);
      for (const p of c.previous) console.log(`Still in use until ${new Date(p.until).toISOString()}: ${p.relayUrl}`);
      if (c.version === 1) console.log("This is the first version. If the website already has a file, sign over a copy of that one instead.");
    } else {
      console.error("usage: bun scripts/companion-address.ts new-key <key file>\n       bun scripts/companion-address.ts sign <key file> <agetor-remote.json> <relay address> <push gateway address>");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
