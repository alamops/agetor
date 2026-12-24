# The orchestrator of a project (the "lead" in code)

Every v2 project ([crews.md](crews.md)) has one agent the user talks to about all of its work. On screen it is the project's **orchestrator**. In code it is the project's **lead**, because `orchestrator.ts` is the core's run engine. The plan is [crew-stage-3-build.md](../plans/crew-stage-3-build.md).

**What exists so far:** its session, its brief, its chat in the app and on the command line, the tools it reads with, tasks it prepares and the user starts, questions to the user, the news it is sent, the project's notes, a search in its own chat, reading issues and pull requests, and a change of its harness at any time. It starts nothing by itself yet.

| File | What it holds |
|---|---|
| `src/shared/crew-lead.ts` | the tools' names and descriptions, the kinds that can lead, the brief's tag, the names `@` knows the folders by |
| `src/bun/crew/lead.ts` | `openLead`, `messageLead`, `followCrewChange`, `deleteLead` |
| `src/bun/crew/session.ts` | who leads and in which session: `applyChoice`, `applyNext`, `needsNewSession`, `startSession` |
| `src/bun/crew/handover.ts` | the chat until now, for a new session |
| `src/bun/crew/lead-brief.ts` | `composeBrief`, `describeSetup`, the MCP instructions |
| `src/bun/crew/lead-tools.ts` | the tools behind `/mcp/project/:leadTaskId` |
| `src/bun/crew/start.ts` | `start_task` |
| `src/bun/crew/asks.ts` | `ask_user`, `close_question`, and the answers |
| `src/bun/crew/news.ts` | what it is told without asking |
| `src/bun/crew/memory.ts` | `write_note`, `search_chat` |
| `src/bun/crew/git-read.ts` | `git_read` |
| `src/bun/crew/describe.ts` | a task in words, for the tools and the news |
| `src/bun/crew/keyed-lock.ts` | `withLeadLock`: one thing at a time for each project's lead |
| `src/bun/db-core/ops/crew-lead-ops.ts` | the writes to `crew_events` and `crew_asks` |
| `src/bun/agent-mcp.ts` | the JSON-RPC half, shared with a pipeline step's tools |
| `src/bun/pipeline-mcp.ts`, `pipeline-mcp-registration.ts` | its token, and how a launch registers its server |
| `src/mainview/components/projects/ProjectConversation.tsx` | the Conversation tab; the chat itself is `ProjectChat` in `RunPanel.tsx` |
| `src/mainview/components/projects/ChatTaskCard.tsx` | the card of a prepared task in the chat |
| `src/mainview/components/projects/ProjectNotes.tsx` | the notes in the Setup tab |
| `src/bun/migrations/111_crew_lead.sql` | `tasks.crew_lead_of`, with one lead per project |
| `src/bun/migrations/112_crew_work.sql` | `tasks.crew_reason`, `tasks.crew_start_key`, `crew_events`, `crew_asks` |
| `src/bun/migrations/113_crew_notes.sql` | `crew_notes` |
| `src/bun/migrations/114_crew_lead_next.sql` | `crews.lead_next` |

## It is a hidden task

The lead is a row of `tasks` with `crewLeadOf` set to its project. So it has everything a task has: runs, saved events, question cards, a queue for messages, an agent host that outlives the app. What is different:

- `crewId` is null. It takes no place in the project's queue, isn't counted as running, and is left out of the project's task list, `agetor ls`, the TUI and the Git dialog's "existing task" list. A question it asks does mark its project as waiting for the person.
- It works in `<dataDir>/crews/<projectId>/`, an empty folder, with isolation `none` and the mode `ask`.
- Its title is the project's name and follows it.
- `Task.crewLeadOf` is written only at insert, through `createTask`'s internal `leadOf`. No route reaches it.

## Messages

`POST /crews/:id/messages` takes `{text, agent?, model?, effort?, typed?}` and answers `{taskId, runId, pending?}`.

- **The first message makes the lead**, unless `POST /crews/:id/lead` has. That route takes `{agent?, model?, effort?}` and answers the task. The app calls it when the chat opens, because the draft in the box and what is picked beside it are kept on the task. The answer to a project with no harness that can lead is `400 {code: "no-lead-harness"}`.
- **`agent`, `model` and `effort` choose who leads**, on both routes. Without them it is Claude Code, else the first harness that is on and can lead. Another harness starts from its own default model and effort, and another model from its default effort. They can change at any time ([Who leads it](#who-leads-it)).
- **One message at a time for each project** (`withLeadLock`, which the news take too), so two first messages can't make two leads. The unique index is the last word.
- **A message continues the session** when the lead has a live run, or one session that saw the last turn and isn't full. Otherwise it starts one (`startSession`), with the brief and the chat until now in front ([A new session](#a-new-session)).
- `POST /runs/:id/input` on one of its runs goes the same way.
- An archived project takes no messages.
- **`@` paths** name a file as `@<folder>/<path>`, where `<folder>` is the name `crewFileScopes` gives each of the project's folders (the folder's own name, with a number when two are alike). `atPathResolver` in `orchestrator.ts` looks each one up in its folder, because the lead's own directory is empty.

## The chat

The Conversation tab of a project is the lead's transcript and send box. `ProjectChat` is `RunPanelBody` with its `chat` prop, so cards, steering, queued messages, quoting, dictation, drafts and history are the task panel's own. [run-panel.md](run-panel.md#a-projects-chat) says what it leaves out.

- **Above the transcript** (`ProjectChatBar`): the harness, the model and the effort, what the lead is doing, Stop, and the search. A harness that waits for the end of the turn is shown at once, with "after this turn" beside it.
- **The brief** in front of the first message is folded away in the chat, as an Agent's instructions are, is a `brief›` line in `agetor logs`, and is left out of the message history.
- **Reading it is seeing it.** While the tab is open, the lead counts as the open task (`shownLead` in `App.tsx`): no toast and no notification for a reply, and its unread mark is cleared when the chat opens and when it closes.
- **While it isn't**, a new reply puts a dot on the project's row and on the tab, and a question a dot in the warning color, which wins. The notification reads "New reply" or "No reply: the run failed", with the project's name. Opening it leads to the project's chat, never to a task panel.
- **Cmd/Ctrl+F** searches the chat or the tasks, whichever side has the focus.

On the command line, `agetor projects say <ref> <message>` writes to it, `agetor projects chat <ref>` prints the conversation and follows it, and `agetor projects answer <ref>` answers a question it asks (`--skip` skips it). `agetor projects lead <ref>` says who leads, and changes it with `--agent`, `--model` and `--effort`.

## Who leads it

`applyChoice` takes what the user picks, before the first message or later.

| Changed | What happens |
|---|---|
| model or effort | at once, as `PATCH /tasks/:id` does. The session stays |
| the account, inside one harness stack | the session is copied to the other account, as for any task ([harness-stacks.md](harness-stacks.md)) |
| the harness, or an account outside the stack | the old session ends, and the next message starts one on the new harness |

- **A turn that is under way ends first.** The pick waits in `Crew.leadNext` (`crews.lead_next`), so a restart keeps it. `applyNext` gives the lead its new harness when the turn has ended, on the way to the news, or before the next message. Picking the harness that leads now takes it back.
- **A model or effort picked while a harness waits** is for the harness that waits.
- **The chat stays one chat**, on the same task, with the line "The conversation goes on with …" where it happened (`CREW_LEAD_STATUS`).
- **From the command line**, a move inside a stack is gated like the one of a task, and refused while the lead works, because the check has to be made when the session is copied.
- Tasks that run don't notice.

## A new session

A session that starts in a chat that has begun gets the chat behind the brief (`composeHandover`): its messages, and the open tasks. That happens in three cases.

- **The harness changed.** `sessionToContinue` answers only the session of the last run that had one. So a harness that led before doesn't go back to its old session, which has not seen what was said meanwhile.
- **The session has grown long.** `SESSION_CHARS` is 560,000 characters of what it read and wrote, as far as it is saved. No two harnesses say how full a session is, so it is counted here. At about four characters to a token that is seven tenths of a context of 200,000 tokens. The chat gets a line that says so. A Claude session with work in the background is left for the message after.
- **The first run never got a session.**

**What it gets.** The newest messages word for word, up to 120,000 characters, and before them the older ones, each cut to its first 300 characters, up to 30,000 more. No model writes a summary: the old harness may be out of reach, and that is often why it was changed. `search_chat` has every message in full. News is passed on as its lines, and briefs not at all. Every line inside a message is indented, so nothing in it can pass for a message of its own.

**What it doesn't get:** the old agent's reasoning and what its tools answered. It can look again.

## The brief

The first message of a session is sent as `<project_brief>…</project_brief>`, a blank line, and the user's own text. The brief says what the agent is for, what it may do, how its tools are called, and what the project has (`describeSetup`). It is the one text Agetor adds here, it names no product, and a message that carries it is not marked as typed by the person ([pasted-content.md](pasted-content.md)). Saved and shown, the message is the text as sent, so what the agent was told can always be read.

The project can change after the brief went out, and a session can lose its first message to `/clear` or a compaction. `list_setup` answers with the project as it is now, and the MCP server's own instructions, which a client reads each time it connects, say to call it then.

## What it may do

It reads, and it prepares tasks that the user starts. Nothing in its session can change a file or reach the network with a tool of its own:

| Harness | Limit |
|---|---|
| Claude Code | `tools` is `Read, Grep, Glob` (`CREW_LEAD_CLAUDE_TOOLS`), and `--strict-mcp-config` leaves only Agetor's own server. `--tools` and `--allowedTools` in `AGETOR_CLAUDE_ARGS` are dropped for it. `AskUserQuestion` is left out because its question would hold the turn: `ask_user` holds nothing |
| Codex | `--sandbox read-only`, whatever the row's mode says. Codex reads files through its shell, so it keeps the shell, and the sandbox refuses writes and the network. MCP servers in the user's own Codex config still load, with whatever they can do |

The other kinds can't lead yet (`CREW_LEAD_KINDS`): they need a way to take the tools, or a check on every call.

The project's folders are passed as extra directories to Claude, and Codex's sandbox reads everywhere. When the folders change, an idle Claude session is ended, and the next message resumes the conversation with the new ones. A session at work keeps the old ones, and asks before it reads elsewhere.

**Trust.** Claude is only started where the user trusts the folder ([agent-host.md](agent-host.md)). For a lead the question is about the project's folders. Its own folder is empty and made by Agetor, so it is stored as trusted when it is made.

## The tools

The server is `project_tools`, on `POST /mcp/project/:leadTaskId`. The route's policy is `callers: "lead"`: only the token of that very lead opens it ([security.md](security.md)). What a call acts on is the project that task leads, never a value from the request, and the project is read again for every call.

| Tool | Answers |
|---|---|
| `list_setup` | the project's instructions, folders, skills, pipelines, Agents and notes, and what each is for: the text written for this project, else the pipeline's or Agent's own |
| `list_tasks` | id, title, status, what it waits for, who does it, branches and pull requests. By `status` and `search`, 50 at a time, archived ones only when asked |
| `read_task` | one task: what it was asked, what it asks the user, its pipeline's steps with their handoffs, its last answer, the files it changed |
| `start_task` | the id of the task it prepared ([Starting tasks](#starting-tasks)) |
| `ask_user`, `close_question` | that the card is on the screen, or gone ([Questions](#questions)) |
| `write_note` | the id of the note it wrote, or that one is gone ([Notes](#notes)) |
| `search_chat` | old messages of the chat ([Old messages](#old-messages)) |
| `git_read` | issues and pull requests ([Reading Git](#reading-git)) |

- A task of another project, or of none, is "no task with that id".
- **What an agent wrote is fenced.** In `read_task` the prompt, answers, handoffs, questions and paths stand between two markers with a random token, as a helper's results do ([pipelines.md](pipelines.md)). Only the title, the state, the branch and the pull requests stand outside, cut to one line.
- A lead whose tools can't be registered is not started: the run fails with the reason. It could only guess about the work.

## Starting tasks

`start_task` makes an ordinary task of the project and leaves it in Backlog. **Only the user starts it**, with Run on its card, so nothing the lead read can start work.

- **What it takes:** `key`, `title`, `brief`, `reason`, `repositories` (`{path, base?}`, each a folder of the project, by its path or by the name `@` knows it by), `pipelineId` or `agentId`, `skills`, `issue`, `replaces`. A refusal says what would work.
- **The same `key` never makes a second task** in a project. While the task still waits, the call answers with it. After that it is refused. The unique index on `(crew_id, crew_start_key)` is the last word.
- **What it runs on** is a pipeline or an Agent attached to the project. In a project with neither, it is the lead's own harness, model and effort. The task's harness, model and mode then come from there, as for any task.
- **Always a worktree**, over one repository or several. At least one folder has to be a Git repository. One without Git comes along as a reference to read.
- **The base** is the branch the call names, else the folder's own setting, else the default branch, as the remote has it now (`freshBase` in `worktree.ts` fetches it). When the remote can't be reached, or there is none, it is the local branch, and the answer says so.
- **The prompt** is the brief, then a line with the skills to use, then the project's instructions under "For all work in this project:" and its notes under "Notes on this project:" (`taskPrompt`). It is never marked as typed by the person.
- **`issue`** is the address of the issue the work is about. It is kept as the task's `issueUrl`, and refused when it belongs to none of the task's repositories ([issue-tasks.md](issue-tasks.md)).
- **`replaces`** archives a task it prepared before that nobody has started.
- **On the task:** `crewReason` is why it exists, shown under its card and in Details. A task with a reason was made by the lead.
- **In the chat:** the core writes a `crew-task: {taskId, title}` status line on the lead's run. The app draws the live card of the task there (`ChatTaskCard`, the card of the Tasks panel), and `agetor logs` a line with the command that starts it. A task that is archived or deleted leaves its title.

## Questions

`ask_user` shows a card with up to four questions, each with options, text, or both, and returns at once. `AskQuestionsRequest.source` is `"crew"`.

- **No turn waits for it.** The lead works on, the user can write to it, and the card outlives the turn, Stop and the app: it is a row of `crew_asks`, and `showOpenAsks` puts the open ones back at boot. `cancelPendingForTask` leaves it alone.
- **The answer is news.** `POST /ask-questions/:id/answer` closes the row and saves the answer as an event in one write (`crew.closeAsk`). The answers have to fit the questions, else the route answers 400 and the card stays. `{skip: true}` is told as skipped.
- **`close_question`** takes a card back. An archived project's cards go off the screen and come back with it.

## News

The lead is told what happened without asking: a task finished, failed, was stopped or could not start, a pipeline is done, blocked or waits for the user's decision, a task asks the user something, or the user answered a card.

- **Read from the state, not from the event.** `newsOf(task)` lists everything there is to tell about a task as it stands, and each piece has a key (`run:<id>`, `review:<task>:<start>:<seq>`, …) that is unique in `crew_events`. A global event only says which task to look at. So looking twice saves nothing twice, and `initCrewNews` finds what a crash or a closed app missed by looking at every task.
- **When it is sent.** As one message for everything that is owed, about 2 seconds after the last look, and only while the lead is idle. A lead whose turn the user stopped is told nothing until they write again. An archived project's lead is told nothing.
- **What is over is dropped.** Each event is described from the task as it is when the message is written. A task that runs again, or a block that was cleared, says nothing.
- **Once each.** Events are claimed into a batch before the message is handed over, and the message carries the batch's id (`<project_news id="…">`). `settle` looks the message up in the lead's queue: read, the batch is delivered; never queued, its events are free again. With no turn left that could confirm it, a message that was handed over counts as read.
- **Not before the first message.** What happened earlier is saved as delivered (`forgetTheOld`): the brief says how to look.
- **A new session gets them too.** News that comes when the session is full or another harness has taken over starts the new session, with the brief in front. No `@` in it is looked up.
- **A failed send isn't repeated** by the clock. The next event, or the user's next message, tries again.
- **The message** is `<project_news id="…">`, one line for each event, then the details with what agents wrote fenced, the open tasks, and `</project_news>`. The app shows the lines, with the rest behind a fold (`ProjectNewsBlock`), and it heads no section of its own. `agetor logs` shows them as `news›`. It is left out of the message history.

## Notes

What later work has to know: a decision, a preference, a pitfall. `Crew.notes` holds them, oldest first. The lead writes them with `write_note`, and the user in the Setup tab or with `agetor projects notes <ref> [add | edit | rm]`.

- **Each note is written by itself** (`crew.writeNote`), never the list as a whole, so the user and the lead can write at the same time. `byLead` says who wrote it last.
- **Who reads them:** the lead, in its brief and in `list_setup`, and every task it prepares. A task keeps the notes it was made with. The orchestrator is not told when the user changes one.
- **Limits:** 2,000 characters for one, 100 notes and 20,000 characters for a project (`CREW_LIMITS`), because every task carries them all. Over a limit the write is refused, and the lead is told to shorten.
- **In the chat** a note it writes leaves the status line "New project note: …" or "Changed a project note: …", so the user sees what it keeps.
- `PUT /crews/:id/notes/:noteId` takes `{text}` and makes the note or writes it again. `DELETE` takes it away.
- The Setup tab reads the project again when it opens and when the lead's task changes, so a note written meanwhile shows.

## Old messages

`search_chat` finds the messages of this chat that hold every word it is given, newest first, ten at a time (`runs.searchChat`), and with `around` shows one in full with five before and after it (`runs.chatAround`). It covers what the user wrote, the lead's answers and the news. The brief is left out. The search runs in the database worker, page by page, over the runs of the lead's own task only, and every read is bound to one run by `idx_run_events_run`. What it returns is fenced, because the news quotes tasks.

## Reading Git

`git_read` lists the issues or pull requests of one repository, or shows one: `issue` with its comments, `pull` with its comments, reviews, comments on lines, checks and whether it merges, `diff` with what it changes. It works on GitHub, GitLab and Bitbucket.

- **The core asks**, through `git-host.ts` and with the account the user connected, as the Git dialog does. The lead never sees a token.
- **Only the project's repositories**, named by their folder. With one repository the name can be left out.
- **It only reads.** Nothing it can call writes to the Git host.
- **All of it is fenced** as information, titles and names included: anybody may have written it. In this stage the user starts every task, so text from outside can't start work.
- **Long ones are cut and say so:** the newest comments up to 40,000 characters, and the lines of a diff up to 60,000. The files left without lines are still listed, and `file` asks for one.
- A part of a pull request that can't be read, such as its checks, is a note in the answer. When the item itself can't be read, the host's own words come back, with where the user connects an account.

## Its life

- **Nobody starts, archives, unarchives, moves or deletes it by itself.** Those routes answer `409 {code: "crew-lead"}`, and `PATCH /tasks/:id` takes only `model`, `effort`, `speed` and `maxMode`.
- **Archiving the project** stops and archives it. Unarchiving brings it back with its chat.
- **Deleting the project** deletes it first, with its chat, its session's token files and its folder. The project's tasks stay.

## How to test it

`crew-lead.test.ts` runs on the fake Claude driver. `__agetor_fake_claude_tool__[<tool>:<json>]` in a message makes the fake call that tool on the server its launch registered, and answer with what came back. `crew-work.test.ts` is about tasks, questions and news; `__resetCrewNewsForTest({togetherMs})` shortens the wait and forgets what the process knew, as a restart does. `__setSessionCharsForTest` makes a session full early. The fake never confirms a message, so its queue rows stay `sending`. `crew-lead.it.test.ts` runs the real launcher, a real host and the Claude stub, and checks the arguments Claude is started with. `crew-git-read.test.ts` answers for the Git host with `mockGitHubFetch`. `e2e/project-chat.spec.ts` uses the chat in the app.
