# Projects of v2 ("crews" in code)

A v2 project is a saved selection of folders, skills, pipelines and Agents, with a name and standing instructions. On screen it is a **project**. In code it is a **crew**, because `Project` and the `projects` table are the saved folders, `orchestrator.ts` is the core's run engine, and a workspace is the root of a multi-repository task. The plan is [crew-stage-2-build.md](../plans/crew-stage-2-build.md).

**What this doc covers:** the selection, tasks that belong to a project, the queue, the command line and the project screen. The project screen is home. The orchestrator a project talks through is [crew-lead.md](crew-lead.md).

| File | What it holds |
|---|---|
| `src/shared/crew.ts` | the types, the limits, `parseCrewInput` / `parseCrewPatch`, `matchCrewRef`, `EARLIER_TASKS_ID` and its name |
| `src/bun/db-core/earlier-tasks.ts` | [Earlier tasks](#earlier-tasks): made, given folders, and the move of the tasks |
| `src/bun/db-core/crews.ts` | the reads |
| `src/bun/db-core/ops/crew-ops.ts` | `crew.create`, `crew.update`, `crew.delete`, and the line: `crew.enqueue`, `crew.dequeue`, `crew.queueState` |
| `src/bun/crew/task-folders.ts` | `resolveCrewFolders`: what a new task works on |
| `src/bun/crew/queue.ts` | the queue: `startOrQueue`, `leaveQueue`, `lookAtQueueSoon`, `initCrewQueue` |
| `src/bun/crew/move.ts` | `moveTaskToCrew`: a task goes to another project |
| `src/bun/migrations/` | `108_crews.sql` (the project and its lists), `110_crew_tasks.sql` (the task columns and the limit), `115_crew_lead_off.sql` (the orchestrator's switch), `116_crew_run.sql` (its limits) |
| `src/bun/server.ts` | `/crews`, `/crews/:id`, `/tasks/:id/unqueue`, `/tasks/:id/project` |
| `src/cli/commands/projects.ts`, `folders.ts`, `src/cli/crew-placement.ts` | the command line |
| `src/cli/tui/useCrews.ts`, `Dashboard.tsx` | [the terminal app](#the-terminal-app) |
| `src/mainview/lib/crews.ts`, `src/mainview/components/projects/` | the screen |

## The data

| Field | Notes |
|---|---|
| `name` | Trimmed, at most 80 characters, unique in any case. "Earlier tasks" is refused: it is [the project of the tasks that name none](#earlier-tasks) |
| `instructions` | At most 20,000 characters |
| `folders` | A saved folder's path, and an optional `base` branch. Null means what the folder has checked out |
| `skills` | Bare names, normalized as an Agent's skills are |
| `maxParallel` | How many of its tasks may run at once. Null, the default, is no limit. Only the app may set it |
| `autonomy` | `run` or `propose`: whether the tasks its orchestrator makes start by themselves ([crew-lead.md](crew-lead.md#starting-tasks)). `run` for a new project |
| `maxStarts` | How many tasks the orchestrator may start before the user writes again. Null, the default, is no limit. Only the app may set it |
| `maxRetries` | How often the orchestrator may try one task again before the user writes. Null, the default, is no limit. Only the app may set it |
| `customPipelines` | `allowed`, `ask` or `off`: whether the orchestrator may put [steps of its own](crew-lead.md#steps-of-its-own) together for a task. `allowed` for a new project. The command line can only make it stricter |
| `maxAgents` | How many Agents one of the orchestrator's tasks may put to work, helpers included. Null, the default, is no limit. Only the app may set it |
| `quotaReserve` | Percent of an account's quota the orchestrator leaves alone, 1 to 99. Null, the default, is none. Only the app may set it |
| `git` | What its agents may do on a Git host, one level for each of six kinds ([crew-lead.md](crew-lead.md#acting-in-git)). The command line can only make it stricter |
| `follow` | What happens when something happens on a pull request of its tasks: `act`, `tell` or `off` ([crew-lead.md](crew-lead.md#following)). The command line can only turn it down |
| `maxRounds` | How often in a row a task may work on what only bots wrote. 5 at the start, null is no limit. Only the app may set it |
| `browserProfile` | The browser profile its new tabs start with: a profile's id, `incognito`, or null for Main ([browser.md](browser.md#profiles)) |
| `devices` | The phone or tablet it uses of each system, `{ios, android}`, each a device's id. A patch changes only the systems it names; null takes one away ([devices.md](devices.md#a-projects-own)) |
| `connections` | The MCP servers its agents use, and what they may do there, `{connectionId, read, change, tools, trusted}` ([connections.md](connections.md#what-a-project-allows)). The command line can only take away or make stricter |
| `trustedAuthors` | People whose words never count as text from outside in this project ([crew-lead.md](crew-lead.md#whose-words-count)). A `PATCH` can only take some away |
| `leadStarts`, `pausedAt`, `outside`, `actions` | Read only: how many it has started, since when it rests after Stop all, the texts from outside that wait for the user's trust, and [what it wants to do](crew-lead.md#managing-tasks) that waits for their OK |
| `leadOff` | The project works without its orchestrator, on a [board](#the-board). Left out for a new project: what Settings says (the preference `newProjectOrchestrator`, `off` or anything else for on) |
| `pipelines`, `agents` | An id, and an optional `purpose` for this project only. Null means its own text, and empty text is stored as null. A pipeline also has `leadReviews`: the orchestrator decides its human steps in this project ([crew-lead.md](crew-lead.md#reviews)). Only the app may turn it on |

`folders` holds at most 200 entries and every other list 50, in the user's order. An entry that is there twice is refused, because the two could carry different texts.

## The rules

- **A write is one op.** The row and its four lists change together or not at all, and what a body names is checked in the same transaction. `shared/crew.ts` checks only the shape.
- **A list in a `PATCH` replaces the whole list.** A key that is absent changes nothing.
- **A new folder must be a saved one.** The route compares paths as text and never opens them, so it needs no path gate for the command line. A folder that later leaves the saved list stays in the projects that had it, and sending that selection back still works.
- **Deleting a pipeline or an Agent is never blocked**, and takes it off every project (`ON DELETE CASCADE`).
- **Archiving** sets `archivedAt` through `PATCH {archived}`. Archiving twice keeps the first date. `GET /crews` returns archived projects too. A project with a running, starting or waiting task can't be archived; an orchestrator at work is stopped.
- **Deleting a project deletes no task.** The same op moves its tasks to [Earlier tasks](#earlier-tasks), and one that waits leaves the line. They lose what only that project knew them by: the key of their start, which is unique in a project, and what held them back. Its orchestrator is not one of its tasks: it goes first, with its chat ([crew-lead.md](crew-lead.md#its-life)).

## Tasks

`POST /tasks` takes a `crewId`. It is not in `ALLOWED_PATCH_FIELDS`: a task that exists gets another project only by [moving it](#moving-a-task). An unknown or archived project is refused. Without one the task goes to [Earlier tasks](#earlier-tasks). So every task is in a project, except for orchestrators and the hidden steps and helpers of a pipeline, which have none of their own.

A task works on folders of its project. It names them as any task does (`repositories`, or `workdir`), and each one must be in the project as it is written there. Naming none, or another one, is refused, and the answer lists the project's folders.

- **A Git folder is a repository** of the task. It starts from its own pin, then the task's `baseRef`, then the project's `base` for that folder, then `HEAD`.
- **A folder without Git is a reference** beside the repositories. When none of the named folders is a repository, the first is the working directory.

Three task columns are server-managed, and no write to them goes through the generic update: `crew_id`, `crew_queued_at` (when it got in line) and `crew_start_error` (why its queued start failed).

## Moving a task

**Move to project**, in the menu of a task's card ([task-context-menu.md](task-context-menu.md)), lists the other projects that are not archived. `PUT /tasks/:id/project` takes `{crewId}` and answers `{task, addedFolders}`. It is one op (`crew.moveTask`), under the lock of the line the task may stand in.

- **Any task can move**, also one at work, one that waits and one in the archive. A pipeline's task takes its steps along. A step alone, and an orchestrator, can't.
- **All that is the task's own stays**: status, runs, session, branch, worktree, and `updated_at` too. An agent at work goes on, and its [project tools](crew-lead.md#acting-in-git) follow the settings of the new project from the next call.
- **Its folders come along.** Those the new project doesn't have are selected in it, as for an imported session, and the toast names them. A project without room for them (`CREW_LIMITS.folders`) refuses the task. The old project keeps its folders.
- **A task that waits goes on waiting** in the new project's line, at the place its `crew_queued_at` gives it. Where there is no limit it starts at once. One at work takes its place along, over the limit if need be.
- **What only the old project knew it by goes**, as when that is deleted: the key of its start, what held it back, the count of its retries, and what the orchestrator there wanted to do with it. What the task itself wants to do in Git, and comments by strangers that wait for the user, go to the new project's cards.
- **A mark for text from outside stays** (`crew_outside`). It no longer depends on what the old orchestrator read, so the user is asked about this task by itself.
- **The new orchestrator** isn't told what happened to the task before (`taskCame` in `news.ts`), except of a review it has to decide now. It finds the task with its tools.
- **Only the app moves a task.** An agent can run `agetor`, and would pick the project that allows it more.

## Earlier tasks

The project of the tasks that name none (`EARLIER_TASKS_ID`, a fixed id): every task of 1.x after the upgrade, those of a deleted project, and later what `agetor add` or a Git dialog makes where no project fits. It is a row like any other, with two rules of its own: it keeps its name, and it can't be deleted, only archived.

- **It is made when the first task needs it** (`openEarlierTasks`), so a new user without such a task never sees it. A task that comes takes it out of Archived.
- **The upgrade** is `adoptTasksWithoutProject`. It runs each time the database is opened, after the migrations, and moves every task that has no project in one transaction. So it also finds the tasks that a 1.x made which opened this database again. No task changes otherwise: status, history, branch and worktree stay, and `updated_at` too. Before the first migration of 2.0 a [copy of the 1.x database](persistence.md#the-copy-of-1x) is kept.
- **Its folders** are all that its tasks use, those of the newest task first. A person may start a task from any folder in it, as in 1.x, and that folder is selected then. Its orchestrator stays within what is selected.
- **It costs nothing by itself.** Its orchestrator starts when the user writes to it, like every one. `follow` is `off` at the start, because following old pull requests would wake old tasks. The user can turn it on.
- **Its tasks start as they did in 1.x**, without the tools for [Git hosts](crew-lead.md#acting-in-git) that the tasks of other projects have. Those that its orchestrator makes have them.
- **As 1.x was:** turn the orchestrator off in its Setup, and [the board](#the-board) takes its place.

## The queue

A project may limit how many of its tasks run at once. A start over the limit doesn't fail: the task goes to Ready, `crew_queued_at` is stamped, and `POST /tasks/:id/start` answers `{queued: true, position}` with no `runId`. A task in a project without a limit never waits.

- **What takes a place:** a task with a live run or one that is starting, and a pipeline as one, whatever its number of steps. Helpers and steps are never counted or queued on their own.
- **The order** is `crew_queued_at`, then the id. Two starts never get the same moment.
- **One lock per project.** Counting, claiming and getting in line happen under it, so two starts can't both take the last place. `startTask`'s own claim is still the last word on one task.
- **When it looks:** after a start settles, on every `run-status` and `column` event while something waits, after the limit changes, and every five seconds while something waits, in case an event was missed.
- **A start that fails** takes the task out of the line, with the reason in `crew_start_error`, and the next one goes.
- **Leaving the line:** `POST /tasks/:id/unqueue` answers `{removed}`. A task that is archived, deleted or moved out of Ready leaves it too.
- **A restart keeps it.** The line is only in the database, and `initCrewQueue` looks at it after `markBootReady()`, so a run that is still alive already counts. While Agetor quits (`launchesFrozen`) nothing starts, and the tasks keep their places.

A pipeline that is restarted can't wait in line, because a start from there would go on where it stopped: while the project is full, `POST /tasks/:id/pipeline/restart` answers 409.

Only a start that a person or a command asked for goes through the queue. A message to a task that has a session resumes it at once, over the limit if need be, because a person is talking to it.

## The command line

- **`agetor projects`**: `ls [--all]`, `show`, `add <name>`, `edit`, `archive`, `unarchive`, `rm --yes`, and `say`, `chat` and `answer` for its orchestrator ([crew-lead.md](crew-lead.md#the-chat)). A project is named by its name, its id, or the start of its id. `--folder <path[=branch]>`, `--skill`, `--pipeline` and `--profile` add to a list, and the `--no-` form of each takes out. An unknown flag stops the command. `--orchestrator on` or `off` is the switch between the orchestrator and the board. `--autonomy propose` has the user start each task; `run` is refused for a project that has `propose`, because only the app may allow more. There is no flag for the limits, for the same reason. `agetor projects stop <ref>` is [Stop all](crew-lead.md#stop-all).
- **`agetor folders`** is what `agetor projects` was before v2: the list of saved folders. `agetor projects add <path>` and `branches <path>` still work and say where they moved. `rm <path>` is refused, because it could be read as deleting a project.
- **`agetor add --project <ref>`** puts the task in a project. Without a folder it takes the one the command runs in, or the project's only one. Without `--project`, a task goes to the one project that has all its folders. With none, or with several, it goes to [Earlier tasks](#earlier-tasks), and `--no-project` says so outright.
- **A start that waits** says its place in line, in `add --start`, `start` and the TUI. `agetor cancel` and the TUI's `x` take a waiting task out of it.

### The terminal app

`agetor` without a command shows one project at a time (`src/cli/tui/Dashboard.tsx`, `useCrews.ts`).

- **Which one:** the first that has the folder it was started in, else the first. Tab and Shift+Tab go through them, without archived ones and with Earlier tasks last. The top line has the project's name and its place, and how many tasks and orchestrators wait for an answer in other projects.
- **The first row is the orchestrator**, there before anything was said to it. `m` on it, or `o` from any row, writes to it through `POST /crews/:id/messages`. Beside it stands the conversation, its newest lines at the bottom. `g` answers its question, and `x` stops its turn. While it waits for an answer, the message box doesn't open. A project whose orchestrator is off has no such row.
- **Its turns** show as "New reply" or "No reply: the run failed" with the project's name, as in the app.
- **With a core from before 2.0** there are no projects to read, and it lists every task.

## The screen

It is the app's home: what the window opens on, and what leaving Pipelines or a run view (Back, Escape, a deleted pipeline task) returns to. Where another doc says "the board", it means the tasks of this screen, in the panel or on [the board](#the-board). `App.tsx` holds it as the view `{kind: "project", crewId}`. The app opens on the project that was open last (`agetor:lastProject` in `localStorage`), else on the first one (`crewToOpen`), and Earlier tasks comes after all others. Before there is any project, `NoProjects` or the setup guide stands in the middle.

| Part | Component | What it does |
|---|---|---|
| Left | `ProjectSidebar` | The projects by name, [Earlier tasks](#earlier-tasks) last, New project, the archived ones behind a disclosure, and what the open project is made of. A row shows how many of its tasks run, and a dot when something in it waits for you or its orchestrator wrote. What waits is what can be answered there (`openActions`, `leadDecides`): while the orchestrator is off, only what tasks ask in Git and what strangers wrote to them |
| Middle | `ProjectMain`, `NoProjects` | Conversation, the chat with the project's orchestrator ([crew-lead.md](crew-lead.md#the-chat)), with [what its tasks ask](crew-lead.md#what-tasks-ask) above it, and the tab a project opens on, Setup, with the project's [notes](crew-lead.md#notes) below the form, and [Settings](#the-settings-tab) |
| Right | `ProjectTasks` | The project's tasks in the six statuses, Blocked and Review first, Done folded, each a [card](task-card.md). Search and filters sit behind one button, and Cmd/Ctrl+F opens them unless the focus is in the chat; what they find is never behind a fold. The panel is resizable, folds to a rail, and keeps its scroll position per project |

### The header

The header of the middle (`ProjectMain`, `project-header`) is one line, as high as the headers of the panels beside it: the name, the tabs, on Conversation what the chat has to say and to pick (`ProjectChatBar`, [crew-lead.md](crew-lead.md#the-chat)), and the buttons of [the terminal](#the-terminal) and the browser.

- **The chat's part is a portal.** `ProjectMain` gives `ProjectChat` the place for it (`barSlot`), because what it shows is the state of the chat. The place exists only while the chat is on the screen. The part carries `data-project-chat` itself, so Cmd/Ctrl+F in it searches the chat.
- **On less room things give way**, by the width of the header (a container query in rem, so a larger font size counts). Under 66rem the harness is its icon, Stop has no word and the name takes 15% at most. Under 53rem the status has no word, and one that waits for you is only in the bar below. Under 48rem the name is left to the list on the left. What is cut stays there for a screen reader. The model and the effort shrink, the effort first.
- **A harness stack** adds its position and a button to the chat's part (`data-in-stack`), so more gives way: the name already under 53rem, the count of started tasks, the words of the status and its time under 64rem, and under 48rem all of the status while the lead works and Stop is there, and all but its dot when it stopped or failed.
- **Under 42rem**, as beside the browser, the chat's part gets a line of its own and the name comes back.
- `e2e/project-header.spec.ts` holds the one line and that nothing lies over anything else.

### The terminal

The terminal button in the header opens shells in the project's folders, below the conversation or the board and as wide as the middle, browser included (`ProjectTerminal`). It is the `TerminalView` of the [task panel](run-panel.md), with tabs.

- **It belongs to the project**, not to its orchestrator. So it is there before the first message, on every tab, and in a project whose orchestrator is off. An archived project has none.
- **A shell starts in the folder itself**, as it is on disk, not in a worktree. With one folder it opens at once. With several the user picks one. Each tab says which it is in.
- **Hiding it ends nothing.** The shells live in the core (`terminals.ts`) and show their last output again when the panel is back. Whether it shows is kept per project for as long as the window is open, its height in `localStorage`. Closing the last tab, or `exit` in it, hides the panel.
- **It gives way to the chat's box.** With large text or little room the panel is lower than the height the user chose, down to 140 px. Everything above it that scrolls has `contain: size`, or a long conversation would push it down too, and what waits for the user above the chat gets a limit in `vh` meanwhile (`--holds`).
- **The focus** goes to the shell once, when the user opens it or picks a tab. It stays where it is when the panel is there again after another screen, or when another shell ends. Cmd/Ctrl+F in it is the shell's.
- **In the core** it is `createCrewTerminal`, `listCrewTerminals` and `closeTerminalsOfCrew`: at most 8 per project, only in a folder the project has, closed when it is archived or deleted. The core never looks at the folder first; a shell that can't start there says so. Taking a folder out of the project leaves its shells alone.
- **The routes** are `GET` and `POST /crews/:id/terminals` (`{folder?}`, a path as in `folders`), only for the app. Everything after goes by the terminal's own id, as for a task's: `/terminals/:id`, its ticket and its WebSocket. A phone has messages of its own for these terminals ([phone-terminal.md](phone-terminal.md)).

### The board

The board of 1.x (`ProjectBoard`) stands in the place of the Conversation tab of a project whose orchestrator is off.

- **Six columns**, one per status, `w-72` each. A status filter leaves only its columns. The filters are one bar above, with the count and **New task** at its end, and Cmd/Ctrl+F goes to its search.
- **A card is dragged** between columns with the mouse or the keyboard ([task-card.md](task-card.md#keyboard)). `App.tsx`'s `moveTask` moves it at once and asks the server after. A pipeline's task stays where its run has it, except to Done when the run is over.
- **The Tasks panel is there only for New task**, and leaves with the form.
- **It keeps its place**, on both axes and per project, for as long as the window is open (`lib/board-scroll.ts`). The way back from a pipeline that was opened from its card brings that card into view, once, if it moved out of it.
- **The switch** is **Orchestrator** in Setup and in the New project dialog. Settings → General has what new projects start with. Neither the tasks nor the chat are lost either way ([crew-lead.md](crew-lead.md#its-life)).

### The settings tab

`ProjectSettings` is one page of groups: Orchestrator (how far it goes by itself), Limits, [Git](crew-lead.md#acting-in-git), [Pull requests](crew-lead.md#following), [Browser](browser.md#profiles) and Project (export, [duplicate](#the-parts), archive, delete). While the orchestrator is off, its group and its limits are not there.

- **A group is a card of rows** (`SettingRow.tsx`): what the setting is on the left, its control on the right, or below where there is no room for both. A new setting is one more `SettingRow` or `LimitRow` in its group.
- **Levels go from the strictest on the left to the most on the right.** In the Git card each level has a column of its own.
- **The menu of the groups** stands beside them when the middle is at least 52rem wide (a container query, since the browser and the side panels take from it). It scrolls to a group and gives it the focus. The mark follows the scroll. A group near the end can't reach the top, so what was pressed stays marked until the next scroll.

### The parts

- **Duplicate project**, in Settings, opens the New project dialog filled in from the open project (`crewCopy`): what is selected in it, its settings, and a free name ("Storefront (copy)"). Nothing is made before Create. The tasks, the chat, the notes and the trusted people stay with the first one. Earlier tasks has no such row.
- **Export and import:** Settings has Export project, and the New project dialog has "Import from a file…". What the file holds is in [bundle.md](bundle.md#projects).
- **`ProjectFields` is one form in two places**: the New project dialog, where nothing is saved before Create, and the Setup tab, where every change is saved (`useCrewEditor`): text 700 ms after the last key, a list at once, the rest when the tab closes. One save at a time, so an older one can't land over a newer. A refused list goes back to what is saved. Refused text stays, beside the error.
- **`AttachDialog`** shows what is being attached and its "What it's for" text, which can be changed for this project only. **Stops for you** names what would make a task wait for a person: human steps, Agents that ask before each action, and steps that can't run now because the Agent is missing or its harness is off or signed out. A pipeline with human steps has a switch that hands them to the orchestrator.
- **New task** opens the New Task form inside the Tasks panel ([task-launch-ui.md](task-launch-ui.md)): only the project's folders, each from its own branch, with the project's skills, pipelines and Agents listed first. An archived project offers none. The form closes when the task is sent, and keeps what was in it when it is closed before that, or when the core refuses the task.
- **A task from a Git dialog** (an issue, a pull request) goes to a project that has its folders, the open one first, else to Earlier tasks, which `crewForFolders` never names itself: it has every folder. An imported session goes to the project picked in its dialog, else to the one that has its folder, else to Earlier tasks ([session-import.md](session-import.md#projects)).
- **A waiting task** shows its place in line, and **Stop waiting** in the place of Run, on the card, in its menu and in the task panel. A queued start that failed says so on the card and in the panel.
- **A task opens** in the run panel over the screen, and a pipeline's task on its run view.
- **`lib/crews.ts`** keeps the one list of projects. It is read at launch, when the window gets the focus, when the event stream comes back, and on the global event `crew`, which every write to a project sends. A read that fails is tried again every 2 s, whatever asked for it.
- **The project on the screen stays** (`home` in `App.tsx`): the first one opens when none was opened before, and from then on it is the open one, also when another becomes the first, or it is renamed or archived. Only a deleted one gives way.

## "What it's for"

A pipeline and an Agent each have a `purpose`: up to 2,000 characters on when to use it and when not, stored trimmed, empty when nobody wrote one. It is there for the person who picks one for a project, and for the orchestrator, which chooses from it. It is never put in an agent's prompt, and a task's frozen Agent snapshot does not hold it.

- **Written** in the Agent form and in the pipeline editor's "What it's for" strip, with `agetor profile add|edit --purpose <text>` and `agetor pipeline edit <ref> --purpose <text>` (an empty text clears it), and through the same `POST` and `PATCH` routes as the other fields. `parsePurpose` in `server.ts` checks it for both.
- **Copied** when a pipeline or an Agent is duplicated.
- **Exported** only when there is one, so a file without any is what it was before. Import shows it before anything is created, because it is text from someone else ([bundle.md](bundle.md)).

## Routes

`GET` and `POST /crews`, `GET`, `PATCH` and `DELETE /crews/:id`, `PUT` and `DELETE /crews/:id/notes/:noteId`, `POST /crews/:id/stop`, and `POST /tasks/:id/unqueue`, for the app and the command line, `GET /tasks/:id/follow` for both, and `POST /crews/:id/trust`, `POST /crews/:id/actions/:actionId`, `PUT /tasks/:id/follow` and `PUT /tasks/:id/project` never for the command line. `/crews/:id/terminals` is only for the app ([The terminal](#the-terminal)).

A paired phone may call them too, except `/crews/:id/terminals` and `POST /tasks/:id/follow`: `GET /crews` gives it a shorter row (`phoneProject`) and `GET /crews/:id` the settings (`phoneProjectSetup`), and what changes a project takes a phone of level `configure` and its unlock window. Where this doc says that only the app may do something, such a phone may as well ([remote-gateway.md](remote-gateway.md#managing-from-a-phone)).

| Answer | When |
|---|---|
| 400 | A body of the wrong shape, or `unknown-item`: a folder that isn't saved, a pipeline or an Agent that doesn't exist |
| 403 `desktop-only` | The command line sent a limit, let agents do more with an MCP server, changed `propose` to `run`, or started a [held task](crew-lead.md#what-holds-a-task) |
| 404 `not-found` | No such project, or no such task to move |
| 409 `name-taken` | Another project has the name, or it is Earlier tasks, which keeps its own |
| 409 `busy` | Archiving a project with a running, starting or waiting task, or deleting Earlier tasks |
| 409 `archived`, `full`, `not-movable` | [Moving a task](#moving-a-task) to an archived project or one without room for its folders, or moving a step |
| 409 `lead-off` | A message to an orchestrator that is off |

## Tests

| File | What it checks |
|---|---|
| `src/shared/crew.test.ts` | the shape of a body |
| `src/bun/crews-endpoint.test.ts` | the routes |
| `src/bun/crew-tasks.test.ts` | a task's folders, Earlier tasks, the queue, and moving a task |
| `src/bun/upgrade-from-1x.test.ts` | the upgrade: the copy of the 1.x database, and its tasks in Earlier tasks |
| `src/bun/host/kill-crew-queue.it.test.ts` | the core is killed with one task running and two waiting, and the order holds |
| `src/cli/crew-placement.test.ts`, `src/cli/crew-daemon.test.ts` | the command line |
| `src/cli/tui/Dashboard.projects.test.tsx` | the terminal app |
| `src/mainview/lib/crews.test.ts` | what the screen saves, counts and warns of |
| `e2e/upgrade.spec.ts` | the first start of 2.0 on the data of a 1.x |
| `e2e/project-header.spec.ts` | the header's one line at every width, and the chat's part in it |
| `e2e/project-terminal.spec.ts` | the terminal: real shells in one folder and in several, its height, its focus, and what closes it |
| `e2e/projects.spec.ts` | the screen: create, set up, attach, the line, moving a task, Earlier tasks and the way back |
| `e2e/project-chat.spec.ts`, `e2e/project-run.spec.ts` | the chat with the orchestrator, and what it does by itself |
| `e2e/board-keyboard.spec.ts`, `e2e/board-scroll-position.spec.ts` | the board: moving a card with the keyboard, and its scroll position |
| `e2e/tasks-scroll-position.spec.ts`, `e2e/task-search-shortcut.spec.ts` | the Tasks panel's scroll position and its search |
