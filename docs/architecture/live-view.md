# The live view: the browser and the devices on the phone

The Companion shows the tabs of a task or a project, web pages ([browser.md](browser.md)) and simulators ([devices.md](devices.md)) alike, and lets the user tap and type in them. A device is a tab of the same browser, so there is one live view for both. The computer's side is `src/bun/remote/live/`, the phone's is `LiveModel` and `App/Live/`.

It is one more panel over the same tabs. What the user does on the phone shows on the computer and the other way round, and an agent's tab is the tab the agent works in.

```
tabs.ts ── Panel (phone) ── LiveView ── Shrinker (a page in a Chrome of its own) ── session ── phone
```

## Who may do what

The tabs can be signed in to the user's accounts, so this is more than reading a task. The rules are in `live-session.ts` and nowhere else.

- **The level.** Looking and touching both need `operate`. A phone below it is refused (`level`), and its app shows no button.
- **The unlock window.** Opening the view needs it: one Face ID. So does everything the user does in it: a tap, a key, an address, another tab. When the ten minutes are over the picture stays, and the next thing done is refused (`unlock`) until the user unlocks again. No other tab comes by itself then either, not even the one an agent just opened (`mayTurn`): what the user could see when the window ended is all there is to see. Two things need no window: another size of the same tab, and lifting a finger that went down in time.
- **How often.** What makes the computer work (an address, a tab, a device, the list of them) counts as a request does; a touch doesn't.
- **What stays on the computer**, because the phone has no message for it: choosing a file for a page, trusting a certificate, profiles and which accounts a tab has, a Chrome window, downloading a program, the settings of a device, how many devices may run, copying out of a page, comments. A tab a test runs in can only be looked at and closed.
- **Addresses** are `http` and `https` alone (`addressFrom`), as in the panel.
- **It ends** with the session, and so with a revoke, Revoke all and Remote access off, when the relay says that the phone is gone, when the app leaves the screen, and when the task or project is deleted. A finger or a button that is down in a tab is lifted when that tab leaves the screen, whoever turned to another one. Closing is a removal and is never refused as busy.
- **The computer says so.** Opening raises `remote_action` (`live-opened`) with a toast and a notification, and the tab that a phone looks at has a phone beside its title for as long as it does.
- **The log** gets `live-open` with the task or project before anything is sent, `live-use` with the tab the first time something is done in it and then once in ten minutes, and `live-close`. What is typed, what a page shows and its address are in no log.
- **Nothing raises a right.** The view is no route, so it is in no HTTP scope. It carries keys to a page or a device, never to a terminal or an agent. A terminal is [another view](phone-terminal.md) with rules of its own.

What is left: whoever holds an unlocked phone within the ten minutes can use the accounts of those tabs, as with everything behind the unlock window; and a view that was opened goes on showing the tab until it is closed or the phone locks.

## The messages

They are in `packages/remote-protocol/src/messages.ts`, as strict as the others. The phone has its own few words, not those of the panel (`BrowserClientMessage`): a new one there reaches no phone by itself.

| From the phone | |
|---|---|
| `live-open {id, live, taskId}` | answered with `ok`. The computer finds the browser: that of the pipeline for a step, that of the project for its orchestrator. A session has one view: another one replaces it |
| `live-show {live, n, tab, width, height, scale, wide}` | the tab, and how large the phone draws it. `wide`: as large as on a computer |
| `live-drawn {live, n}` | picture `n` is on the screen |
| `live-act {live, act}` | one thing done. What is about the shown tab names it, and is dropped when an agent or the page has brought another one meanwhile: `tap`, `touch`, `scroll`, `text`, `key`, `press`, `go`, `open`, `move`, `close`, `answer`, `devices`, `device` |
| `live-close {live}` | |

| From the computer | |
|---|---|
| `live-state` | the tabs, `shows` (the `n` of the newest `live-show` it knows of), which tab is shown, what its page asks, whether a field has the cursor |
| `live-devices` | the answer to `devices` |
| `live-note` | something to say once |
| `live-picture` | a picture, or the part of it that changed |
| `live-over` | it ended, and why |
| `error` with `id` = `live` | an act was refused. One on a view that is closed gets `live-over` with `gone` |

**`live-picture` has bytes.** A message is JSON, and a picture as text in it would be a third larger, twice, because the envelope is base64 already. A type with `bytes` in `MESSAGES` is a JSON head, a line feed and then the raw bytes. Canonical JSON has no line feed, so the first one ends the head.

## Pictures

The relay lets 2 MB through in ten seconds, and the other messages need some of that.

- **`Shrinker`** is an empty page in the incognito Chrome, without any account, that takes each picture of the tab, turns it upright, and gives back what changed since the last one as a WebP. The Bun of the app has no picture functions on macOS and Linux, and this takes the work off the main thread. A blinking cursor costs a few hundred bytes in place of a whole picture.
- **Rough while it moves, sharp when it stands.** A large change is sent at half the size while more come. `SETTLE_MS` after the last one the rough parts are sent again as they are.
- **The phone sets the pace.** At most two pictures are under way and not drawn, and none is made while the session still has something to send. What came meanwhile is skipped, never queued. The same goes for `live-state`: a page can change its title without an end.
- **Without a Chrome** there are no pictures, for a device too, and the view says so.

## Sizes

- **A page is as large as the phone** (`wide` off), at two pixels for each point, so a site lays itself out for it. `wide` gives it `START_VIEW`, and the user zooms into the picture. The app starts wide in a tab that an agent opened, because the agent works in that size. When the phone leaves, the computer gives the page its `START_VIEW` back, or an agent would find it narrow.
- **The computer comes first.** While a panel there shows the same tab, the phone takes the page as it is. When that panel goes, the phone's size comes back (`viewer` in `tabs.ts`).
- Places are in the page's own pixels, or in the points of a device, from the top left of the picture as it is held.

## On the phone

`LiveLine` (`AgetorSession`) is the open view. It belongs to one session, so it ends with it, and the user opens it again with another Face ID. What the phone says goes through one stream in the order it was said: a finger that comes up before it went down is another thing.

`LiveModel` (`AgetorFeatures`) holds what is on the screen.

- **`LiveCanvas`** puts the parts together, away from the main thread. It takes WebP alone, and no picture that is larger than its part says. The Mac is told `live-drawn` for each one, also for one that isn't shown any more, or it would wait.
- **The user's choice counts until the Mac has it.** A state whose `shows` is older than the phone's last `live-show` tells of the tab before, so only its list of tabs is taken. After a refusal the last state counts again, with the last picture: nothing changed on the Mac, which therefore says nothing new.
- **Nothing is touched that isn't on the screen.** Until a tab has its picture, no finger does anything in it.
- **Without the unlock window** a touch asks for Face ID and is not done afterwards: the page may be another one by then. A bar over the picture says that it can only be looked at.
- **The keyboard** comes when a field gets the cursor within three seconds of the user's tap, never when an agent puts it there. The page keeps its size and moves up (`LiveFrame.lift`), so that what was tapped isn't covered.
- **Scrolling** is collected for 50 ms, and rolls on after the finger left (`fling`) until a finger comes down, and that finger does nothing else.

`LivePadView` (`App/Live/`) turns fingers into acts: on a page a tap, a scroll, and held down a drag; on a device the finger as it is; two fingers enlarge the picture on the phone alone. The rest of `App/Live/` is the screen around it: the bar with the ways through a page, the buttons of a device or the keys a phone's keyboard doesn't have, the tabs, and what a page asks. The words of a page stand under "The page says", and an address too long for its place is cut at the front, because its end says whose it is.

**What it can't do yet.** The keyboard is a `UIKeyInput`, so languages that compose their letters (Chinese, Japanese) can't be written with it, and it doesn't know that a field is for a password.

## Tests

- `src/bun/remote/live/live-view.test.ts` runs a view over a real Chrome and the stand-in for an iPhone simulator. `src/bun/remote/it/live.it.test.ts` goes from a test phone over a relay to a real core, with the rules about who may do what.
- `LiveTests.swift` has the fingers, the pictures, the window and the keyboard with a Mac that says what the test wants, `LinkTests.swift` the order and the end of a line, and `CoreTests.swift` opens one on a real core. The demo has a page and a simulator that stand still (`DemoBrowser`), and the UI tests keep pictures of them.
