/**
 * The signed address files on the website and the public keys (uncompressed P-256, hex) that may sign each: the one in use and the backup.
 * The secret halves are kept offline; `scripts/companion-address.ts` makes keys and signs. With no key a build asks nobody and has no
 * relay. Changing a key here takes a release, so the next one goes in before the old one goes out.
 */
export interface AddressFile {
  name: string;
  publicKeys: readonly string[];
}

export const ADDRESS_FILES: Record<"production" | "staging", AddressFile> = {
  /** For release builds. */
  production: { name: "agetor-remote.json", publicKeys: [] },
  /** For every other build. */
  staging: { name: "agetor-remote-staging.json", publicKeys: [] },
};
