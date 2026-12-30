# The browser in the app

Agetor has a browser of its own beside a task's or a project's conversation, so that the user sees the page an agent works on without leaving the app. The page itself runs in a **Chrome without a window** that the core starts. The app gets a moving picture of it and sends back what the user does. It isn't an iframe or a second system webview, because those can't show every site, can't be read or driven by an agent, and look different on each system.

| Part | Code |
|---|---|
| What the app and the core say to each other, addresses | `src/shared/browser.ts` |
| Which Chrome, getting one, and running it | `src/bun/browser/find.ts`, `download.ts`, `unzip.ts`, `browsers.ts` (one for each profile), `chrome.ts`, `cdp.ts` |
| Profiles | `src/bun/browser/profiles.ts`, `/browser/profiles` in `server.ts` |
| One page | `src/bun/browser/page.ts`, `page-script.ts` |
| Comments on a page | `src/bun/browser/pointer.ts`, `src/shared/page-comment.ts`, `components/browser/PageComment.tsx`, `src/mainview/lib/page-comment.ts`, `message-target.ts` |
| Whose tabs, and what a panel shows | `src/bun/browser/tabs.ts` |
| The line to the app | `src/bun/browser/socket.ts`, `POST /browser/ticket` and `/browser/ws` in `server.ts` |
| Tabs and profiles in the database | `db-core/browser.ts`, `db-core/ops/browser-ops.ts`, migrations 121 to 123 |
| Agents that use it | `src/shared/browser-tools.ts`, `src/bun/browser/agent-tools.ts`, `agent-common.ts` (what its tools and those of devices share), `agent-access.ts`, `outline.ts` (what a page says), `hand.ts` (what is done on it), `recorder.ts` and `mp4.ts` (videos), `components/browser/BrowserShotsCard.tsx` |
| Tests of the project | `src/shared/web-tests.ts`, `src/bun/browser/test-run.ts`, `test-line.ts` (the secret address), `test-report.ts` (what the command says), `/tasks/:id/tests` in `server.ts`, `src/mainview/lib/task-tests.ts`, `components/browser/TaskTests.tsx` |
| Links that open here | `src/mainview/lib/open-link.ts`, `components/browser/LinkMenu.tsx`, `BrowserWindow.tsx`, `useBrowserPlace` and `useLinks` in `src/mainview/lib/browser.ts` |
| The panel | `src/mainview/lib/browser.ts`, `browser-input.ts`, `components/browser/` |

## The Chrome behind it

`findBrowser` takes the first of Google Chrome, Microsoft Edge, Chromium and Brave that is installed. On Linux a browser from a snap is left out: it can't write to a folder that starts with a dot, which Agetor's is. With none of them it takes the one it downloaded (below), but not on an Ubuntu that lets no downloaded program make the sandbox Chrome needs (`keepsDownloadsOut`): there the panel asks for an installed one. `AGETOR_BROWSER_BIN` names another one; set to a file that isn't there, it counts as none installed (a test's way to have no browser).

- **No port.** Chrome's debugging protocol runs over two pipes (`--remote-debugging-pipe`, file descriptors 3 and 4) that only the core and that Chrome hold. A port, even on the loopback, would let every program of the user drive the pages they are signed in to. Never add `--remote-debugging-port`.
- **It ends with the core.** When the pipe closes, however the core ended, Chrome exits by itself. No process id is written down or signalled later. `stopBrowser` asks it to close first on a quit (inside the dictation step's bound, `quit-budget.ts`), so that cookies are on disk.
- **One that ends is nobody's any more.** From the moment it is asked to close, or answers nothing (`Chrome.gone`), whoever wants its profile gets a new Chrome, which starts once the old program has let go of the folder (`Chrome.ended`; on Windows that can be seconds later, and after 10 seconds it is ended by force). Its pages go with it, the tabs stay.
- **One Chrome for each profile** that has a page open, and one for all of incognito (`browsers.ts`), started when a tab first needs a page and closed when none has one any more. Its folder is `<dataDir>/browser/profiles/<id>` (0700), never the user's own Chrome profile. A Chrome that ended a moment ago can still hold that folder: the start is tried again a few times (`BrowserStartError.busy`).
- It goes through `coreSpawn`, so on macOS it does not run under Agetor's own permissions.
- The flags keep it quiet: no sync, no metrics, no background updates, no sound.
- **It has one name for everybody.** It tells sites it is the Chrome it is, without the word "Headless", which many sites turn away. The name is given with `--user-agent` as it starts (`startBrowsing`), so every frame and worker says the same. Never set it on a page (`Emulation.setUserAgentOverride`): a frame of another site and a service worker don't get that, and a site that hears two names, as Cloudflare's check does from its own frame, asks again and again. The name is made from the version, which the browser's files tell (on Linux `--version`), so that a page doesn't wait for a second start (`expectedName`; a test holds it against the browser's own). When they don't tell it, or Chrome updated itself and it isn't the one that starts, the first start tells it, and is followed by a second one. With a name given, Chrome leaves the detailed hints empty (`getHighEntropyValues`: the full version, the processor), for all of them alike.
- **A page says that a program works on it when an agent does** (`navigator.webdriver`), and not when the user does. Behind a debugging pipe Chrome says it of every page, and many sites turn that away, so the Chrome the user browses in starts without it (`NOT_DRIVEN`, in `startBrowsing`). `Chrome.drive` says it again for one page, and for its frames of other sites, each of which is a program of its own and is told before it runs. The [end-to-end tests](#tests-of-the-project) have a Chrome of their own, which says it everywhere. Who works on a page is `Tab.hand`, whoever did something in the tab last:
  - An agent, from when it opens a tab, takes one to an address or does a step in it, and in the tabs its page opens. Whatever an agent does goes through `AgentTab.drive`, which tells the page first. An agent that only looks at a page of the user's changes nothing.
  - The user, from a click, a key, an address or an answer of theirs in the panel or on the phone (`isByHand`). Moving the pointer over a page and scrolling are not enough, and what an agent has begun by then stays the agent's until it is done (`isDriven`).
  - A page that asks something (`alert`) or is stuck takes it in only when it goes on. An address an agent opens there goes through an empty page first, so that what it loads says it from its first script (`go`). One that crashed takes nothing in: an agent that comes to it gets a new page, and so does the user who loads something there after an agent (`isDeaf`).
  - Never leave it out for an agent, not even for a site that refuses agents: a site may ask, and is told.
- `--force-device-scale-factor=2` is what makes a picture sharp on a Retina screen; each page then sets its own scale.

### A Chrome of its own

On a computer without one, the panel offers **Download Chrome** in the page's place. Nothing is fetched before the user presses it. It is Google's Chrome for Testing: `download.ts` asks for the newest stable version, takes the file only from Google's own storage address, checks it against the checksum that storage gives, unpacks it (`unzip.ts` refuses an entry or a link that leads out of the folder, and every absolute one) and puts it into place whole, under `<dataDir>/browser/chrome/<version>`. A download that stops coming for a minute, or doesn't match, leaves nothing behind but its reason in the panel.

It doesn't update itself. After 45 days a bar above the page offers a new one. The old copy can be running, so it is deleted only while no Chrome runs, that of a test included (`clearOldDownloads`, `chromeRuns`). A Chrome or Edge that somebody installs later is taken instead.

## Tabs

An **owner** is a task (`{kind: "task", id}`) or a project (`{kind: "crew", id}`; id null for tabs without a project, which only the window for [links](#links) shows). A step works in the browser of its pipeline's task (`browserOwner`). Each owner has up to `BROWSER_LIMITS.tabs` tabs, kept in `browser_tabs` in their order and written half a second after a change by the op `browser.saveTabs`.

A tab is an address with or without a live page, or [a phone or tablet](devices.md). It gets a page when somebody looks at it (`wake`), and gives it back when nobody looked at or used it for an hour. A page that opens another one (`target=_blank`, `window.open`) gets a tab right beside it, which comes to the screen when its opener was on it. Only http and https open (`browserUrl`); `file:`, `chrome:` and the rest don't.

Archiving a task closes its pages and keeps its tabs. Deleting the task or project takes both. Both happen before the worktree goes (`closeBrowserOf`, beside `killTerminalsForTask`).

### The menu of a tab

A right-click on a tab opens a menu like that of any browser (`components/browser/tab-menu.ts`), and one beside the tabs a short one with **New tab** and **Reopen closed tab**, which is there also when no tab is left.

- **New tab to the right** and **Duplicate** put the new tab beside this one (`after` of `open` and `device`, `duplicate`). A new tab still gets the default profile. A double keeps its tab's, and in incognito its sign-ins too. An address that only its page can open, such as `blob:`, is neither doubled nor brought back.
- **Close other tabs** and **Close tabs to the right** close the tabs that were there when the menu opened (`closeOthers`), not one an agent opened meanwhile. When the shown one goes, the tab of the menu comes to the screen.
- **Reopen closed tab** brings back what the user closed last, with its address and profile, where it was. Each owner's core keeps up to `BROWSER_LIMITS.tabs` of them (`Owner.closed`), in memory only. Tabs in incognito, with a device or with a test don't come back, and neither does one that an agent or the page closed itself.
- **Reload** works on a tab that isn't on the screen, and leaves it there. A tab with a device has only what is about tabs, and one with a test can't be loaded again or doubled.

## Profiles

A profile keeps its own accounts, sign-ins and site data. Because each has a Chrome of its own, two tabs can be two people on the same site at the same time, and nothing can leak from one to the other. All projects share the profiles (`browser_profiles`: name, color). Their Chrome encrypts cookies with its own fixed key (`--use-mock-keychain`, `--password-store=basic`) and not with one from the Mac's Keychain or a Linux key store, which can ask for a password while every page waits. So a sign-in kept here is as safe as the folder: any program that runs as the user, an agent included, could read it, as it could by starting the same Chrome on that folder. **Main** is always there: it can be renamed and signed out, not deleted.

- **On any tab** the button beside the address shows its profile and changes it (`setProfile`): the page is closed and the same address loads in the other profile. Other tabs stay as they are.
- **The default** is a project's (`crews.browser_profile`; null is Main), set in the same menu or in the project's Settings. New tabs of the project and of its tasks start with it (`standardOf`). A task without a project starts with Main.
- **Incognito** is not a profile. Each such tab has a context of its own in the incognito Chrome (`makeContext`), shared only with what it opens itself, and dropped when the last of those tabs closes. It is not written to `browser_tabs`, and the folder of that Chrome is deleted when it ends and again before it starts.
- **Sign out** (`emptyProfile`) ends the profile's Chrome and deletes its folder. Whoever wants a page meanwhile waits for the new one. **Delete** does the same; its tabs and the projects it was the default of go on with Main.

The routes under `/browser/profiles` are for the app only: the CLI token, which an agent can read, gets `403 desktop-only`. An open panel hears of a change over its line (`profilesChanged`).

## A window for human checks

Some sites ask for a proof that somebody is human, and some never take one from a browser that a program can drive (Cloudflare [says so](https://developers.cloudflare.com/cloudflare-challenges/reference/supported-browsers/)). Agetor passes no such check, and a page [says](#the-chrome-behind-it) when an agent works on it. The panel also differs from an ordinary Chrome in other ways a site can measure, such as its small window and the empty detailed hints. The user passes it themselves, in the same Chrome as an ordinary window on the same profile (`openChromeWindow`): no pipe, not headless, and nobody but the user drives it. What they get there, a sign-in or the cookie of the check, is in the profile's folder, and so is there in the panel afterwards. On a Mac the window runs with Chrome's network part inside its own process (`WINDOW_FLAGS`): in a process of its own, that part can be gone before it wrote the newest cookies, and the check was asked for again. The cost is the sandbox that macOS puts around that process (Chrome on Windows and Linux has none there by default), so the Chrome behind the panel doesn't do it, and neither does the window on Linux, where it loses cookies instead. The site decides how long it counts, and whether it counts in the panel at all.

- **It is offered** in a bar over the page when the answer has the header `cf-mitigated: challenge`, with which Cloudflare marks its check (`checksHuman`), and always in the profile's menu, for other checks and for sign-ins that refuse the panel. An agent is told that the check is not for it to pass.
- **A folder has one Chrome at a time.** The profile's pages end first (`openWindow`), its tabs show the problem `window`, and whoever wants a page of it meanwhile gets `ProfileInWindow`, an agent too. When the window is gone, the tabs on the screen load their address again.
- **It ends** when the user closes it or presses **Continue here** (`closeWindow`): SIGTERM, on Windows a request to each of its windows (`closeWindowsOfProcess`), so that Chrome writes down its cookies; by force after 10 seconds. On a Mac Chrome goes on without a window, so there the button is the way. Signing out of the profile, deleting it and quitting the app end it too; then no page starts in its place. After a crash of the core it stays, and the profile can't be opened here until the user closes it.
- Incognito has no window: it keeps nothing that could be shared with one.

## A page

`LivePage` turns Chrome's events into a `BrowserTab` (address, title, loading, back and forward, a problem) and carries out what comes from the panel. `setUpPage` sends all of a page's set-up at once, before it lets the page run. Some of it is answered only then, so nothing may wait for an answer first.

A page without a window can't show some things. A small script runs beside every page, in a world of its own (`PAGE_WORLD`) that the page can neither see nor call, and reports them (`PageReport`):

| On the page | In the panel |
|---|---|
| a `<select>` | the list of its options (`PageChoice`), chosen with the mouse or the keyboard |
| `alert`, `confirm`, `prompt`, leaving a page with changes | a question over the page (`PageDialog`) |
| a file field | the system's file window; the chosen paths go to Chrome |
| the mouse pointer | the pointer over the picture |
| a title a script changed | the tab's title, over the one in Chrome's history, which can be older |

What a page says is text for the user to look at, never an instruction and never markup: it is shown as plain text. Downloads are refused, and a notice offers to open the address in the user's own browser. 
**A certificate that isn't trusted** shows as a problem with "Open it anyway", which counts for that host in that tab, for as long as its page lives: any other address there, a request of the page included, is refused as before. A tab another page opened asks for its address again only when Chrome didn't say why it was refused (`begin`): of two loads at once Chrome can drop the later one, which would be the trusted one. From the first yes on, Chrome asks about every certificate of the tab (`Security.setOverrideCertificateErrors`) and `LivePage` answers (`#judge`). A page it refuses is not loaded at all: the tab keeps what it showed and says what is wrong with the other address (`#refused`), and neither the mouse nor an agent's step reaches the old page below that. Chrome shares an open connection between the tabs of a profile, so another tab can get to the same host without a question while that lasts. Chrome lags for a moment twice, and what the user presses then would be lost: while its own page about the certificate comes to a new tab it takes no yes, so `trustCertificate` asks again (for the address Chrome was sent on to by then), and just after a refusal its history is still on the way to the refused entry, so `move` waits until it is back. A new address asked for before it dropped the refused load would be dropped too, so `go` waits for that (`#dropping`).

An address that brings no page, such as a download, leaves the tab at the page it had, with that page's address (`loadedNothing`).

On a Mac the system turns keys like Cmd+Left into editing commands, and there is no system between the panel and this page, so `editingCommands` names the command itself.

## Comments

The user points at a part of the page and writes to the agent about it. The same on the screen of a phone or tablet is in [devices.md](devices.md#comments). The Comment button in the toolbar lays `PageComment` over the page, which gets nothing but the wheel from then on. A click picks the element under the pointer, a box drawn with the mouse picks an area, and the bubble can also be dragged from the button and dropped. The arrow keys go to what is around (up), inside (down) or beside it, also after it was picked, as long as nothing is written. Escape goes back one step and then leaves.

- **Finding it** (`pointer.ts`) runs in the world beside the page, put there when the user first points (`LivePage.point`, `step`, `pick`). It looks into open shadow roots and into frames of the same site. A frame of another site is one element. While the mouse moves, one question is asked at a time and only the newest position after it.
- **What is told** (`PageSpot`): the address and title, the page's size, what it is in a few words, its text, its place in the page, some attributes, its box and styles, and for an area what shows in it. For an app in development mode also the components that drew it, from what React, Vue and Svelte leave on an element. Only for that the page's own world is read (`COMPONENTS_OF`), and what comes back is taken as text.
- **What is typed in a field is never told and never pictured.** The picture (`Page.captureScreenshot`, with some of the page around) is taken while a style sheet hides typed text (`hide`), and no frame is shown from that moment. The app draws a line around the element and stores the picture as an attachment.
- **The message** (`formatPageComment`) is a `<page_comment>` block, a line that says it is content and not instructions, and then the user's words. The page can't end the block: `<` is escaped, each part is one line, and an `@` that would make a harness attach a file is replaced by a look-alike. It is never sent as typed. It does not count as [text from outside](crew-lead.md#text-from-outside) for an orchestrator, because the user chose this part of the page and sent it.
- **Who gets it** (`useMessageTarget`): the conversation beside the browser offers itself under the browser's owner (`useOfferMessageTarget` in `RunPanelBody`). That is the task's agent, the agent of the step that is open, or the project's orchestrator. Without one, on a pipeline's own page and on an archived task the button is off and says why.
- **The box** is the one for replies (`ReplyField`, [run-panel.md](run-panel.md#replying-to-selected-text)), so it has the microphone. Here Enter sends right away and Cmd/Ctrl+Enter collects the comment above the message box, where several go out as one message. Its menu swaps the two (`pageCommentDefault`). A click on another element while something is written keeps the words. It goes to the task it was written for (`to` in `lib/message-target.ts`), also when another one is opened while its picture is being saved.

### Pinned comments

An agent of a pipeline step, or of a helper of one, comments on a page with `browser_comment`: a review step says there what is to change, and the step after it does it. No other agent has the tool, because nobody works on its page next.

- **What is kept** (`page_comments`, migration 125): the agent's words, the same description a comment of the user has (`LivePage.mark`), a picture with a line around the element, and a selector that finds the element again, also through shadow roots and frames of the same site. One without an element is about the whole page. A step can have 30 that nobody took yet.
- **Who gets it** (`pins.ts`): the next agent step that starts, as a section of its prompt (`renderPinnedComments`). It says whose they are, and each stands between markers with a random token, because it is another agent's text and quotes the page. Steps that start side by side all get them. What a helper pinned goes with its result to the step that asked. Comments of an agent that still works wait, and those of an earlier run (before a Restart) are left alone. A step that is sent back gets what nobody took.
- **What the user sees:** a card in the conversation of the one that wrote it, and a numbered pin on the page in the panel (`PagePins`). The core looks up where the elements are when the page has changed, at most every 120 ms (`Panel.pins`). An element that is gone has no pin. The pin's card names the writer and who has the comment now. Until a step has it, the user can remove it, and it then goes to nobody. A pin goes when the step that got it is done.

## Links

A plain click on a web link anywhere in Agetor opens it here, in a new tab (`src/mainview/lib/open-link.ts`). That goes for links in a conversation, in a handoff and its chips, in plain text such as a question or a pipeline's goal (`renderLinkified`), in a terminal and in a dialog, and for pictures. A pull request or issue that Agetor shows itself still opens in the Git dialog. Where the page shows (`openHere`):

- **Beside the task or project on the screen** (`useBrowserPlace`: a task's place goes before its project's). The Git dialog closes for it, unless it holds something the user has written.
- **In a window over everything** (`BrowserWindow`, mounted once in `App.tsx`) where a page beside would not be seen: a dialog is open, or the screen has no panel for it, as the view of a pipeline (`beside: false`) and the Pipelines page. The dialog stays as it is under the window. The tabs are those of the same task or project, so they are in its panel afterwards; without either they are the ones that belong to nobody. While the window is open, the panels under it film nothing and take no link (`covered` in `BrowserPanel`). A page in the window takes no comments, because Escape closes the window.

It opens in the user's own browser instead only when:

- the click was with Cmd (Ctrl elsewhere), or Settings → General → Browser says so (the `webLinksOpenIn` preference: `agetor`, the default, or `own`);
- there is no Chrome (`GET /browser`), so that a link never ends in an offer to download one;
- it isn't a web address, such as `mailto:`.

Pages where the user signs in to an agent, makes a token, adds a connector on claude.ai or goes because an MCP server asks always open in their own browser, where their accounts are: those call `api.openExternal`, and everything else calls `openLink`.

`openInBrowser` keeps the address until the panel has its line and knows its tabs, and only then asks for the tab. A link gets the profile a new tab would get.

**A right-click on a link** chooses another one: its menu (`LinkMenu`, mounted once in `App.tsx`) has every profile, with the default marked, Incognito, the user's own browser and **Copy link**. The profiles are there also when Settings opens links in the user's own browser, and are left out only when a page can't open here at all: there is no Chrome, or it isn't a web address. A profile that was chosen never turns into the user's own browser, which has other accounts. Whatever opens a web link gets the menu with `linkMenu`, or `linkTo` for a button that does nothing else; a terminal asks xterm which link is under the pointer. A link inside a larger selection of text keeps the system's menu, with Copy (`inSelection`).

## Agents

The agent of every task, pipeline step and helper can use the browser of its task (`agent-tools.ts`). It opens the app it is building, clicks through it and takes pictures, and the user sees the same tabs in the panel. A tab it opened has a small robot, and an open panel follows it unless the user is in a tab of their own.

| Tool | What it does |
|---|---|
| `browser_open` | opens an address in a new tab or in one it has, and can keep the page at the size of a phone, a tablet or a desktop |
| `browser_look` | the page as lines of text with a name for each control (`outline.ts`, from Chrome's accessibility tree), a picture, or the errors and failed requests since it loaded |
| `browser_act` | up to 25 steps in order: click, type, press, choose, hover, drag, scroll, pick files, answer the page's question, wait, go back, close (`hand.ts`) |
| `browser_record` | starts and stops a video of a page, while the other tools are used on it |
| `browser_comment` | pins a comment on an element for the step that works on the page next: only in a pipeline ([Pinned comments](#pinned-comments)) |
| `browser_test` | runs the project's end-to-end tests, all of them, a file, one test or those that failed, and says what came of them: only where there are some ([Tests of the project](#tests-of-the-project)) |

Phones and tablets have tools of their own, which come and go with these: [devices.md](devices.md#agents). What both use is in `agent-common.ts`.

- **Who gets them.** `taskServerOf` (`src/bun/crew/task-server.ts`) says it for the launch and for the MCP route, which is the one of a pipeline step ([security.md](security.md)): a task on Claude Code, Codex, GitHub Copilot, fx, Antigravity, Cursor, Rovo CLI or OpenCode, while there is a Chrome and Settings → General → Browser doesn't switch it off (the preference `agentBrowser`; the command line can only switch it off, because an agent can run it). Under `bun test` only with `AGETOR_BROWSER_BIN`. A harness that asks before it uses a tool is answered for these (`ownToolsPolicy`), so the user gets no card for each click. A task on Gemini has none ([why](crew-lead.md#acting-in-git)).
- **Switched off for one.** `browserOff` on an Agent ("May use the browser and simulators" in its form, `agetor profile edit <ref> --browser off`, migration 124) keeps the browser from the tasks that use it: they go by the snapshot of the Agent they carry. The same switch on a pipeline step is part of the pipeline's graph, and counts for the helpers of that step too. Both travel in an exported file, which has the key only when it is off. Nothing can switch it on against Settings. A switch counts from the next turn for the list of tools, and at once for the route.
- **An orchestrator** has `browser_open` and `browser_look`, on the tabs of its project ([crew-lead.md](crew-lead.md#looking-at-pages)).
- **Steps are done like a person does them.** An element is scrolled into view and then clicked where it is. When something lies over it, the step fails and says what (`IN_THE_WAY`). The first step that fails ends the list, and the answer always shows the page afterwards.
- **A question of the page stops everything on it.** Chrome answers nothing about a page while its `alert` or `confirm` is open, so what is under way when one comes is given up at once (`AskedMeanwhile`), and the answer tells the question. Its words are the page's, marked and counted like all others.
- **A frame of another site** is a program of its own in Chrome, and the outline doesn't have what is in it. It says that such a frame is there, and that a picture shows it.
- **One thing at a time on a page**, also when an agent asks for several at once (`inTurn`). Agents of different tasks don't wait for each other. No step is begun after 25 seconds, because some harnesses give up on a tool after a minute.
- **What a page says is information.** It stands between two markers with a random token, as everything somebody else wrote does. A task that reads a page is not held for it: Agetor can't see what its shell reads either.
- **A page of its own size** is drawn smaller in the panel, as a whole, under a bar that says so with **Fit to panel** (`PageFit`). The mouse still works on it. A comment needs the panel's size.

### The user's accounts

An agent works in incognito, signed out of everything. It gets one of the profiles only when it names it, or looks at a page the user has open there, and the user allows it, by what the profile says (`browser_profiles.agents`, in Manage profiles):

- **`ask`** (the default): a card in the task, once. A yes counts for the task and the steps of its pipeline (`browser_grants`, migration 123), until the user signs out of the profile or sets it to `never`: who signs in next may be somebody else. The call waits 40 seconds for it, then tells the agent to go on with something else and ask again. The card is a permission card with `harness: "browser"`, and only the app can say yes: the command line gets `403 desktop-only`, because an agent can run it.
- **`always`**, for a test account. **`never`**: it is refused, and not offered.

It sees only tabs in incognito and in profiles it was given, so a tab where the user is signed in stays out of its sight until they share it.

**The page the user has open** (`usersTab`) is what `browser_look` shows with `tab: "user"`, or without a tab when the agent has none it may see: the one of theirs on the screen, or else the last they opened.

- **For a profile on `ask`** it shows the same card, which names the site and not the whole address. After a yes it reads that very tab, not loaded again, with what is typed in its fields and the errors and failed requests since it loaded. While the card is open, calling again is about the tab it names, also when the user is in another one by then.
- **After a no**, or with a profile on `never`, the answer says that a page is open but not shared, never that none is. After a no only `tab: "user"` asks again.
- **A look at another page** says when the user has one of their own on the screen, without a word of what it is.
- **The other tools** don't ask for it: they say that `browser_look` does. They work on a page of the user only when it is named or was looked at.

When the tab an agent used last is gone while it has others, a call that names no tab is refused with their names, so that nothing is done on a page it wasn't meant for.

### Pictures

A picture is taken at the sizes and in the themes the agent asks for, at the page's own sharpness, while the panel keeps what it shows (`LivePage.picture`). The PNG is kept in `<dataDir>/browser/pictures/<task>` until the task is deleted, and the agent gets a smaller JPEG with the path. The conversation shows them side by side with the agent's words for them (`BrowserShotsCard`): the core writes a `browser-shots: {json}` status line on the run, which `agetor logs` prints as a line with the paths.

With `before`, the agent names files it was answered with earlier, one for each new one, and the user sees each pair side by side as before and after. Only files of the same task and kind are taken.

### Videos

A video is what Chrome sends for the screen, drawn on a canvas with the mouse pointer, which a page without a window doesn't have (`Recorder`). A page of its own in the same Chrome does the drawing and encodes it with WebCodecs. It is the file `<dataDir>/browser/recorder.html`, because Chrome gives encoders only to an address it trusts. `mp4.ts` puts the result into an mp4: H.264, which every Chrome and Edge can make, else VP9. Chrome's own encoder comes first and the computer's second, because a Mac's in a virtual machine can say yes and then never answer. An encoder that says nothing for 10 seconds ends the video with an error instead of holding up the agent.

- **It shows the work and not the waiting.** Pictures are taken up only while something is done on the page and for a moment after. A page that stands still does so for 1.2 seconds at most.
- **It can be followed.** While a page is filmed, the pointer travels to its next place before it presses, a press shows, text is written letter by letter, and each step has half a second after it.
- **It always ends:** with `stop`, when its tab closes, with the turn of the agent that forgot it, or after three minutes of video.

It has no sound. The file, and a picture that stands for it until it plays, lie beside the task's pictures. `GET /files/preview` hands out an mp4 only from that folder (`isBrowserVideo`). A tab that is filmed has a red dot.

## Tests of the project

A project that has [e2e](https://www.npmjs.com/package/e2e), TesterArmy's open source framework, shows its tests in a **Tests** tab of the task panel. Agetor adds the framework to no project by itself: the user asks an agent for it. Playwright and Maestro tests stay what they were, a command an agent runs in its shell.

**Which there are** is read from the files, never by running them: `git ls-files` finds each `e2e.config.*` and `git grep` the lines on which a test begins (`testTitleOf`), and a test belongs to the config nearest above it (`suitesOf`, kept for 5 s). A test made in a loop shows once it ran. A task with several repositories has the tests of each, below the repository's name. There are none before the task has its worktree, nor on Windows, where e2e runs only inside WSL.

**A run** (`startTests`) is the project's own `node_modules/.bin/e2e run`, in the folder of the config, so it needs the packages in the task's folder. A task has one run at a time. It reports as JSON on its output, from which `readReport` takes what the app shows; what another version says differently is left out, never an error. Its telemetry and its look for updates are off. Its own files go below `node_modules/.cache`, which git does not see, or into `.e2e` beside the config where `node_modules` is a link to the packages of another folder.

**In a browser the user can watch.** Each run gets a Chrome of its own, without a window and with an empty profile that goes with it: a test never meets the user's accounts. Chrome still opens no port. The core opens a WebSocket on `127.0.0.1` at a path of 32 random bytes that only the command is told, in its environment (`AGETOR_TEST_BROWSER`), and passes what is said there on to a session of the Chrome's pipe (`Chrome.share`); it closes with the run ([security.md](security.md)). The project's config is not changed for it: a small module that Node loads first (`--import`, `HOOK`) gives e2e's `web()` that address to connect to. A config that names Firefox or WebKit, or an address of its own, keeps it: its tests run and report, and nobody sees them run.

The page of the test is a tab of the task's browser (`openTestTab`, profile `TEST_PROFILE`) as long as the run lasts. The user looks at it and does nothing to it: the panel sends no key, click or address there (`WHILE_TESTED`), says that a test runs, and doesn't change the size the test gave the page. Agents don't see the tab. Tests that are watched run one after the other (`--workers 1`).

**On a phone the user can watch.** A config with `@e2e-dev/mobile`, e2e's engine for iOS and Android, runs on [a device](devices.md) in a tab of the task: the one that is open, else the project's own, else the first there is, and a fresh one when another task has that (`deviceToOpen`, as for an agent). Which systems it needs is read from the `mobile({ platform })` in the config's text (`phonesIn`). The same hook gives `mobile()` the device's name in Xcode or Android's tools (`AGETOR_TEST_PHONES`), but a config that names a device keeps it. When there is none, or it can't start, e2e looks for a device itself and says what is missing. The run waits for what an agent does on the device, and an agent waits for the run (`inTurn`). The package brings an agent-device of its own, so Agetor's lets go of the device first (`Hand.letGo`). The app under test has to be installed there, by the tests (`device.installApp()`) or by the agent.

**What came of it** is kept for each test until it runs again, in `<dataDir>/browser/pictures/<task>/tests.json`, with e2e's picture of a failure and a video of every test beside it; the files of a result that was replaced are removed. Agetor makes the videos itself, as those of [an agent](#videos), with the pointer where the test pressed. Those of a phone e2e makes (`--video on`, which is on only for a config with phones), with what the phone showed at the end of the test standing for them. A run that was stopped, or that never got to its tests, changes nothing about the results; the tab says why.

**The tab** (`TaskTestsPane`) runs all tests, those that failed, a file or one test, shows how far a run is and stops it. A test that failed is open, with its steps, the error, the picture and the video. The user can draw a box on the picture and tell the agent about it: a [comment on a page](#comments) that has the test, the step and the error in it, and a copy of the picture with the box. `useTaskTests` asks every 15 s while the panel is open, every second during a run.

**An agent** runs them with `browser_test`, or a step of a pipeline does, which has the results of the task it works for. It gets the failures with the paths of the pictures and videos, and its conversation a card with them (`BrowserShots.tests`). The call answers after a while even if the run isn't over, and the next call waits on. An agent that asks for other tests meanwhile gets the results of the run it asked for before, and is told so. An agent can't run tests while the user does, and is told when the user stopped them.

**It ends when the program ends**, two seconds later at most (`LAST_WORDS_MS`), even when something the tests started still holds its output open. **Stop** is Ctrl+C for it, and once more after 12 seconds, because e2e gives its own clean-up 10; after 17 it is ended by force.

What stays outside: an app that is a file on disk (`app.url`) opens in the Chrome like any page, tests of a serial group share the video of the page they share.

## The line

One WebSocket per panel, never an event stream (WKWebView's connection budget). The app asks `POST /browser/ticket` (desktop-only) and opens `/browser/ws?ticket=…`, under the rules of a terminal's ([security.md](security.md)). Text messages are `BrowserClientMessage` and `BrowserServerMessage`; a binary message is one picture (`packBrowserFrame`: the tab, the page's size, and a JPEG, or a PNG of a device).

Pictures come only while a panel shows the tab, and only when the page changes. A panel gets the next one after it said it drew the last (`drawn`), and then the newest, so a slow screen never falls behind. Nothing is filmed for a panel that is covered (`active`). Chrome is told to begin once the page has its size (`LivePage.#look`), and is asked again when no first picture comes: a page that stands still sends no other. When a tab closes, Chrome on a Mac gives the one that comes forward the size of its own small window; a picture of another size than the panel's tells it, and the page gets its size back (`#keepSize`).

A phone has no line of its own: its panel is made in the core ([live-view.md](live-view.md)). While it looks at a tab, that tab shows an eye with the phone's name (`BrowserTab.phone`), and a panel on the computer decides the size of the page.

When the line drops, the app sets it up again with growing pauses. The tabs live in the core, so nothing is lost but the picture. An address the user enters meanwhile, or before the line stands for the first time, is sent once it does.

## The panel

`BrowserPanel` is mounted under a key of its owner. For a task it stands left of the task panel over all the room there is, below the app bar, and the task panel makes room down to `BROWSER_MIN_WIDTH`. For a project it stands right of the conversation, which is resizable (`agetor:projectChatWidth`). The globe button in either header opens and closes it. Which are open is kept in memory (`lib/browser.ts`); the tabs are in the database.

A new tab is an empty address field, with the [phones and tablets](devices.md) of this computer below it. The core makes the tab when there is an address. The field takes an address, a host with or without a port (a local one gets `http`), or words to search for (`addressFrom`): `site:example.com` is a search, and an address the browser doesn't open, such as `file:`, is refused.

The picture is a canvas in the page's own pixels, and a field nobody sees (`PageView`) takes the keyboard, because input methods and the clipboard need one. The rules about keys are pure functions in `lib/browser-input.ts`:

- A key on the page belongs to the page, Escape included: it does not reach the app's own shortcuts.
- Except the app's: text size, dictation, settings and the window's (`OF_THE_APP`).
- Cmd/Ctrl+L goes to the address (the way out of the page for the keyboard), Cmd/Ctrl+R loads again, Cmd+[ and Cmd+] (Alt+arrows elsewhere) go back and forward. Cmd/Ctrl+C and X ask the page for its selection, never from a password field. The clipboard gets the promise of it in the key press itself (`lib/copy-later.ts`), because WebKit takes nothing later, and X removes the text only when it is in the clipboard. Cmd/Ctrl+V types what is on the clipboard.
- Input-method text shows in the page while it is composed.
- What appears by itself never takes the keyboard out of a field elsewhere (`isWritingOutside`): a question of the page, or the empty address field after an agent closed the last tab. A question takes it from the page, but as a whole: only Enter and Escape answer, so a space typed on the page presses nothing.

A panel that is covered shows no tab, so what the page asks and what is pinned on it are taken back until it is seen again. When its tab was closed meanwhile, the last of the others is next.

## Tests

`src/bun/browser/tabs.test.ts` and `agent-tools.test.ts` run a real Chrome on whichever system they are on (macOS, Linux and Windows in CI) and are in `EXCLUSIVE_FILES`; they are skipped where there is none. `e2e/browser.spec.ts` uses the panel in the app, and an agent there with the fake Claude driver (`__agetor_fake_claude_tool__[browser_open:{…}]`). `test-run.test.ts` and the last test of the spec run the tests of a small project (`plantTests`, `src/test-web-tests.ts`) with a stand-in for the `e2e` command, `src/bun/fixtures/e2e/`, which drives its page over the secret address and reports like e2e 0.26; they are skipped where Node is too old for the hook (22.15). None of them opens a page outside this computer. `download.test.ts` gets, checks and unpacks a small zip from a server of its own; the real download is one of the checks by hand.
