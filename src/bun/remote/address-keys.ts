/**
 * The signed address files on the website and the public keys (uncompressed P-256, hex) that may sign each: for releases the one in use and
 * the backup, for test builds one. The iPhone app has the same keys (`AddressKeys` in `apps/ios/App/Services.swift`).
 * The secret halves are kept offline; `scripts/companion-address.ts` makes keys and signs. With no key a build asks nobody and has no
 * relay. Changing a key here takes a release, so the next one goes in before the old one goes out.
 */
export interface AddressFile {
  name: string;
  publicKeys: readonly string[];
}

export const ADDRESS_FILES: Record<"production" | "staging", AddressFile> = {
  /** For release builds. */
  production: {
    name: "agetor-remote.json",
    publicKeys: [
      "04de5733bdcd3fc0608d7587af744ed7ebd97e0cab1f77bf7ceb34f8a368e440caf6f3354baa2f3eeddf8085efd1664622ed79b6e61f621351b4e470dca855fe1a",
      "048a769604e6520610b312f97a0ca220f509d53d38d72afb365070dfeb2dc74e2d01ebc42d241efef30c2144622ea1fad177aa099924d0ac7b35f7e80b4d44b495", // the backup
    ],
  },
  /** For every other build. */
  staging: {
    name: "agetor-remote-staging.json",
    publicKeys: ["04ecf984c1abd0f024c036101d844c53b4fb855dd0a267fdb6ac45bd077af77aab36963415b32a10d8601709c61f396aba79f2ccac7d952bf5c5b9b8944f495e08"],
  },
};
