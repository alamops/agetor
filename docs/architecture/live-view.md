# The live view: the browser and the devices on the phone

The Companion shows the tabs of a task or a project, web pages ([browser.md](browser.md)) and simulators ([devices.md](devices.md)) alike, and lets the user tap and type in them. A device is a tab of the same browser, so there is one live view for both. The computer's side is `src/bun/remote/live/`, the phone's is `LiveModel` and `App/Live/`.

It is one more panel over the same tabs. What the user does on the phone shows on the computer and the other way round, and an agent's tab is the tab the agent works in.

```
tabs.ts ── Panel (phone) ── LiveView ── Shrinker (a page in a Chrome of its own) ── session ── phone
```

## Who may do what

The tabs can be signed in to the user's accounts, so this is more than reading a task. The rules are in `live-view.ts` and nowhere else.

- **The level.** Looking and touching both need `operate`. A phone below it is refused (`level`), and its app shows no button.
- **The unlock window.** Opening the view needs it: one Face ID. So does everything the user does in it: a tap, a key, an address, another tab. When the ten minutes are over the picture stays, and the next thing done is refused (`unlock`) until the user unlocks again. What only the size of the phone changes needs nothing.
- **What stays on the computer**, because the phone has no message for it: choosing a file for a page, trusting a certificate, profiles and which accounts a tab has, a Chrome window, downloading a program, the settings of a device, how many devices may run, copying out of a page, comments. A tab a test runs in can only be looked at.
- **Addresses** are `http` and `https` alone (`addressFrom`), as in the panel.
- **It ends** with the session, and so with a revoke, Revoke all and Remote access off, when the relay says that the phone is gone, and when the app leaves the screen. A finger or a button that is down then is lifted. Closing is a removal and is never refused as busy.
- **The computer says so.** Opening raises `remote_action` (`live-opened`) with a toast and a notification, and the tab that a phone looks at has a phone beside its title for as long as it does.
- **The log** gets `live-open` with the task or project before anything is sent, `live-use` with the tab the first time something is done in it and then once in ten minutes, and `live-close`. What is typed, what a page shows and its address are in no log.
- **Nothing raises a right.** The view is no route, so it is in no HTTP scope. It carries keys to a page or a device, never to a terminal or an agent.

What is left: whoever holds an unlocked phone within the ten minutes can use the accounts of those tabs, as with everything behind the unlock window; and a view that was opened goes on showing the tab until it is closed or the phone locks.

## The messages

They are in `packages/remote-protocol/src/messages.ts`, as strict as the others. The phone has its own few words, not those of the panel (`BrowserClientMessage`): a new one there reaches no phone by itself.

| From the phone | |
|---|---|
| `live-open {id, live, owner}` | answered with `ok`. A session has one view: another one replaces it |
| `live-show {live, tab, width, height, scale, wide}` | the tab, and how large the phone draws it. `wide`: as large as on a computer |
| `live-drawn {live, n}` | picture `n` is on the screen |
| `live-act {live, act}` | one thing done: `tap`, `touch`, `scroll`, `text`, `key`, `press`, `go`, `open`, `move`, `close`, `answer`, `devices`, `device` |
| `live-close {live}` | |

| From the computer | |
|---|---|
| `live-state` | the tabs, which one is shown, what its page asks, whether a field has the cursor |
| `live-devices` | the answer to `devices` |
| `live-note` | something to say once |
| `live-picture` | a picture, or the part of it that changed |
| `live-over` | it ended, and why |
| `error` with `id` = `live` | an act was refused |

**`live-picture` has bytes.** A message is JSON, and a picture as text in it would be a third larger, twice, because the envelope is base64 already. A type with `bytes` in `MESSAGES` is a JSON head, a line feed and then the raw bytes. Canonical JSON has no line feed, so the first one ends the head.

## Pictures

The relay lets 2 MB through in ten seconds, and the other messages need some of that.

- **`Shrinker`** is an empty page in the incognito Chrome, without any account, that takes each picture of the tab, turns it upright, and gives back what changed since the last one as a WebP. The Bun of the app has no picture functions on macOS and Linux, and this takes the work off the main thread. A blinking cursor costs a few hundred bytes in place of a whole picture.
- **Rough while it moves, sharp when it stands.** A large change is sent at half the size while more come. `SETTLE_MS` after the last one the rough parts are sent again as they are.
- **The phone sets the pace.** At most two pictures are under way and not drawn, and none is made while the session still has something to send. What came meanwhile is skipped, never queued.
- **Without a Chrome** there are no pictures, for a device too, and the view says so.

## Sizes

- **A page is as large as the phone** (`wide` off), at two pixels for each point, so a site lays itself out for it. `wide` gives it `START_VIEW`, and the user zooms into the picture.
- **The computer comes first.** While a panel there shows the same tab, the phone takes the page as it is. When that panel goes, the phone's size comes back (`viewer` in `tabs.ts`).
- Places are in the page's own pixels, or in the points of a device, from the top left of the picture as it is held.
