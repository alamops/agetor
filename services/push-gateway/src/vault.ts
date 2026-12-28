/**
 * Encrypts what a copy of the database must not show: the push token and the send key. Each `TOKEN_KEY_<n>` gives two keys, one for
 * AES-256-GCM and one for the keyed hash that finds a token's other registrations. New records use the highest version.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, fromBase64, fromHex, fromUtf8, randomBytes, toBase64, toHex, utf8 } from "../../../packages/remote-protocol/src/bytes.ts";
import type { PushTokenFields } from "../../../packages/remote-protocol/src/push-gateway.ts";

export interface Registration extends PushTokenFields {
  sendKey: Uint8Array;
}

export interface SealedRegistration {
  tokenTag: string;
  keyVersion: number;
  sealed: string;
}

interface VersionKeys {
  encryption: CryptoKey;
  tag: Uint8Array;
}

const NONCE_BYTES = 12;

export class Vault {
  private constructor(
    private readonly keys: ReadonlyMap<number, VersionKeys>,
    readonly currentVersion: number,
  ) {}

  static async open(secrets: ReadonlyMap<number, string>): Promise<Vault> {
    const keys = new Map<number, VersionKeys>();
    for (const [version, secret] of secrets) {
      const master = fromBase64(secret.trim());
      if (master.length !== 32) throw new Error("not 32 bytes");
      const derive = (use: string) => hkdf(sha256, master, undefined, utf8(`agetor-push-gateway/1 ${use}`), 32);
      const encryption = await crypto.subtle.importKey("raw", derive("encryption"), "AES-GCM", false, ["encrypt", "decrypt"]);
      keys.set(version, { encryption, tag: derive("token tag") });
    }
    return new Vault(keys, Math.max(...keys.keys()));
  }

  private key(version: number): VersionKeys {
    const key = this.keys.get(version);
    // Not a dead registration: the phones are fine once the key is back.
    if (!key) throw new Error("a TOKEN_KEY that is still in use is missing");
    return key;
  }

  private tag(token: string, version: number): string {
    return toHex(hmac(sha256, this.key(version).tag, utf8(token)));
  }

  /** The token's tag under every key, because its older registrations may not be encrypted anew yet. */
  tags(token: string): string[] {
    return [...this.keys.keys()].map((version) => this.tag(token, version));
  }

  /** `pushRef` goes into the encryption, so a record moved to another registration does not open. */
  async seal(pushRef: string, { platform, environment, token, sendKey }: Registration): Promise<SealedRegistration> {
    const version = this.currentVersion;
    const iv = new Uint8Array(randomBytes(NONCE_BYTES));
    const plain = new Uint8Array(utf8(JSON.stringify({ platform, environment, token, sendKey: toHex(sendKey) })));
    const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new Uint8Array(utf8(pushRef)) }, this.key(version).encryption, plain);
    return { tokenTag: this.tag(token, version), keyVersion: version, sealed: toBase64(concat(iv, new Uint8Array(box))) };
  }

  async unseal(pushRef: string, { keyVersion, sealed }: Pick<SealedRegistration, "keyVersion" | "sealed">): Promise<Registration> {
    const bytes = fromBase64(sealed);
    const algorithm = { name: "AES-GCM", iv: bytes.slice(0, NONCE_BYTES), additionalData: new Uint8Array(utf8(pushRef)) };
    const plain = await crypto.subtle.decrypt(algorithm, this.key(keyVersion).encryption, bytes.slice(NONCE_BYTES));
    const { sendKey, ...token } = JSON.parse(fromUtf8(new Uint8Array(plain))) as PushTokenFields & { sendKey: string };
    return { ...token, sendKey: fromHex(sendKey) };
  }
}
