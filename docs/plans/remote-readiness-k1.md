# K1V — live verification of the key helper (owner-gated)

**Status: PASSED on the owner's Mac on 2026-12-28.** The signed helper keeps its keys in the data-protection keychain and the Secure Enclave, the core key is not in the login keychain, a release build passes its checks, and a headless phone paired through the real window with Touch ID and was cut off by a revoke. This verification needs the owner's Apple Developer App ID (`dev.agetor.mac.keyhelper`), a Developer ID provisioning profile for it (grill D2) and a Mac with a Secure Enclave, so it can't run unattended.

**If step 1 fails, stop.** Grill D3 removed the login-keychain fallback, so pairing would be impossible and the owner must re-decide (plan §8).

## Prerequisites (owner)

- The App ID `dev.agetor.mac.keyhelper` with the Keychain Sharing capability, and a Developer ID provisioning profile for it, saved OUTSIDE the repository. `*.provisionprofile` is gitignored.
- The profile lists the certificate that `ELECTROBUN_DEVELOPER_ID` signs with. With another Developer ID certificate macOS kills the helper before it runs (`killed`, "No matching profile found"). That is a setup mistake and no result of K1V.
- `ELECTROBUN_DEVELOPER_ID` set to the Developer ID Application identity of the same team (`.env.local`).
- An Apple-silicon Mac (macOS 26.6.2 is the version the plan names) with a Touch ID sensor.

## Steps and what each must print

1. Build and self-test the helper with the profile:

   ```sh
   AGETOR_KEYHELPER_PROFILE=<path to the profile> bun scripts/build-keyhelper.ts
   vendor/keyhelper/AgetorKeyHelper.app/Contents/MacOS/keyhelper selftest
   ```

   Must show: the Secure Enclave is available; the data-protection item was created under the access group `<TEAM>.dev.agetor.mac.keyhelper`. Then `security find-generic-password -s dev.agetor.mac.keyhelper.core-key` (a different process) must NOT find the core key. That shows the key is not in a file-based keychain, the only kind `security` searches. That other programs are kept out of the data-protection keychain rests on the access group, which macOS enforces and this command does not test.
2. `bun run release:build-only` (or `bun run build`) passes `scripts/verify-release.ts`: the helper at `Contents/Resources/app/bin/AgetorKeyHelper.app`, a valid signature, the profile embedded, the profile's team equal to the signature's, the `keychain-access-groups` entitlement, and (a dark release) no Companion marker or test seam in the shipped JS.
3. `bun scripts/qa/companion-pairing.ts`: a headless phone (`test-client.ts`) pairs with the REAL helper (the native window, a typed code, a level choice, Touch ID), connects over a local test relay (`test-relay.ts`) and reads the board. The script runs Agetor's API and gateway in its own process on a temporary data folder, so it touches neither `~/.agetor` nor `~/.agetor-dev`. Must end with `pairing test ok`.
4. The same script then revokes the phone through the route that Settings › Remote access uses: its session must close within one second, it must not be able to come back, and the helper must remember the revoke.

The script doesn't cover the desktop app around this (the menu item, the Settings page) or a camera reading the QR code: the phone takes the code's text from the helper's answer. Those are checked with the first Companion build and a real phone.

## Record (fill in when run)

| Step | macOS | Command | Output | Result |
|---|---|---|---|---|
| 1 | not recorded | `keyhelper selftest`, then `security find-generic-password` | `selftest ok`; the item could not be found | passed 2026-12-28 |
| 2 | not recorded | `bun run release:build-only` | `release artifacts ready (version 1.3.1)` | passed 2026-12-28 |
| 3 | not recorded | `bun scripts/qa/companion-pairing.ts` | paired at the level respond; the sample task was read | passed 2026-12-28 |
| 4 | not recorded | the same run | the session ended after 14 ms; the phone could not come back; the helper kept the revoke | passed 2026-12-28 |

What the unattended work already established: the helper builds ad hoc on a Mac with `swiftc`, passes `selftest-vectors` against the SAS, canonical-JSON and QR vectors (`scripts/build-keyhelper.test.ts`), and the TypeScript client drives a process speaking its JSON-lines protocol (`src/bun/remote/key-helper.test.ts`). An ad-hoc helper cannot use the data-protection keychain: its keychain operations fail with `keychain-unavailable` and the gateway refuses to pair, which is the intended fail-closed behavior.
