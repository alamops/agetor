/** One of the keys that Apple gives out, and the token it signs to prove who sends a push. */
import { fromBase64, fromBase64Url, toBase64Url, utf8 } from "../../../packages/remote-protocol/src/bytes.ts";
import { signEs256 } from "../../../packages/remote-protocol/src/es256.ts";

/** Apple takes a token for an hour, and refuses new ones that come faster than every 20 minutes. */
const TOKEN_SECONDS = 40 * 60;

export class ApnsKey {
  private current: { issuedAt: number; token: string } | null = null;

  private constructor(
    private readonly teamId: string,
    private readonly keyId: string,
    private readonly secret: Uint8Array,
  ) {}

  static async read(teamId: string, keyId: string, p8: string): Promise<ApnsKey> {
    const der = new Uint8Array(fromBase64(p8.replace(/-----[A-Z ]+-----|\s/g, "")));
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    const { d } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    return new ApnsKey(teamId, keyId, fromBase64Url(d!));
  }

  /**
   * The gateway runs in many places at once and they can't agree on a token. So the time in it only changes every 40 minutes, and the
   * signature has no random part (RFC 6979): all of them make the same token, and Apple sees one that is renewed on time.
   */
  token(now: number): string {
    const seconds = Math.floor(now / 1000);
    const issuedAt = seconds - (seconds % TOKEN_SECONDS);
    if (this.current?.issuedAt !== issuedAt) {
      const part = (value: object) => toBase64Url(utf8(JSON.stringify(value)));
      const signed = `${part({ alg: "ES256", kid: this.keyId })}.${part({ iss: this.teamId, iat: issuedAt })}`;
      this.current = { issuedAt, token: `${signed}.${toBase64Url(signEs256(this.secret, utf8(signed)))}` };
    }
    return this.current.token;
  }
}
