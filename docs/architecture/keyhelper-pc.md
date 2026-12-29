# The key helper on Windows and Linux

The program that holds the Companion's keys and draws the pairing window where there is no Secure Enclave. On the Mac that is the Swift app `native/keyhelper/` ([remote-gateway.md](remote-gateway.md)); here it is one Rust crate for both systems, `native/keyhelper-pc/`. It speaks the same JSON lines with the core (`src/bun/remote/key-helper.ts`), so the gateway, the relay and the phone app don't know the difference.

**It ships dark**, as the whole Companion does ([Ship dark](remote-gateway.md#ship-dark)): a release build holds the helper but never starts it unless it was made with `AGETOR_COMPANION_BUILD=1`. Turning that on for Windows or Linux is the owner's decision (2026-12-08: not before a security review); what the review found is under [What it does not protect](#what-it-does-not-protect).

## The keys

| | Mac | Windows | Linux |
|---|---|---|---|
| **Registry key**: signs each paired phone, its keys and its level | P-256 in the Secure Enclave | RSA-2048 in Windows Hello (`KeyCredentialManager`, name "Agetor phone pairing"), in the TPM where there is one | P-256, encrypted under the **pairing password** (Argon2id, 64 MiB, 3 passes, then XChaCha20-Poly1305) |
| **What a signature takes** | Touch ID or the login password | a face, a finger or the PIN, asked for by Windows | the pairing password: picked with the first phone (8 characters or more), typed for every later one |
| **Core key** (X25519, one Diffie-Hellman for each session) and the lists of revoked and signed phones | data-protection keychain, for this helper only | files in `%LOCALAPPDATA%\AgetorKeyHelper`, encrypted for the Windows account (DPAPI) | the desktop's password manager (libsecret: GNOME Keyring, KWallet) |
| `status.keyStore`, `status.registryAlg` | not sent (`secure-enclave`, `ES256`) | `windows-hello`, `RS256` | `password`, `ES256` |

- **No key before the first phone.** `status.registryPub` is null until then, and `verifyRegistryEntry` (`registry.ts`) trusts nothing without a key. The algorithm comes from the key the helper reports, never from a device's row; an RSA key under 2048 bits verifies nothing.
- **Nothing is replaced by accident.** `items.json`, in the helper's own folder (Linux: `~/.local/share/agetor-keyhelper`), lists the items that exist. One that has gone missing, or a password manager that is locked, is the error `keychain-unavailable`: never a reason for a new key or an empty revoked list. There is no fallback to a plain file.
- **Revoke all** deletes the registry key, replaces the core key and puts every signed phone on the revoked list. It is also the way out when the items are lost or the pairing password is forgotten.
- **A locked password manager.** Only Pair a Phone may make it ask for its own password. A background core that starts at login just reports no trusted phone, and looks again every few seconds, so phones connect once it is unlocked.

## The window

The rules are one file for both systems (`pairing.rs`), tested without a window: a window lasts as long as the core says and at most ten minutes, three wrong codes end it, five wrong passwords end it, Configure takes a second press, and the phone's id is on the signed list before a signature leaves the helper. The platform only draws: plain Win32 (`windows/window.rs`), or GTK 3 (`linux/window.rs`), loaded when it is needed. Without GTK 3 or a screen the error is `no-display`; without Windows Hello it is `no-user-verification`, before any window opens. `remote-access-box.ts` says both in plain words.

On Windows the window can't be captured by other programs (`WDA_EXCLUDEFROMCAPTURE`). On Linux the process can't be traced and leaves no core file (`PR_SET_DUMPABLE`).

**Where it is opened from.** "Remote Access…" and "Pair a Phone…" are in the menu of the tray icon (`buildTrayMenu`, `app-menu.ts`), only in a build that ships the Companion. A Linux desktop that shows no tray icons (GNOME without its AppIndicator extension) has no way to them: that is a known gap, because no route may open pairing.

## What it does not protect

The Mac's keychain and Secure Enclave shut out the user's other programs. Neither Windows nor Linux does that between programs of one user, and an agent is such a program. Against the relay, the network, a stolen phone or another account of the computer, everything holds as on the Mac. Against **a program of the same user that sets out to attack Agetor**, compared with the residual risks in [security.md](security.md#the-companion-keys-trust-and-the-fourteen-invariants):

1. **It can read the core key**, not only use it. With the link secret (in SQLite) it can pass for this computer towards a paired phone, also from elsewhere and later, until Revoke all. On the Mac it can do that only while it runs there. It still can't sign a phone's decision: that key is on the phone.
2. **It can add a phone of its own.** On Linux it can replace the registry key with one whose password it knows. On both it can change Agetor's own files, which are in a folder the user can write to, or take the place of the helper. So invariant 2 ("adding a device needs the native window, the code and the owner") holds against a hostile phone and relay, and not against such a program.
3. **It can bring a revoked phone back**, by restoring older lists together with the phone's row. Revoke all is final on Windows, where the key itself is gone for good. On Linux a copy of all the items, made before, brings the old phones back too, without the password: it is needed to sign a phone, not to recognize one.
4. **It can guess the pairing password** offline, at 64 MiB and three passes a try. A long password is the defence.
5. **It can ask.** Any program may show a Windows Hello prompt, or a window that looks like Agetor's, and hope that the owner answers it. On Windows and on X11 it can also press buttons in windows of others, such as turning remote access on, which opens no connection while no phone is paired; on X11 it can read the pairing window too, and so take part in the first pairing. Wayland keeps programs apart.

Such a program already has the user's files and shell, and can open a connection of its own; a paired phone adds a quieter way back in, and Settings › Remote access lists every phone that is trusted. That is why this is written down as a limit and not worked around.

## Building and testing

- `bun run vendor:keyhelper` runs `cargo build --release --locked` with the compiler `rust-toolchain.toml` names, and puts the program into `vendor/keyhelper`, from where it lands in `Resources/app/bin`. Without cargo a local build goes on without it (pairing then says that the helper is missing) and a release build stops. `verify-release.ts` checks that a Windows and a Linux app hold it.
- `cargo test` in the crate covers the rules, the store, the keys and the protocol. `agetor-keyhelper selftest-vectors packages/remote-protocol/vectors` checks the derivations against the TypeScript side, `selftest` the real key store, and `preview <code|new|password>` draws the window with made-up values.
- **Linux, end to end:** `scripts/qa/linux-pairing.sh` pairs two pretend phones through the real window, with a throwaway home, GNOME Keyring and X server. CI runs it.
- **Windows:** `scripts/qa/windows-keyhelper.ps1` checks the key store and the answers, and keeps pictures of the window. GitHub's machines have no Windows Hello, so the signature itself has to be tried on a real computer: `bun scripts/qa/companion-pairing.ts` (build the helper first), with the owner typing the code and answering Windows Hello.
