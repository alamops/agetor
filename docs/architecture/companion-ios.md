# The Companion for iPhone and iPad

The native app in `apps/ios/` that shows what the agents on a Mac need and answers them. It speaks the protocol of `packages/remote-protocol/` to the remote gateway ([remote-gateway.md](remote-gateway.md)), through a relay that sees only ciphertext. The wire contract is `docs/specs/remote-relay-contract.md`; the keys and what may be trusted are in [security.md](security.md#the-companion-keys-trust-and-the-fourteen-invariants).

It is under construction: so far it has the protocol, the types and an app that shows its first screen.

## The project

| Path | Holds |
|---|---|
| `AgetorCompanion.xcodeproj` | three targets: the app, the notification service extension and the UI tests. The targets take every file of their folder (synchronized groups), so adding a Swift file never edits the project |
| `App/` | the SwiftUI app |
| `NotificationService/` | opens sealed notifications, in a process of its own |
| `UITests/` | tests that drive the app in a simulator |
| `Packages/` | one Swift package with the libraries below and their tests |
| `Config/` | build settings (`Shared`, then `Debug`, `Staging` and `Release`) and the entitlements. No build setting that a person chooses lives in the project file |

| Library | Holds |
|---|---|
| `AgetorCrypto` | Noise NK and NKpsk0, opening sealed pushes (HPKE), ES256 checks, canonical JSON (RFC 8785), key derivations, padding, envelopes and relay frames. CryptoKit only |
| `AgetorModels` | the messages and the bodies of the routes the app reads |

- iOS and iPadOS 18 and later, Swift 6 language mode, Xcode 27.1 or later.
- **Libraries build for macOS too**, so `swift test --package-path apps/ios/Packages` runs their tests without a simulator. Code that needs UIKit belongs in `App/`.
- **Signing.** `Config/Local.xcconfig`, which Git ignores, may hold `DEVELOPMENT_TEAM = …` for a build on a device. Never commit a team, a profile or a key: the repository is public.
- **Three configurations.** `DEBUG` may hold test seams (a relay on this computer, keys in memory); `STAGING` is a release build that reads the staging relay config; `Release` holds neither.
- **Keychain.** The app and the extension share one group (`PUSH_KEYCHAIN_GROUP`), for push keys only. The extension has no other group, so it cannot read any other key.

## Types come from the protocol

`packages/remote-protocol/scripts/gen-swift.ts` (`bun run gen:swift` in that package) writes `AgetorModels/Generated/`. `src/gen-swift.test.ts` there fails when a message or a route's type changed and the files were not written again. Never edit them by hand.

- **Messages** (`Messages.swift`) come from `src/messages.ts` and are strict, like the Mac's own parser: an unknown field, a missing one or a wrong value is refused. `ProtocolMessage.encoded()` runs the same checks on what the app sends. A new `pattern` in a message needs a `Format` in `Strict.swift` and a line in the generator's `FORMATS`.
- **Route bodies** (`Routes.swift`) come from `schemas/routes/*.json` and are lenient, so that a newer Mac never breaks an older app: a field the app does not know is ignored, a word it does not know becomes `.unknown`, and an item that cannot be read is left out of a list the app only shows (the generator's `SHOWN_ONLY`, the tasks and the inbox; `unreadable` counts those). Anywhere else, such as a card's choices, it refuses the whole object. Only the fields named in the generator's `ROUTES` are read. A named field that disappears fails the generator.
- What the schemas do not describe (`Responses.swift`: the delta, the inbox, a pipeline's tasks, global events, refusals; `PairingCode.swift`: the QR code) is written by hand and tested.

## Rules

- **JSON goes through `JSONValue`, never `JSONDecoder`,** in anything signed, hashed or received over a session: Foundation accepts duplicate keys and treats differently encoded spellings of a letter as one key, and would disagree with the Mac about what was signed. `init(strict:)` is for messages; `init(content:)` is for a response's body and an event's data, and reads text that a tool cut in the middle of an emoji.
- **Any failure of `Transport`, `Reassembler` or a message's parser ends the session.** None of them can go on after an error.
- **The vectors are the contract.** The tests read `packages/remote-protocol/vectors/` in place. A change of the protocol changes the vectors, and both sides must pass them.

## Checks

`.github/workflows/ios.yml` runs when `apps/ios/`, the protocol package or the workflow changes, on GitHub's `xcode-27` machines: the library tests on the Mac itself, a Release build for a device (unsigned), and the UI tests in a simulator. The drift test runs with the protocol package's own tests in CI.

Without a Mac, the libraries also build with the Swift toolchain on Linux when `CryptoKit` is replaced by `Crypto` from Apple's `swift-crypto`, which has the same interface. That is a quick check while writing, not a supported platform.
