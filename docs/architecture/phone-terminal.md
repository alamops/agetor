# The phone terminal: a shell of the computer on the phone

The Companion opens the terminals of a task or a project, reads them and types in them. They are the ones of the terminal tabs on the computer (`src/bun/terminals.ts`), with the same shell in the same folder, so what is done on the phone shows on the computer and the other way round. The computer's side is `src/bun/remote/terminal/`, the phone's is `TerminalModel` and `App/Terminal/`.

```
shell ── terminals.ts ─┬─ panel on the computer (xterm.js)
                       └─ PhoneHold ── TerminalView ── Screen (@xterm/headless) ── session ── phone
```

It is no way into an agent: agents run on hosts without a terminal ([agent-host.md](agent-host.md)). The phone terminal of the tmux era was another thing, and its four messages stay unknown.

## Who may do what

Whoever has a terminal can do anything the user can do on that computer: run any program, read any file, and also what a phone otherwise signs for. The rules are in `terminal-session.ts` and nowhere else.

- **The level.** Everything needs `configure`, the highest. The pairing window says that a terminal is part of it, behind its second confirmation. A phone below it is refused (`level`), and its app shows no button.
- **The unlock window.** Opening takes it: one Face ID. So does everything that is done: a key, pasted text, another terminal, a new one, closing one. When the ten minutes are over the text stays and what is printed still shows, and the next thing done is refused (`unlock`). It isn't done after the unlock either, because another program may run by then. No other terminal comes on the screen by itself then, not even when the shell in view ended. Only another size of the terminal in view needs no window.
- **How often.** Opening the view and a new terminal count as a request does.
- **Where.** A new one starts where one on the computer can: in the task's folder or one of its repositories, or in a folder of the project (`createTerminal`, `createCrewTerminal`, with their limits and refusals). The phone names a place out of the list it got, never a path of its own.
- **It ends** with the session, and so with a revoke, Revoke all and Remote access off, when the relay says that the phone is gone, when the app leaves the screen, and when somebody at the computer takes it back. The shell goes on.
- **The computer says so.** Opening raises `remote_action` (`terminal-attached`) with a toast and a notification, and the pane says which phone uses it.
- **The log** gets `terminal-open` with the task or project before anything is sent, `terminal-use` with the terminal the first time something is done in it and then once in ten minutes, and `terminal-close`. What is typed or printed is in no log.
- **The view is no route**, so it is in no HTTP scope, and `/tasks/:id/terminals`, `/crews/:id/terminals` and `/terminals/*` stay closed to phones.

What is left: whoever holds an unlocked phone within the ten minutes has the computer. The shell runs under Agetor's identity for the permissions of macOS, as every terminal tab does ([security.md](security.md)). And a program that poses as the core to the phone (residual risk 1 there) would read what is typed, a password included.

## At the computer

A shell has one size. While a phone shows it, the phone's counts (`holdForPhone`): on a phone a line of 200 columns can't be read, and a program draws for one size only.

- **The pane** (`TerminalPane` in `TerminalView.tsx`) hears `{t: "size", cols, rows, phone}` over its WebSocket. With a name in `phone` it draws in that size, says whose phone it is, and offers **Take it back**, which sends `{t: "take"}`. It goes on telling its own size, which `terminals.ts` keeps and applies when the phone is gone.
- **One phone at a time.** A later one takes the terminal over (`replaced`). Both sides can type.
- **The tabs** are read again every three seconds, because a phone opens and closes terminals too. A pane whose terminal was closed gets `{t: "exit"}`.

## The messages

They are in `packages/remote-protocol/src/messages.ts` and `terminal.ts`. A session has one view: another one replaces it.

| From the phone | |
|---|---|
| `terminal-open {id, view, owner}` | answered with `ok`. `owner` is a task or a project (`crew`). For an orchestrator's chat the app names the project |
| `terminal-show {view, tab, cols, rows}` | the terminal, and how much of it fits. The first one with no `tab` gets the newest, or a new one when there is none |
| `terminal-drawn {view, n}` | screen `n` was taken in |
| `terminal-act {view, act}` | `text`, `paste`, `key`, `scroll`, `new`, `close`. All but `new` name their terminal: when another one came on the screen meanwhile, what was typed is dropped |
| `terminal-close {view}` | |

| From the computer | |
|---|---|
| `terminal-state` | the terminals, which one is shown, where a new one can start |
| `terminal-screen` | the lines that changed, the size, the cursor |
| `terminal-note` | something to say once |
| `terminal-over` | it ended, and why: `gone`, `replaced`, `taken`, `failed` |
| `error` with `id` = `view` | an act was refused |

**Keys are named, not encoded.** What an arrow or pasted text is for the shell depends on the program that runs, and only the emulator knows that: `Screen.encode` writes it. An escape in pasted text is taken out, or the text could end the brackets around it and go on as typed keys.

## The screen

The emulator runs on the computer, once for each phone that looks, and the phone draws lines. So the app has no emulator of its own that would read what any program prints, two of them never answer the same question of a program, and a burst of output costs the phone nothing.

- **Lines have numbers** that they keep as they move up into the history. An update has the lines that changed. `first` and `top` say where the history and the screen begin, and `fresh` that nothing from before counts: another size, the screen of `vim` or `less`, or a gap.
- **The history** is 300 lines at the start and grows to 1000. With many colors in each line it is shorter, because all of it is built and sent in one step on the main thread.
- **A run** is text that looks the same, with how many columns it takes. Colors are those of the palette, or RGB.
- **What a program prints never ends the core.** A cell keeps 16 characters at most of a longer pile of marks, and a screen that the protocol refuses anyway ends the view (`failed`).
- **The phone sets the pace.** At most two updates are under way, 40 ms apart, and none while the session still has much to send. What came meanwhile is in the next one, as it is by then.
- **A flood** (`yes`) isn't read line by line: over 256 KB waiting, the emulator takes a break and reads the end of the last output (`catchUp`).
- **A program's questions** (where is the cursor?) are answered by the emulator only while no panel on the computer shows the terminal, which answers them itself, and never for output from before.
- **Synchronized output** holds an update back while a program draws, for 150 ms at most.

## On the phone

`OpenTerminal` (`AgetorSession`) is the open view, a `Line` as the live view's. It belongs to one session. `TerminalModel` (`AgetorFeatures`) holds what is on the screen, and `TerminalScreen` the lines.

- **`TerminalPadView`** (`App/Terminal/`) draws one view for each line in view, and draws a line again only when it changed. Every character stands in its column, whatever its own font says of its width. The palette has other tones for text on white and on black, so that all of it can be read.
- **Characters that hide or turn the text around** are taken out before it is drawn or copied.
- **The size** is measured in cells and told when it stood still for 150 ms: the keyboard comes up in steps. Pinching changes the size of the text, which the phone remembers.
- **A finger** scrolls through the history. In a program that scrolls by itself (`scrolls`) it sends `scroll`, which becomes the wheel of a mouse or arrow keys. A tap brings the keyboard.
- **The keys over the keyboard.** Ctrl and Alt count for the next key. Arrows repeat while they are held.
- **A real keyboard** works with Ctrl, arrows and the keys with names. Option alone stays what it is on the user's keyboard, which writes characters with it.
- **Text** is selected and copied in a sheet of its own, with the history in it.
- It opens from the menu of a task and from a project's rows, covers the window (`Place.terminal`), and ends when the app leaves the screen.

## Tests

- `terminal/screen.test.ts` has the lines, their numbers, the floods and the keys; `terminals.test.ts` the sizes; `remote/it/terminal.it.test.ts` goes from a test phone over a relay to a real shell, with the rules about who may do what and a log without a typed word.
- `e2e/terminal-on-phone.spec.ts` is the pane at the computer.
- `TerminalTests.swift` has the lines, the palette and the model, `LinkTests.swift` the line, `CoreTests.swift` a command in a real shell. The demo has a shell in which nothing runs (`DemoTerminal`). The UI tests keep pictures of it, and of a real shell.
