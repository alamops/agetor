# The Companion for iPhone and iPad

The native app in `apps/ios/` that shows what the agents on a Mac need and answers them. It speaks the protocol of `packages/remote-protocol/` to the remote gateway ([remote-gateway.md](remote-gateway.md)), through a relay that sees only ciphertext. The wire contract is `docs/specs/remote-relay-contract.md`; the keys and what may be trusted are in [security.md](security.md#the-companion-keys-trust-and-the-fourteen-invariants).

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
| `AgetorSession` | everything that talks to a Mac: the connection to the relay, sessions, calls and subscriptions, pairing, signed decisions, and which addresses the app may use |
| `AgetorStore` | everything the phone keeps: keys and secrets, and the database. The notification extension uses it too, so it has no code that talks to the network |
| `AgetorFeatures` | what the screens show and do, without the screens: observable models for the app, a Mac, a task, a decision and the pairing, and the parts of a transcript. It reaches a Mac through the `MacClient` protocol only, so tests and the demo stand in for one |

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

## The connection

`MacLink` is the one object that the screens use to talk to a paired Mac. `start()` when the app comes on screen, `stop(finishing:)` when it leaves; in between it reaches the relay, opens a session when the Mac is there, and starts a new one when that ends.

- **Nothing is sent while the Mac is away.** `call` fails at once with `macOffline`; there is no queue. A call that lost its connection halfway is sent again on the next session with the same `idem` key, so the Mac answers with the stored result and does nothing twice. Silence for 20 seconds ends the session; a long answer that is still arriving does not count as silence.
- **Subscriptions outlive sessions.** `follow(task:)` resumes after the last event it handed on, or says with `.meta` that what follows starts from scratch.
- **It stops trying** when only the user can help: `removed` (the Mac said that it removed this phone), `updateMac`, `updateApp`. A Mac that is there and doesn't answer is `unanswered`: it may have removed the phone while it was away, and it can't say so outside a session.
- **A live view belongs to one session.** `openLive(task:)` gives a `LiveLine`, which is never carried over to the next one: it takes the unlock window. `openTerminal(of:)` gives an `OpenTerminal`, the same for a shell.
- **Decisions.** `challenge` fetches the content to show with its hash; `Challenge` refuses content whose bytes don't have that hash. `decide` signs what was shown and gets a fresh challenge when the first is older than 90 seconds, refusing if the content is no longer the same.
- **Addresses.** The relay and the push gateway come from the signed file on agetor.dev (`RemoteConfig`, `Addresses`; the format is `packages/remote-protocol/src/remote-config.ts`), checked against public keys built into the app, also when it is read back from the phone. An older file never replaces a newer one. `Pairing` refuses a code that names another relay before it connects. The file may name relays from before that Agetor still runs; when the Mac isn't at the current one, the app looks for it there.

## Behind the screens

- **One `MacModel` for each Mac on screen.** It owns what the inbox and the board show, reads it again when the Mac says that something changed, and keeps the last of it for a start without a connection. `TaskModel` follows one task; `DecisionModel` is one thing to approve.
- **The Mac decides, the app shows.** What a phone may do arrives with the data: `phone` on a task (its mode in words, whether it runs without asking), `phoneAnswer` on a card's choices. The app has no copy of those rules.
- **A decision shows `DecisionContent` and nothing else** as the thing to approve: it is built from the bytes that are signed. What an agent wrote is set apart from what Agetor knows, and characters that hide or reorder text are made visible (`ReadableText`).
- **Every refusal has words** in `Problem`. After a refused decision the content is loaded again, because its challenge is used up.

## The screens

- **One layout.** `MainView` is a split view, which iOS draws as one column where there is no room for two. Nothing asks what device it runs on. `Place` holds where the user is in a window (list, task, step, sheet, scroll position), outside the views that a change of size builds anew.
- **The words say "computer", the code says `Mac`.** A phone pairs with Agetor on macOS, Windows and Linux, and does not know which it is.
- **What an agent wrote stands in an `AgentBox`**, and what Agetor knows of the task (`FactsView`) above it. Text that comes from the Mac goes through `.visible` or `MarkdownText` before it is drawn.
- **An orchestrator's chat leaves out its tool calls**, as on the desktop ([crew-lead.md](crew-lead.md#the-chat)). Settings → **Show the orchestrator's tool calls** brings them back: a setting of the phone (`AppModel.showsToolCalls`), for all of its computers. The phone keeps every row, and `TaskModel.rows` is what the screen draws; reading older history goes on, page after page, until a row shows. Calls that are for the user stay, by their names (`toolsForTheUser`, a copy of `TOOLS_FOR_THE_USER` that a test compares), so rows from an older Mac do too. The Mac marks in `projection.ts` a reply without the tools it asks for (`tool-block`) and news that only answers those (`answers`).
- **`DecisionSheet`** draws `DecisionContent` and enables its button when the end of it was on screen. The buttons are below the text and not over it, so that nothing counts as seen that they hide. Text wraps everywhere: nothing hides to the side. For what an orchestrator wants to do, and for going on after a failure, it shows the words first and every field that is signed under **All of its details**.
- **`Cover`** hides each window while it is not in front, except behind the prompt of Face ID. It goes only after `AppModel.returned()` has decided about the lock, so a locked app never shows what was on screen.
- **Managing** stands in one panel over the lists (`Panel`, `App/Manage/`). What the user types is in a form of `AgetorFeatures` (`TaskForm`, `ProjectForm`, `PipelineForm`, `AgentForm`), which `Place` holds, so it outlives the lock. A form is saved with a button, never while typing.
  - **A form sends what the user changed and nothing else**, after it looked that nobody changed that on the Mac meanwhile. A pipeline and an Agent are saved whole, so those check `updatedAt`. What is already there counts as saved: the answer to an earlier try was lost. A new project also says how its tasks start, as the form showed it.
  - **A form that is read again** (after another screen of it, or the lock) takes what is new on the Mac and keeps each field that the user changed together with what it was before, so that a change of somebody else's to that field still stops the save.
  - **A sheet's view has the identity of what it shows** (`.id`), and a row finds its place in a form by id, never by index (`ForEach($…)`). A panel that opens while another one closes otherwise takes over its rows, and an index that the new form doesn't have ends the app.
  - **A closed Face ID prompt is no success and no problem.** What saves gives back whether it did, and a screen closes on that alone.
  - **`PipelineForm` keeps the JSON it got** of the graph, each step and each way between them, and writes over the fields that it knows. The places on the desktop's canvas and what a newer Mac added survive.
  - **What isn't offered isn't shown.** `mac.offers("POST /tasks")` says whether the Mac takes a call from this phone: it lists the routes when a session starts, by the phone's level and its own version.
  - **`Once`** sends a change again under the same `idem` key after a lost answer, so a new task is made once.
- **Who does a task** (`WorkerEditor`): the account, model and effort under the title of a chat are a button, and the menu has the same. A task waits for its turn to end first, as on the Mac, and one that an Agent does has nothing to choose. For an orchestrator the button opens "Who leads" (`LeadEditor`), which the Mac takes at any time.
- **A chat follows its end** until the user leaves it, by scrolling or by opening something long in it (`ChatFollow`, which `ChatScreen` asks whether to scroll). Setting `scrollPosition(id:)` to the end isn't enough: it is the end already, so nothing moves when rows come after it. What Agetor puts in front of the user's words (the project brief, an Agent's instructions) is folded.
- **The live view** (`App/Live/`, `LiveModel`) shows a task's browser and devices and lets the user use them. It opens from the task's menu when the phone may operate, covers the whole window (`Place.live`), and ends when the app leaves the screen. All of it is in [live-view.md](live-view.md#on-the-phone).
- **The terminal** (`App/Terminal/`, `TerminalModel`) is a shell of the computer in the folder of a task or a project, for a phone that may do everything (`Place.canUseTerminals`): [phone-terminal.md](phone-terminal.md#on-the-phone).
- **Dictation** writes what the user says into a text field: [below](#dictation).
- **The demo** (`DemoMac`, with `DemoSetup` for its projects, pipelines, Agents and accounts) is a `MacClient` on the phone with a store of its own. The UI tests walk through it and keep a picture of every screen, which the iOS workflow uploads as `pictures`.
- **Test seams** (`Seam`) are in debug builds only: `-demo`, `-clean` (nothing kept from the last start), `-relay <address>`, `-pairing-code <text>` `-device <json>` (a Mac that is paired already) and `-still` (nothing moves without an end). Their keys are in memory. `App-Info-Debug.plist` lets a debug build alone reach a relay on this computer; a change to one of the two files is a change to both.

## The look

`App/Style/` holds it, and a screen takes its colors, cards and motion from there, never a color of its own.

- **Colors** (`Palette.swift`). Everything stands on `canvas`, in a `card`, with an `inset` for what is set into one. Five tones each say one thing: `asks` (waits for the user), `works`, `shows` (ready for a look), `good`, `bad`. Each is readable (4.5:1) also on a tint of its `Tone`, which has a brighter light for what is under and around the words. `steel`, the logo's blue, is for what the user does or wrote; `amber` is for what waits.
- **The wide letters** (`Font.place`, `Font.part`) are for names of places in the app, never for what somebody wrote.
- **`Orbit`** is the ring of the logo as an instrument: a dot for each task that works, and it glows while something waits.
  `Emblem` has the logo in it, for the welcome, the lock and the pairing, and `Waiting` says under it what is being read or opened.
- **Forms** are a `CardForm`, lists of settings and choices a `CardRows`, and lists whose rows are cards of their own take `.cardList()` and `.bareRow()`. A field on a card is `.dictates(into:)` first and then `.field()`, so that the microphone is inside of it.
- **Motion** (`Motion.swift`) says that something happened: a row comes in, a message arrives, a button gives way. What moves without an end (`Beam`, `Spinner`, `Orbit`) does so only while an agent works and `isLively` is true. That is off for Reduce Motion, in Low Power Mode, and while the window is not in front.
- **`Dock`** changes between the inbox, the board and the projects. It is glass from iOS 26 on and a material before that.
- **In a chat** the lines about what an agent did are joined to one that opens; what it wrote and what waits for an answer never are.
- **The seam `-still`** ends all endless motion, because a UI test waits for a screen that is at rest.

## Dictation

`.dictates(into:)` (`App/Parts/DictationField.swift`) puts a microphone beside a text field. The message field, the answers and comments, and every field for longer text have it. Names, titles, numbers, addresses, the filter and the editor of a plan don't.

- **Nothing that is said leaves the phone.** `PhoneSpeech` uses Apple's `SpeechAnalyzer`, which works on the phone only; Agetor's own servers, the computer and Apple get no sound, and none is kept. What it may load from Apple is the model of a language, once. The older `SFSpeechRecognizer` can send sound to Apple, so nothing uses it.
- **iOS 26 and later.** On an older iOS, and where Apple offers no language, there is no microphone (`Dictation.isAvailable`); the one of the keyboard still works there.
- **Two transcribers.** `SpeechTranscriber` where it knows the language and the phone can run it, else `DictationTranscriber`, which knows more languages and gets a list of words that people say to coding agents.
- **The microphone starts before the transcriber is ready** and what it hears waits, so the first words aren't lost. "Listening" shows when it is on, never earlier.
- **`Dictation` runs one recording at a time.** The words appear at the end of the field while the user speaks and are replaced as they get better. Typing meanwhile ends the recording and keeps the text as it is.
- **A button that sends or saves a field** is an `AsyncButton(sendsText: true)`: it ends the recording, waits for the last words and then does its work. When words may be missing (`cutOff`), it does nothing and the field says so.
- **It ends** with a tap, when the field or the app leaves the screen, when a sheet covers it (`.endsDictation()` on what the sheet shows), when a call comes in, and after 10 minutes.
- **The language** is the first one of the phone that can be written down, or the one chosen in the settings (`Dictation.match`).
- **In a test** `Seam` brings somebody who always says the same: a simulator can't listen. What `PhoneSpeech` and `Microphone` do is checked on a phone only.

## Dictation

`.dictates(into:)` (`App/Parts/DictationField.swift`) puts a microphone beside a text field. The message field, the answers and comments, and every field for longer text have it. Names, titles, numbers, addresses, the filter and the editor of a plan don't.

- **Nothing that is said leaves the phone.** `PhoneSpeech` uses Apple's `SpeechAnalyzer`, which works on the phone only; Agetor's own servers, the computer and Apple get no sound, and none is kept. What it may load from Apple is the model of a language, once. The older `SFSpeechRecognizer` can send sound to Apple, so nothing uses it.
- **iOS 26 and later.** On an older iOS, and where Apple offers no language, there is no microphone (`Dictation.isAvailable`); the one of the keyboard still works there.
- **Two transcribers.** `SpeechTranscriber` where it knows the language and the phone can run it, else `DictationTranscriber`, which knows more languages and gets a list of words that people say to coding agents.
- **The microphone starts before the transcriber is ready** and what it hears waits, so the first words aren't lost. "Listening" shows when it is on, never earlier.
- **`Dictation` runs one recording at a time.** The words appear at the end of the field while the user speaks and are replaced as they get better. Typing meanwhile ends the recording and keeps the text as it is.
- **A button that sends or saves a field** is an `AsyncButton(sendsText: true)`: it ends the recording, waits for the last words and then does its work. When words may be missing (`cutOff`), it does nothing and the field says so.
- **It ends** with a tap, when the field or the app leaves the screen, when a sheet covers it (`.endsDictation()` on what the sheet shows), when a call comes in, and after 10 minutes.
- **The language** is the first one of the phone that can be written down, or the one chosen in the settings (`Dictation.match`).
- **In a test** `Seam` brings somebody who always says the same: a simulator can't listen. What `PhoneSpeech` and `Microphone` do is checked on a phone only.

## Notifications

The contract with the push gateway is `docs/specs/push-gateway-contract.md`.

- **The permission.** `Notifications` knows it. The inbox first says what notifications are for, because iOS asks only once; after a no it says that they are off. Without a gateway address the app asks for nothing.
- **One registration for each Mac**, made while that Mac is connected. The Mac gets it first and the keychain after, so a registration that the phone holds is one that the Mac knows. `settle()` brings everything up to date and runs at every start, new token and new session: whatever failed is tried again there. A registration is renewed every week, which is also how the phone finds out that the gateway deleted it.
- **Forgetting a Mac** removes its notifications from the list of iOS, then its registration. When the gateway can't be reached, the registration alone stays in the keychain until it can.
- **The extension** has the push keys and nothing else. `ReceivedPush` tries each of them. If none opens the push, the general text stays.
- **The app opens the sealed part again** when a notification is tapped or arrives, and never takes the extension's word for which Mac or task it is about. The Mac on screen gets no banners; when its lists are read, the notifications of tasks that don't wait any more go.
- There is no App Group: the keychain group with the push keys is all that the app and the extension share.

## What the phone keeps

- **Keys** (`Keyring`). Each paired Mac has three of its own, made at the pairing and saved only when it is complete. The two signing keys are made in the Secure Enclave (`EnclaveKeys`); the keychain holds what the Enclave wrapped, which works on this phone only. The approve key needs the faces or fingers that were set up at the pairing and has no passcode fallback; when they change it stops signing, which `MacRecord.canApprove` tells from what iOS says about them. `SoftwareKeys` is for tests, the demo and debug builds.
- **Keychain** (`Keychain`). Every item names its access group: without one a new item goes into the first group of the entitlements. Items are this-device-only and open while the phone is unlocked; the push key alone opens from the first unlock on, because a notification has to be read on a locked phone.
- **The database** (`Store`) has complete file protection, is in no backup, and overwrites what it deletes. It holds the paired Macs, the last inbox and board, unsent text, and what was read of the 20 tasks that were opened last, 50 MB at most.
- **Starting clean.** iOS keeps keychain items when an app is deleted. When the database isn't there, everything in the keychain goes before anything else happens. The same when the database is damaged: without it nobody knows which Mac a key is for.
- **Forgetting a Mac** is `Notifications.forget`, `Keyring.forget` and `Store.forget`, in this order; `AppModel` calls them.

## Releasing

`.github/workflows/release-companion.yml` runs for a tag `companion-v1.2.3` (the Release configuration) or `companion-v1.2.3-staging` (Staging, for internal testers only), builds the app and uploads it to TestFlight. The version is the tag's and the build number the run's. It refuses a build that holds a test seam. It takes the packages of others at exactly the versions in the project's `Package.resolved`; to change one, change `Packages/Package.swift`, let Xcode resolve it and commit the file.

The tag must be on a commit of `main` or `v2`.

- **`scripts/archive.sh`** archives without a certificate or an account, and checks that the build has no test seam and may not use plain HTTP. The archive is signed ad hoc, because the export takes the entitlements from it. It runs before the key is on the machine, and for every pull request.
- **The export signs.** It uses the GitHub environment `companion-stores`, with a required reviewer: the secrets `APP_STORE_KEY_P8`, `APP_STORE_KEY_ID` and `APP_STORE_ISSUER_ID`, and the variable `APPLE_TEAM_ID`. Apple makes the certificate and the profiles for each build (cloud signing), so none is stored. From what others report, cloud signing for the App Store fails with "Cloud signing permission error" unless the key's role is Admin; Apple's documentation doesn't say so.
- **`scripts/check-entitlements.sh`** then checks that the signed app kept its keychain groups and its notifications, before a second export uploads it.
- **`KEYCHAIN_PREFIX`**, the team with a dot, stands in front of the keychain groups. Xcode's own `AppIdentifierPrefix` is empty in an archive without a profile, and the names in the Info.plist are fixed there.
- **`ITSAppUsesNonExemptEncryption` is NO** in both Info.plists, so App Store Connect doesn't ask about each build, and `archive.sh` checks it. Apple's rule is NO for an app that, with everything it links, uses only the encryption of the operating system: the app uses CryptoKit, Security, URLSession and the system's SQLite, and the packages of others (swift-markdown, swift-cmark) have none. Whoever adds a package or code that encrypts by itself answers the question again.

A new version of the app goes from TestFlight to the App Store by hand. To take one back, pause its phased release and ship a fix.

## Checks

`.github/workflows/ios.yml` runs when `apps/ios/`, the protocol package or the workflow changes, on GitHub's `xcode-27` machines: the library tests on the Mac itself, the session code against a real core, the archive of a release and its checks, and the UI tests in a simulator. The drift test runs with the protocol package's own tests in CI.

**Against a real core.** `CoreTests` are off unless `src/bun/remote/it/companion-host.ts` starts them. It runs the headless core with fake agents and the local test relay, plays the Mac's pairing window, and gives the tests a paired phone of each level but the lowest:

```bash
bun src/bun/remote/it/companion-host.ts swift test --package-path apps/ios/Packages --filter AgetorSessionTests.CoreTests
```

`ManageCoreTests` is the same for the forms: it makes, changes and deletes one of everything. It runs by itself, because the other one restarts the core.

**Pictures of every screen.** Each run of the UI tests keeps pictures of the main screens. For all of them, write `[screens]` in the text of the pull request before a push: two more jobs then go through the app on an iPhone and an iPad (`ScreenTests`, with the demo that `-demo-full` fills in `DemoFull.swift`, and only in a debug build), the iPhone also in the dark, and keep the pictures as an artifact and, smaller, in the log.

**When a UI test times out**, look at the step "What the app and the machine were busy with" first. `scripts/watch.sh` runs beside the tests: it writes the load of the machine every minute, and what the main thread of the app does whenever the app keeps a core busy for 20 seconds. No such entry means that the machine was slow, not that the app hung. A simulator that just started keeps the machine busy for minutes, so `scripts/settle.sh` waits before the tests until the load is down, ten minutes at most. When the app itself ended, "Crashes in the log" (`scripts/crashes.sh`) has the reason, the thread that did it and the main thread. `XPC_EXIT_REASON_SIGTERM_TIMEOUT` there means that the system asked the app to end and it didn't in time: look at the main thread.

The UI tests have `CoreTests` too: the app in a simulator pairs with that core and answers a question of a real task there. The same script starts them, around `xcodebuild test-without-building`.

Without a Mac, the libraries also build with the Swift toolchain on Linux when `CryptoKit` is replaced by `Crypto` from Apple's `swift-crypto`, which has the same interface. That is a quick check while writing, not a supported platform.
