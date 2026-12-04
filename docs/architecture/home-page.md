# Home, Chat, the left navigation and the general agent

The app opens on **Home**: the week's token usage as a heat map and every agent with what it is doing now. **Chat** is a ChatGPT-style chat with one **general agent** that creates and runs tasks, workflows (pipelines) and agents for the user. A left navigation rail switches between **Home**, **Chat**, **Tasks** (a table of every work task) and **Kanban** (the board). Pipelines stays in the app bar.

## Left navigation

- `components/nav/NavRail.tsx` is the first child of the row under the app bar, so the 80 px traffic-light inset stays the app bar's concern.
- `App.tsx`'s `AppView` has `home` (the dashboard), `chat` and `tasks` kinds next to `board` (Kanban). `viewForTab` / `tabForView` map tabs to views, and every switch goes through `navigate`, so the pipeline editor's leave guard still applies.
- The last tab is remembered in `localStorage` under `agetor:navTab` (`lib/nav-tab.ts`), read synchronously in the first render like the other layout chrome. A first launch opens Home. Leaving Pipelines (Back or Escape) returns to the last tab, not always to the board.
- `selectTab` closes a selected task that doesn't belong to the target page: Chat shows only chats, and no other page keeps a chat open.
- The New Task sidebar is hidden on Home and Chat with `hidden`, not unmounted, so its draft and width survive.
- **e2e:** `gotoApp` (`e2e/helpers.ts`) seeds `agetor:navTab = "kanban"` when unset, so specs start on the board. Pass `{ navTab: "home" }` or `"chat"` to test those pages.

## Home (dashboard)

`components/home/HomeDashboard.tsx`, two sections:

### Token heat map

- `GET /usage/heatmap?days=7` (`app+cli`, read-only, `days` clamped 1..31) returns hourly totals summed across every Claude account the scanner knows (`usage.configDirs` = distinct `usage_files.config_dir`), after a throttled scan of each. Hours are UTC (`YYYY-MM-DDTHH`).
- They come from `usage_hourly` (migration 102), written by the same `usage.applyChunk` op as `usage_daily`, with its own seen set (`usage_seen_hourly`), so a rescan never double-counts either table. Migration 102 rewinds the scan cursor of every transcript touched in the last 8 days, so the past week fills in on the next scans; older history has no hourly rows.
- `lib/usage-heatmap.ts` lays the rows out as the viewer's local 7 days × 24 hours. A cell's tokens are input + output + cache writes; "Incl. cache reads" adds cache reads, which are usually 10-50 times larger. Intensity is 1..4, square-root scaled against the week's busiest hour; colour is `--info` at four alphas.
- Only Claude Code accounts are counted: the rollup reads Claude's local transcripts. Other harnesses are not.

### Working agents

`lib/working-agents.ts` makes one card per agent profile (idle ones too) plus one per harness for active work that has no agent.

- **States.** A task is the agent's work while `running` (working) or `blocked` (needs you). It is an **error** when its session is stalled (`stalledSince`) or a pipeline run lists it in `pipelineRun.blocked` (a failed or refused step; the block's message is the reason). Hidden pipeline steps and helpers count; a pipeline parent and archived tasks don't. Tasks carry no "last run failed" flag, so a plain failed run that went back to Ready is not shown as an error.
- **Status and order.** An agent's status is its most urgent state: error → needs you → working → idle, and cards sort the same way. `running` (anything still executing) is tracked separately, so an agent that is working on one task and waiting on another still animates.
- **Avatar** (`AgentAvatar`): the harness icon on the agent's colour (`src/shared/agent-color.ts`). While running, a conic ring in the agent's colour spins around it (`motion-safe:animate-spin`). A badge in the corner shows the state: a wrench (working, pulsing), an alert triangle (needs you) or a stop octagon (error); idle has none.
- **Compact card**: avatar, name, a count when several tasks are active, the status word, and one line (the error reason, or the most urgent task's title). Clicking opens that task like a board card.

## Home chats

A Home chat is an ordinary task with `homeChat: true` (migration 100, column `home_chat`). That gives it transcript storage, streaming, resume, permission and question cards, and harness stacks for free.

- **Set only at create time.** `POST /tasks` accepts a boolean `homeChat` (400 otherwise). `home_chat` is a server-managed column: written only by `tasks.insert`, skipped by the generic update, not in `ALLOWED_PATCH_FIELDS`.
- **No worktree, its own folder.** `createTask` forces `isolation: "none"` for a chat, and a chat that names no `workdir` runs in `<dataDir>/home-agent` (`HOME_CHAT_DIR_NAME`), created on demand. A chat is never a pipeline run.
- **Hidden from work views.** `isHiddenFromWorkViews` (`src/shared/home-chat.ts`) is the one rule: hidden pipeline steps and helpers (`pipelineParentId`) plus Home chats. The board (`nonStepTasks`, `visibleTasks`), the Tasks table (`lib/tasks-table.ts`), the TUI (`dashboardRows`) and `agetor ls` all use it. `GET /tasks` still returns chats, which is how Home lists them (`homeChats`, newest first).
- **Title** is the first message's first line, cut to 60 characters (`homeChatTitle`).

### The conversation view

An open chat is the app's **one** `RunPanel` instance in its `layout="page"` form (only on the Chat page). `ChatPage`'s chat slot publishes its box as `--home-chat-top/left/width/height` on `<html>` (a `ResizeObserver`), and the panel sits exactly over it: no scrim, no resize handle, and Escape doesn't close it. Keeping one instance is required, not a nicety: WKWebView allows about six connections per host and the run panel holds a task stream ([run-panel.md](run-panel.md)).

## The general agent

- It is an **agent profile** ([agent-profiles.md](agent-profiles.md)), so it can be any harness, model, mode and instructions. Its id is the `homeAgentProfileId` preference (`HOME_AGENT_PREF`), picked in Settings → General → Home (`HomeAgentSection`).
- With no preference, or a deleted profile, `ensureHomeAgentProfile` (`lib/home-agent.ts`) reuses a profile named **Code**, or creates it: Claude Code, its default model, `DEFAULT_HOME_AGENT_INSTRUCTIONS`. The user can edit those instructions like any agent's.
- **How it acts.** The instructions tell the agent to use the `agetor` CLI in its shell (`projects list`, `add … --start`, `start`, `send`, `profile add`, `import` for a pipeline bundle). The agent runs with the user's full shell privileges and the CLI token, like every agent ([security.md](security.md)). The instructions ask it to confirm before creating or starting anything and never to delete or edit unless asked. That is guidance, not enforcement.
- **The `agetor` command must be on the agent's `PATH`.** The packaged app ships it at `Contents/Resources/app/bin/agetor`, and the install script links it. A source checkout has none unless the user adds one. Agents inherit `AGETOR_DATA_DIR`, so a chat started by a dev core talks to that dev core.
- **Guard.** `PUT /preferences/homeAgentProfileId` is refused for the CLI token (`403 desktop-only`): an agent can read that token, and must not be able to repoint Home at a profile of its own.
- The profile's instructions are user-defined text and reach the agent in the usual `<agent_instructions_defined_by_the_user>` block. The app adds no text of its own to a chat ([pasted-content.md](pasted-content.md)).

## Dictation

Both chat composers (the Chat landing box and the run panel's send box, which is the composer of an open chat) carry a mic button, `components/ui/dictation-button.tsx` on `lib/dictation.ts`.

- It uses the webview's Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`): continuous, with interim results shown beside the button. Each final phrase is appended to the box (`appendDictation`). **Nothing is sent** until the user presses Send, and dictation stops when the composer is disabled or unmounts.
- The app declares `NSMicrophoneUsageDescription` and `NSSpeechRecognitionUsageDescription` through `build.mac.entitlements` in `electrobun.config.ts`. macOS terminates an app that reads the microphone without them, so don't drop them while the button exists. Electrobun also writes those strings into the code-signing entitlements, so a signed release must be checked for working mic access under the hardened runtime.
- Where the webview has no speech API, the button explains macOS Dictation instead (Fn/🌐 twice, or Edit → Start Dictation), which works in any text field.
- Errors map to plain messages (`dictationErrorMessage`): a permission refusal points at System Settings, and silence or a user stop says nothing.

## Tasks page

`components/tasks/TasksPage.tsx` renders `tasksTableRows`: work tasks only, archived ones behind a switch, filtered by text (the board's `taskSearchText`) and status chips, sorted by updated, created, title or status (board order). A row opens like a board card (`openTask`: a pipeline parent goes to its run view).

## Tests

- `src/shared/home-chat.test.ts`: titles, the hide rule, chat order, profile choice.
- `src/mainview/lib/tasks-table.test.ts`: table filter and sort, labels, the remembered tab.
- `src/mainview/lib/home-dashboard.test.ts`: the heat map layout, levels and metric; the working-agents grouping.
- `src/bun/account-usage.test.ts`: `utcHourOf`, and that the hourly rollup counts each response once, including after a rewound cursor.
- `src/bun/home-chat.test.ts`: the default folder, forced `isolation: "none"`, and that no generic update sets or clears the mark.
