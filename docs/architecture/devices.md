# Phones and tablets in the app

A tab of [the browser panel](browser.md) can have a phone or a tablet in place of a page: a simulator of Xcode's or an Android emulator that runs on this computer. The user sees its live picture, taps, types and turns it, beside the task that builds the app. There is no second panel: a device is a tab, with the owner, the order and the line of any other tab.

| Part | Code |
|---|---|
| What a device is, for both sides | `src/shared/device.ts` |
| Which there are, who uses them, starting and ending | `src/bun/devices/devices.ts` |
| What a screen can do, the wheel as a finger, one thing after the other | `src/bun/devices/screen.ts` |
| Google's tools and the devices made in them | `src/bun/devices/android-sdk.ts` |
| One that runs: started, set and ended | `src/bun/devices/running.ts`, `android-device.ts`, `ios-device.ts` |
| Running an emulator | `src/bun/devices/emulator.ts` |
| Android devices that start empty | `src/bun/devices/fresh-avd.ts` |
| Its line, gRPC and protocol buffers, and its shell | `src/bun/devices/grpc.ts`, `adb-shell.ts` |
| Its picture, touches and keys | `src/bun/devices/android-screen.ts` |
| Xcode's simulators | `src/bun/devices/simctl.ts` |
| serve-sim, which shows one | `src/bun/devices/serve-sim.ts` |
| Its picture, touches and keys | `src/bun/devices/ios-screen.ts`, `hid.ts` |
| What is on a screen, and pointing at it | `src/bun/devices/parts.ts`, `glass.ts` |
| Getting serve-sim and agent-device | `src/bun/devices/tools.ts` |
| Which device a task gets, for its agent and its tests | `src/bun/devices/pick.ts` |
| What agents do on one | `src/shared/device-tools.ts`, `src/bun/devices/agent-tools.ts`, `agent-screen.ts`, `agent-device.ts`; with the browser's tools `src/bun/browser/agent-common.ts` |
| A device in a tab | `src/bun/browser/tabs.ts` (`TabDevice`), migration 126 (`browser_tabs.device`) |
| The panel | `components/browser/Devices.tsx`, `DeviceSettings.tsx`, `BrowserPanel.tsx`, `PageView.tsx` (`fitDevice`) |

## Which there are

A new tab lists the devices under the address field (`findDevices`, asked with `devices` each time the page is shown), one part for each system this computer can have. Where something is missing the list says what, and where to get it. **Agetor installs none of it**: Xcode or an SDK is many gigabytes, has a license of its own, and belongs to the user's other tools too. The exceptions are two small programs of third parties, and only when the user asks for it ([the tools](#the-tools)).

A device is named by its system and what the system's own tools call it (`DeviceId`, like `android:Pixel_9`, or `ios:` with a simulator's id). The tab keeps that with its name and version, so that it still says what it was when the device is gone.

## A device in a tab

`Tab.device` is what a page is for other tabs. It has a `DeviceScreen` while somebody uses it, and none while it sleeps.

- **It starts when somebody looks at the tab** (`wakeDevice`), and says that the first start can take a minute or two. Its first picture comes before its system has started, so the user sees it start.
- **It ends a minute after the last tab let go of it** (`closeScreen`): when the tab is closed, or nobody looked at it for an hour (but not a fresh one), or its task is archived or deleted. With the app they all end.
- **One that ran before is used as it is, and never ended by Agetor**. It may be the user's own work.
- **One that can't start says why** in the tab, in the words of its own tools, and waits for **Try again**: a start is too long to be tried again with every change of the panel's size.
- **A tab can get another device** in its picker, as a page can get another profile.
- **A task that comes back to its device** may find that another task has it by now. Its agent then gets a fresh one instead of tapping into the other's work (`AgentDevice.isLost`, `deviceToOpen`).
- **One that is closed or archived while it still starts** ends as soon as it is there.

### A project's own

A project can have a default device for each system (`Crew.devices`): it is first in the list and marked there. The user sets it in the device's picker, and a task of the project uses the same. It is only a device's id, so a device that is gone is simply not marked any more.

### Fresh ones

**Fresh** beside a device, or in its picker, opens one like it with nothing on it: the same model and system, without the apps, accounts and files. Each tab that asks for one gets its own (`DeviceUse.user`), and it is deleted when its tab is closed or gets another device. Nobody else sees it, and it is in no list.

- **iOS**: `simctl create` with the model and the system. It is written down as fresh, so that the next core deletes what a crash left.
- **Android** (`makeFreshAvd`): a folder of its own in `<dataDir>/devices/fresh/`, with the settings of the other one and the data its system starts out with, and nothing else. The emulator is told to look there (`ANDROID_AVD_HOME`) and to keep no state. Its files are deleted when its program has ended, or at the next start of the app.

### How it is set

The button beside the picker sets what an app has to look right with: dark mode, the size of the text (four steps, of those each system has) and where the device is, as latitude and longitude. The tab asks the device with an empty `set` and shows what it answers (`DeviceSettings`), because its own settings can change it too; only the location can't be asked, and is what Agetor said last. On Android that is `cmd uimode`, `font_scale` and the emulator's `setGps`; on iOS it is `simctl ui` and `simctl location`. What is set stays on the device, as if it was set in its own settings.

### How many

The page of a new tab says how many run for Agetor, and has a limit for them (the preference `deviceLimit`, none by default). At the limit, one that nobody uses any more is ended first; if there is none, the tab says so and nothing is started. Those the user runs without Agetor do not count.

A device has its accounts itself. A tab with one has `DEVICE_PROFILE` in place of a profile, and what is done to profiles leaves it alone.

### Points

The panel, the messages and what is told about a device count in **points**, the measure its apps are laid out in (Android's dp, Apple's pt), and not in the pixels of its glass. A `BrowserTab.size` is therefore a phone's 412 × 915. The picture of an Android device is as sharp as the panel draws it (`pixelsFor`) and no larger; that of an iPhone always has all its pixels.

The wheel is a finger (`WheelFinger`): it goes down where the pointer is, follows the wheel and is lifted when that stands still. What is done on a device is done one after the other (`InTurn`); of moves that wait only the newest is sent.

## Android

`findAndroidSdk` looks where `ANDROID_HOME` says, then where Android Studio and the usual installers put it, then beside an `adb` on the `PATH`. It needs `emulator` and `adb`. The devices are the user's own virtual devices (`listAvds`, from their `.ini` files); watches, televisions and cars are left out.

**Agetor speaks to the emulator itself** over the gRPC line every emulator has (`EmulatorController`), and not through the screen of a program: `streamScreenshot` for the picture, `sendTouch`, the clipboard and the sensors that say how it is held. `grpc.ts` has the little of gRPC and protocol buffers that takes, over `node:http2`; there is no generated code and no package for it.

- **It is found by the file it writes** for that purpose (`pid_<n>.ini`, `announceFolders`), which has the port and the token of its line. A file that a crash left behind names a port at which nobody answers, and is passed over, after ten seconds: one that is just ending looks the same (`patience.leftMs`). The process id in its name is never used.
- **The line is on the loopback and asks for the token** (`-grpc-use-token`) for each call. The token is the emulator's own, in a file only the user can read. It is not logged.
- **It starts without a window** (`emulatorArgs`): hidden, so that it still draws with the graphics card, and with none at all on a Linux without a desktop. It has no sound.
- **None is left behind.** `-idle-grpc-timeout` has the emulator end by itself when nobody spoke to it for five minutes, which happens only when the core is gone: while it runs, the core asks after it every minute (`keep`). So a crash needs no list of processes to end, and none is ever signalled.
- **One that is slow to say it is there** is waited for a minute (`patience.startMs`). If it comes later, the next one who wants the device gets it, and otherwise it is ended (`endLate`).
- **It ends properly** (`setVmState`), which keeps its state for a faster start the next time. Until its program is gone the same device isn't started again (`ending`), because the emulator refuses two of one device.
- **What it says when it doesn't start** goes to `<dataDir>/devices/<name>.log`, from which `whyNot` takes the line that counts.
- **Turned on its side**, its picture comes turned, but a touch is still counted from the top left of the upright glass (`onGlass`).
- **Handwriting is turned off on it** (`stylus_handwriting_enabled`) once it has started. Android takes the touches of the emulator's line for those of a pen, and a pen that taps a field opens a lesson in handwriting over the app, which gets what is typed.
- **Keys go through its shell** (`input`), over one `adb shell` that stays open (`AdbShell`). The line has `sendKey`, but a device that was made without a keyboard (`hw.keyboard=no`) says yes to that and does nothing. A key takes about a tenth of a second, so letters that wait are typed together (`InTurn.type`).
- **Typing:** plain letters are typed; anything else, and long text, goes over the clipboard and is pasted. Escape is Back, and Cmd or Ctrl with a letter is Ctrl with it.
- **Android Studio starts its own emulators another way**, with keys in place of the token. Agetor says so, and does not use them (`Announced.locked`, `LockedEmulator`). One that was started from a command line without a flag for it announces both (seen with emulator 37.3): Agetor shows it in a tab, its own window stays, and Agetor never ends it.
- **A device that was made without naming a phone** has 320 by 640 pixels, which its file may leave out (`avdFrom`). So it comes after the phones in the list, and isn't what an agent or a test gets that names none.
- **A dark screen** sends an empty picture. The next tap wakes it.

## iOS

Only on a Mac (`isMac`). The devices are the simulators Xcode has (`simctl list`), iPhones and iPads, those that run first and then the newest system first. Xcode starts and ends them (`simctl boot`, `shutdown`), and gives nobody their picture or a way to touch them. That is **serve-sim**'s part, an open source program (Apache 2.0): one runs for each simulator that is used, with Agetor's own Bun, and all its tabs share it (`SimServer`).

- **It answers on the loopback only**, at a port that was free, without its own page (`--no-preview`). It refuses what comes from a web page or another computer, and runs no commands, which would take a flag Agetor doesn't give. It has no password: a program of the same user could use the simulator through it, as it could with `simctl` itself.
- **It speaks once the system of the simulator runs**, so the first picture of an iPhone comes later than that of an Android device. The first start of one takes a minute or two on a slow Mac. serve-sim itself gives up after two and a half, and is then started again until five have gone by (`serveSimulator`).
- **The picture is MJPEG** (`partReader`) and always as if the device stood upright. How it is held comes over its other line, and the frame says how far the panel has to turn it (`BrowserFrame.turn`). A touch is counted on the upright glass, too (`onUprightGlass`).
- **A finger that starts at the lower edge** takes the bar there, and with it leaves the app (`HOME_BAR`).
- **Keys are those of an American keyboard** (`hid.ts`), with the accents and signs it has with Option as on a Mac. What it lacks, and long text, goes over the clipboard and is pasted with Cmd+V, where iOS can put a space between that and the word before it, as it does for a person who pastes. The clipboard is reached with `devicectl`, and with `simctl` where that can't do it: since iOS 27 `simctl pbcopy` says yes and does nothing, so what was put there is read again before it is pasted (`setClipboard`).
- **A point** is what the model's own profile in Xcode says (`scaleOf`).
- **Without its live picture it still works** (`StillScreen`). serve-sim builds on parts of Xcode that Apple doesn't document, and a new Xcode can change them. When it doesn't start, the panel shows a picture from `simctl` about every second and says so, and the user can't tap in it. Agents go on, because agent-device taps through Apple's own test system.
- **None is left behind.** A simulator goes on without the program that started it, so those Agetor starts are written down in `<dataDir>/devices/simulators.json`, and the next core ends what a crash left (`endLeftDevices`). It ends them by their id, through Xcode, and no others. Each is written down with the moment Xcode says it was started: one that was started again since is the user's, and stays. So does one the user started in the moment Agetor wanted to.

### The tools

serve-sim is not part of Agetor, and neither is [agent-device](#agents). The first iPhone somebody opens says what is missing and has a button for it (`ToolOffer`), and the first agent that needs one makes a card that asks; nothing is fetched before that. `downloadTool` gets the packages of `TOOL_PACKS` from npm's registry, at versions Agetor fixes, compares their checksums, unpacks them itself (`tar-read.ts`) into `<dataDir>/devices/tools/<name>-<version>/`, and runs no script of theirs. A new version is a change of that table, after the Devices workflow ran with it.

## Comments

The user points at a part of an app and writes to the agent about it, as [on a page](browser.md#comments): with the same button, bubble, box and arrow keys (`PageComment`), and in the same `<page_comment>` block. Here it names the device and the app in place of an address (`PageSpot.device`, `app`).

- **What is there** is what the system tells those who can't see it (`DeviceScreen.parts`): `uiautomator dump` on Android, and on iOS what serve-sim asks the simulator (`/ax`). Each part has its kind, what it says, the name its developer gave it, its state and its place (`Part`). Reading it takes Android a second or two, so while the pointer moves the last answer counts (`PartPointer`), and it is read again for what is picked. Scrolling throws it away.
- **What is told**: the part in a few words, its name in the code (`resource-id`, `accessibilityIdentifier`), its kind as the system calls it, its state, what it is in and its box; for an area, what shows in it. A row or a button without words of its own is named after those in it.
- **An app that says nothing about itself**, as games do, still takes a comment: on the place, with the picture.
- **Its picture** is the one the panel shows, whole and with a line around the part, kept from the moment it was picked (`PageHandle.still`).
- **What is typed in a field is never told, and is painted over in the picture** (`BrowserPicked.hide`).
- **An iPhone app counts from its own top left**, and not every app turns with the device. `iosParts` sees that in the size the app gives, and turns the boxes. For an app that lies across on a device that stands, it can't tell the side, and takes the app for one that says nothing. serve-sim itself leaves out some parts of a web page that lies on its side: a comment there is about the whole screen. Taps are not concerned, and agents read the screen another way.

## Agents

Tasks with [the browser's tools](browser.md#agents) have those of devices too, while this computer can have any (`agentsMayUseDevices`, `hasDevices`: Google's tools are enough, because an agent can make the first device itself): on the same server, with the same switch in the settings, on an Agent and on a step. Every start of a task asks for that, so `hasDevices` only looks at the files of the devices and never asks Xcode, whose first answer can take a minute. They are `device_open`, `device_look`, `device_act` and `device_record`, and for the steps of a pipeline `device_comment` (`DEVICE_TOOLS`).

**The work is done by agent-device**, an open source program (MIT) that reads a screen as text and taps by name. Agetor runs its command line for each step (`agent-device.ts`); a process it leaves behind holds the devices, ends by itself after some minutes, and is told to end with the app.

- **A device of an agent is a tab of its task** (`openAgentDevice`), so the user sees what it does, and can do something there too. It starts, ends and is counted like any other.
- **They are for its shell, too.** An emulator an agent starts in its shell opens a window over what the user does, and `device_open` for it afterwards adds a tab but leaves the window. So the server tells the agent when it connects to start devices with `device_open`, and to use `emulator -no-window` for what that can't do (`DEVICE_INSTRUCTIONS`; Claude Code shows only the names of the tools until the agent looks for one). A device is also found by the name `avdmanager` or `simctl` has for it (`isNamed`), and the answer has its serial or id for adb, Gradle and the like. Without an app or a link `device_open` only needs the system's own tools: nothing is asked and nothing it can't do holds that answer back (`openBare`). For an emulator that runs already and can't be used, and at the user's limit, the agent is told what it can do (`start`). Nothing keeps an agent from starting one in its shell all the same.
- **It stays on while the agent's turn goes on** (`stayOn`): what an agent does in its shell isn't seen, and its tab would fall asleep after an hour.
- **One device, one task.** An agent that names no device gets the one that is open, then the project's own, then the first there is. If another task has that one, it gets a [fresh](#fresh-ones) one like it and is told so (`isDeviceTaken`).
- **A screen in words** (`linesOf`): one part on a line, with a name such as `e12`. What only holds other parts, the clock of the phone and the keys of its keyboard are left out; what is in a password field is not told. A name is of that one answer. After the first step a part is looked for by its name in the code or its words, if only one has them (`targetOf`), so that a tap never lands on what took its place. agent-device doesn't find an empty field by its hint: it is then looked for in a new reading of the screen (`shownAs`). A part that something lies over, or that still moves after a turn, is refused by agent-device before it taps; Agetor tries again for three seconds (`onceFree`). On an iPhone on its side agent-device looks for what a tap would reach at the wrong place and refuses every time, so there the middle of the part is tapped instead (`middleOf`); what lies over a part in the screen's own words still refuses.
- **What an app says is marked as its words** and not an instruction (`fenced`), the screen as well as the log.
- **The log is the app's own** (`app-log.ts`): its last 100 lines, from the file agent-device keeps, whose own `logs read` begins at the oldest line. In an iPhone app the parts of the system write there too, and Apple's test system so much that nothing else would be seen. Of them only faults, failed requests and what ended the app are kept, and of the test system nothing. What an app only `print`s is in no log of iOS.
- **Places are told in percent of the screen**, for what has no name, and turned into what the system counts in (`RunningDevice.perPoint`).
- **A step that fails ends the list**, and says why and what is on the screen. A part that isn't there yet is waited for, for five seconds.
- **Slow things answer in time** (`patiently`): some harnesses give up on a tool after a minute, and a first start can take longer. After 40 seconds the answer says what is going on, and the same call again waits on.
- **Pictures, videos and comments** are those of the browser: the same cards, folder and files, before and after, and in light, dark and each text size (which are set for the picture and set back). `devices` puts an iPhone and an Android phone side by side. A video is made by the system's own recorder, ends with the agent's turn at the latest, and has at most 170 seconds.
- **On iOS the taps go through Apple's own test system**, with a small app Xcode builds once for each version (`readyFor`). It takes some minutes and stays in the tool's own folder, in `.tmp/runner`. agent-device would fetch a finished one; Agetor names the folder, so it doesn't. In any other folder agent-device refuses to make the app again when something is wrong with it. On a slow Mac it may not be up in the time agent-device gives it: what then never reached it is asked again, twice (`isUntold`). agent-device tells that by the errors of Node's `fetch`, which the Bun in the Mac app words in its own way, so it is started with a few lines that say them as Node does (`node-fetch.ts`, through `BUN_OPTIONS`; not in a data folder with a space in its path). A new version of a tool takes the place of the old one, with what was built (`downloadTool`).
- **The process behind it ends when nobody needs it for some minutes.** The next command starts it again and opens the same app, which goes on where it was (`handOf`).
- **It keeps to itself**: its state is in `<dataDir>/devices/agent-device`, and only its notes of who has which device are in the user's `~/.agent-device`, where one the user runs looks for them. It looks for no updates, and it doesn't read the `agent-device.json` of a repository. What is typed in a field in place of what was there goes to it on stdin and not as an argument.

## Tests of a phone app

A project's end-to-end tests with e2e's mobile engine run on the device in the task's tab: [browser.md](browser.md#tests-of-the-project). Tests with Maestro or XCUITest are a command an agent runs in its shell.

## The panel

In a tab with a device the toolbar has the device's picker and the buttons of its case (`DeviceBar`, `buttonsOf`) in place of the address. The device lies in the middle of the panel, whole and never larger than it is. The keyboard goes to it as to a page; Cmd/Ctrl+L leaves it for the picker. `PageComment` counts in the points of the device, however small it is drawn (`fit`). On the iPhone app a device is shown and used through [the live view](live-view.md).

## Tests

`src/bun/devices/{android,ios,agent-tools}.test.ts` and `e2e/devices.spec.ts` use stand-ins for Google's tools, for `xcrun`, for serve-sim and for agent-device (`src/test-devices.ts`, `src/bun/fixtures/devices/`), which speak the same protocols, show a red button that turns green, and write down what is done to them. `AGETOR_XCRUN_BIN` puts the one for `xcrun` in place, under `NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1` only; with it a Linux has iPhones too. There are none for Windows, where they can't be scripts.

`src/bun/devices/real-android.test.ts` and `real-ios.test.ts` are the same with real ones. They run in the **Devices** workflow (`.github/workflows/devices.yml`) for changes to this code, on machines of GitHub's, and by hand with `AGETOR_REAL_ANDROID=<name>` or `AGETOR_REAL_IOS=<name>`. `real-agent.test.ts` runs there for both, over the real agent-device, the real e2e and a small app that is built for it (`src/bun/fixtures/devices/app/`), with `AGETOR_REAL_AGENT=<android|ios>` and `AGETOR_REAL_APP=<file>`.
